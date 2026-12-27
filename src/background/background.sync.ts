import { Option, Schema } from "effect";

import type { ContentCommand } from "../content/content.tsx";
import {
  DeleteGrabRequest,
  Grab,
  GrabRequest,
  grabStorageKey,
  type PageAnnotation,
  pageUrlKey,
  ProbeRequest,
  ReactComponents,
  UpdateGrabNoteRequest,
} from "../grab/grab.models.ts";
import {
  readGrabs,
  readSettings,
  sendAnnotationToTab,
  setWithQuotaCompaction,
  setWithQuotaCompactionUnlocked,
  withStorageLock,
} from "../popup/collection.chrome.layer.ts";
import { probeReact } from "./react.probe.ts";

const decodeRequest = Schema.decodeUnknownSync(GrabRequest);
const decodeProbeRequest = Schema.decodeUnknownSync(ProbeRequest);
const decodeUpdateRequest = Schema.decodeUnknownSync(UpdateGrabNoteRequest);
const decodeDeleteRequest = Schema.decodeUnknownSync(DeleteGrabRequest);
const decodeGrab = Schema.decodeUnknownOption(Grab);
const encodeGrab = Schema.encodeSync(Grab);
const decodeReact = Schema.decodeUnknownOption(ReactComponents);

export const isHttpUrl = (url: string | undefined): url is string =>
  url !== undefined && (url.startsWith("http://") || url.startsWith("https://"));

/** Unarchived grabs matching `url` by `pageUrlKey`, projected to the minimal content-script payload. */
export const annotationsForUrl = (grabs: ReadonlyArray<Grab>, url: string): Array<PageAnnotation> => {
  const key = pageUrlKey(url);
  return grabs
    .filter((grab) => grab.archivedAt === undefined && pageUrlKey(grab.page.url) === key)
    .map(({ id, note, locator }) => ({ id, note, locator }));
};

const requireTopFrame = (sender: chrome.runtime.MessageSender): chrome.tabs.Tab & { readonly id: number } => {
  const tab = sender.tab;
  if (tab?.id === undefined || sender.frameId !== 0) {
    throw new Error("Grabs can only be modified from a page's top frame.");
  }
  return tab as chrome.tabs.Tab & { readonly id: number };
};

export const probeElement = async (
  message: unknown,
  sender: chrome.runtime.MessageSender,
): Promise<ReactComponents> => {
  const tab = requireTopFrame(sender);
  const request = decodeProbeRequest(message);
  // Enrichment only: a page without React, or a failed probe, still yields [].
  const probed = await chrome.scripting
    .executeScript({ target: { tabId: tab.id }, world: "MAIN", func: probeReact, args: [request.probeAttribute] })
    .then(([result]) => result?.result)
    .catch(() => undefined);
  return Option.getOrElse(decodeReact(probed), () => []);
};

export const saveGrab = async (message: unknown, sender: chrome.runtime.MessageSender) => {
  requireTopFrame(sender);
  const request = decodeRequest(message);

  const grab: Grab = {
    id: crypto.randomUUID(),
    createdAt: Date.now(),
    note: request.note,
    page: request.page,
    element: request.element,
    locator: request.locator,
    react: request.react,
  };
  await setWithQuotaCompaction({ [grabStorageKey(grab.id)]: encodeGrab(grab) }).catch(() => {
    throw new Error("Couldn't save on this device. Try again.");
  });
};

export const updateGrabNote = async (message: unknown, sender: chrome.runtime.MessageSender) => {
  const tab = requireTopFrame(sender);
  const request = decodeUpdateRequest(message);
  const key = grabStorageKey(request.id);
  const senderUrl = tab.url ?? sender.url;
  const note = request.note.trim();

  await withStorageLock(async () => {
    const items: Record<string, unknown> = await chrome.storage.local.get(key);
    const existing = Option.getOrUndefined(decodeGrab(items[key]));
    if (!existing) throw new Error("This grab no longer exists.");
    if (senderUrl !== undefined && pageUrlKey(senderUrl) !== pageUrlKey(existing.page.url)) {
      throw new Error("This grab belongs to a different page.");
    }
    const updated: Grab = { ...existing, note };
    await setWithQuotaCompactionUnlocked({ [key]: encodeGrab(updated) }, (snapshot) => {
      const latest = Option.getOrUndefined(decodeGrab(snapshot[key]));
      if (!latest) return {};
      return { [key]: encodeGrab({ ...latest, note }) };
    });
  });
};

export const deleteGrab = async (message: unknown, sender: chrome.runtime.MessageSender) => {
  const tab = requireTopFrame(sender);
  const request = decodeDeleteRequest(message);
  const key = grabStorageKey(request.id);
  const senderUrl = tab.url ?? sender.url;

  await withStorageLock(async () => {
    if (senderUrl !== undefined) {
      const items: Record<string, unknown> = await chrome.storage.local.get(key);
      const existing = Option.getOrUndefined(decodeGrab(items[key]));
      if (existing && pageUrlKey(senderUrl) !== pageUrlKey(existing.page.url)) {
        throw new Error("This grab belongs to a different page.");
      }
    }
    await chrome.storage.local.remove(key);
  });
};

export const togglePickerOnTab = async (tabId: number) => {
  await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
  await chrome.tabs.sendMessage(tabId, { type: "toggle-picker" } satisfies ContentCommand);
};

let syncOrderCounter = 0;
const tabSyncGenerations = new Map<number, number>();

const nextSyncOrderToken = () => {
  syncOrderCounter += 1;
  return syncOrderCounter;
};

const isCurrentTabSync = (tabId: number, generation: number) =>
  tabSyncGenerations.get(tabId) === generation;

export const clearTabSyncGeneration = (tabId: number) => {
  tabSyncGenerations.delete(tabId);
};

const runTabAnnotationSync = async (
  tabId: number,
  url: string | undefined,
  generation: number,
  grabs?: ReadonlyArray<Grab>,
  showOutlines?: boolean,
): Promise<void> => {
  if (!isHttpUrl(url)) return;
  const expectedPageKey = pageUrlKey(url);
  const [resolvedGrabs, resolvedShowOutlines] = await Promise.all([
    grabs !== undefined ? Promise.resolve(grabs) : readGrabs(),
    showOutlines !== undefined ? Promise.resolve(showOutlines) : readSettings().then((settings) => settings.showOutlines),
  ]);
  if (!isCurrentTabSync(tabId, generation)) return;
  const annotations = resolvedShowOutlines ? annotationsForUrl(resolvedGrabs, url) : [];
  const message: Exclude<ContentCommand, { readonly type: "toggle-picker" }> = {
    type: "sync-annotations",
    pageKey: expectedPageKey,
    showOutlines: resolvedShowOutlines,
    annotations,
  };
  const shouldInject = resolvedShowOutlines && annotations.length > 0;
  try {
    await sendAnnotationToTab(tabId, expectedPageKey, message, {
      injectIfMissing: shouldInject,
      isStale: () => !isCurrentTabSync(tabId, generation),
    });
  } catch {
    // Tab navigated away, closed, or restricts scripting.
  }
};

export const syncTabAnnotations = async (
  tabId: number,
  url: string | undefined,
  grabs?: ReadonlyArray<Grab>,
  showOutlines?: boolean,
): Promise<void> => {
  const generation = nextSyncOrderToken();
  tabSyncGenerations.set(tabId, generation);
  await runTabAnnotationSync(tabId, url, generation, grabs, showOutlines);
};

let syncRunning = false;
let syncPending = false;

export const syncAllTabAnnotations = async (): Promise<void> => {
  if (syncRunning) {
    syncPending = true;
    return;
  }
  syncRunning = true;
  try {
    do {
      syncPending = false;
      const batchToken = nextSyncOrderToken();
      const [grabs, settings, tabs] = await Promise.all([
        readGrabs(),
        readSettings(),
        chrome.tabs.query({}),
      ]);
      await Promise.all(
        tabs.flatMap((tab) => {
          if (tab.id === undefined) return [];
          const latest = tabSyncGenerations.get(tab.id) ?? 0;
          if (latest >= batchToken) return [];
          tabSyncGenerations.set(tab.id, batchToken);
          return [runTabAnnotationSync(tab.id, tab.url, batchToken, grabs, settings.showOutlines)];
        }),
      );
    } while (syncPending);
  } finally {
    syncRunning = false;
  }
};
