import { Effect, Layer } from "effect";

import { grabStorageKey } from "../grab/grab.models.ts";
import { attempt, chromeCollection, readGrabs } from "../popup/collection.chrome.layer.ts";
import { Collection, copyGrabs } from "../popup/collection.service.ts";
import { originOf } from "../popup/popup.sites.ts";
import { SETTINGS_STORAGE_KEY } from "../settings/settings.models.ts";
import {
  clearTabSyncGeneration,
  deleteGrab,
  probeElement,
  saveGrab,
  syncAllTabAnnotations,
  syncTabAnnotations,
  togglePickerOnTab,
  updateGrabNote,
} from "./background.sync.ts";

// Keeps saved notes and page details out of content scripts, which run inside web pages.
void chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
void chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);

const offscreenUrl = "src/offscreen/offscreen.html";

const writeClipboardOffscreen = async (text: string) => {
  // A worker restart mid-copy can leave the page open, and Chrome allows only one.
  await chrome.offscreen.closeDocument().catch(() => undefined);
  await chrome.offscreen.createDocument({
    url: offscreenUrl,
    reasons: [chrome.offscreen.Reason.CLIPBOARD],
    justification: "Copy the grab prompt from a keyboard shortcut",
  });
  try {
    const reply: { ok?: boolean; message?: string } | undefined = await chrome.runtime.sendMessage({ type: "clipboard", text });
    if (!reply?.ok) throw new Error(reply?.message ?? "the clipboard page didn't answer");
  } finally {
    await chrome.offscreen.closeDocument();
  }
};

const workerCollection = Layer.succeed(Collection)({
  ...chromeCollection,
  writeClipboard: (text) => attempt(() => writeClipboardOffscreen(text), "Couldn't copy to the clipboard"),
});

const flashBadge = async (tabId: number, text: string) => {
  await chrome.action.setBadgeText({ tabId, text });
  setTimeout(() => void chrome.action.setBadgeText({ tabId, text: "" }), 3000);
};

const showError = async (tabId: number, title: string) => {
  await chrome.action.setBadgeText({ tabId, text: "!" });
  await chrome.action.setTitle({ tabId, title });
};

/** Copies the saved (not archived) grabs from the tab's site; the badge shows how many. */
const copySiteGrabs = async (tabId: number) => {
  // Re-read the tab: the activeTab grant from the shortcut is what exposes its URL.
  const { url } = await chrome.tabs.get(tabId);
  const origin = url === undefined ? undefined : originOf(url);
  const grabs = (await readGrabs()).filter(
    (grab) => grab.archivedAt === undefined && originOf(grab.page.url) === origin,
  );
  if (grabs.length === 0) return flashBadge(tabId, "0");
  await Effect.runPromise(copyGrabs(grabs).pipe(Effect.provide(workerCollection)));
  await flashBadge(tabId, String(grabs.length));
};

// Ignores repeat presses while a copy runs, so one prompt never races another for the clipboard.
let copying = false;

// The shortcut grants activeTab for this tab; restricted pages reject the injection.
chrome.commands.onCommand.addListener(async (command, tab) => {
  if (tab?.id === undefined) return;
  if (command === "toggle-selection") {
    try {
      await togglePickerOnTab(tab.id);
    } catch (error) {
      await showError(tab.id, `UI Annotator can't select on this page: ${String(error)}`);
    }
  }
  if (command === "copy-all" && !copying) {
    copying = true;
    try {
      await copySiteGrabs(tab.id);
    } catch (error) {
      await showError(tab.id, `UI Annotator couldn't copy: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      copying = false;
    }
  }
});

const grabPrefix = grabStorageKey("");

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.status === "complete" || changeInfo.url !== undefined) {
    void syncTabAnnotations(tabId, changeInfo.url ?? tab.url);
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  clearTabSyncGeneration(tabId);
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  const relevant = Object.keys(changes).some((key) => key.startsWith(grabPrefix) || key === SETTINGS_STORAGE_KEY);
  if (relevant) void syncAllTabAnnotations();
});

const respondAsync = (run: () => Promise<void>, respond: (response: unknown) => void) => {
  run().then(
    () => respond({ ok: true }),
    (error: unknown) =>
      respond({
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      }),
  );
  return true;
};

chrome.runtime.onMessage.addListener((message: { type?: unknown; request?: unknown }, sender, respond) => {
  if (message.type === "probe") {
    probeElement(message, sender).then(
      (react) => respond({ ok: true, react }),
      (error: unknown) =>
        respond({
          ok: false,
          message: error instanceof Error ? error.message : String(error),
        }),
    );
    return true;
  }
  if (message.type === "grab") return respondAsync(() => saveGrab(message.request, sender), respond);
  if (message.type === "update-grab-note") return respondAsync(() => updateGrabNote(message.request, sender), respond);
  if (message.type === "delete-grab") return respondAsync(() => deleteGrab(message.request, sender), respond);
  return false;
});
