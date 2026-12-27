import { Effect, Layer, Option, Queue, Schema, Stream } from "effect";

import type { ContentCommand } from "../content/content.tsx";
import { Grab, grabStorageKey, type PageAnnotation, pageUrlKey } from "../grab/grab.models.ts";
import {
  DEFAULT_SETTINGS,
  decodeSettings,
  Settings,
  SETTINGS_STORAGE_KEY,
  SHORTCUT_URL,
  type ShortcutCommand,
} from "../settings/settings.models.ts";
import { Collection, CollectionError, validateSettingsTemplates } from "./collection.service.ts";

const prefix = grabStorageKey("");
const storageLockName = "ui-annotator:storage.local";
const decodeGrab = Schema.decodeUnknownOption(Grab);
const encodeGrab = Schema.encodeSync(Grab);
const encodeSettings = Schema.encodeSync(Settings);
const shortcutOrder: ReadonlyArray<ShortcutCommand["name"]> = ["toggle-selection", "copy-all"];
const shortcutFallback: Record<ShortcutCommand["name"], string> = {
  "toggle-selection": "Select an element to grab",
  "copy-all": "Copy a prompt for this site's saved grabs",
};

export const withStorageLock = async <A>(run: () => Promise<A>): Promise<A> =>
  navigator.locks.request(storageLockName, { mode: "exclusive" }, run);

const isQuotaError = (error: unknown) =>
  /quota/i.test(error instanceof Error ? `${error.name} ${error.message}` : String(error));

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const compactedLegacyGrabs = (items: Record<string, unknown>) => {
  const compacted: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(items)) {
    if (!key.startsWith(prefix)) continue;
    const decoded = decodeGrab(value);
    if (Option.isNone(decoded)) continue;
    const encoded = encodeGrab(decoded.value);
    if (isRecord(value) && Object.keys(value).some((field) => !(field in encoded))) {
      compacted[key] = encoded;
    }
  }
  return compacted;
};

export const setWithQuotaCompactionUnlocked = async (
  updates: Record<string, unknown>,
  onRetry?: (snapshot: Record<string, unknown>) => Record<string, unknown>,
) => {
  try {
    await chrome.storage.local.set(updates);
  } catch (error) {
    if (!isQuotaError(error)) throw error;
    const snapshot: Record<string, unknown> = await chrome.storage.local.get(null);
    const compacted = compactedLegacyGrabs(snapshot);
    if (Object.keys(compacted).length === 0) throw error;
    const retryUpdates = onRetry ? onRetry(snapshot) : updates;
    await chrome.storage.local.set({ ...compacted, ...retryUpdates });
  }
};

/** Writes `updates`; on a quota error, compacts legacy grab records into the same write and retries once. */
export const setWithQuotaCompaction = (
  updates: Record<string, unknown>,
  onRetry?: (snapshot: Record<string, unknown>) => Record<string, unknown>,
) => withStorageLock(() => setWithQuotaCompactionUnlocked(updates, onRetry));

const archiveUpdates = (
  grabs: ReadonlyArray<Grab>,
  present: Record<string, unknown>,
  archivedAt: number,
) =>
  Object.fromEntries(
    grabs.flatMap((grab) => {
      const key = grabStorageKey(grab.id);
      if (!(key in present)) return [];
      const existing = Option.getOrUndefined(decodeGrab(present[key]));
      const target = existing ?? grab;
      return [[key, encodeGrab({ ...target, archivedAt: target.archivedAt ?? grab.archivedAt ?? archivedAt })]];
    }),
  );

export const attempt = <A>(run: () => Promise<A>, context?: string) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) => {
      const reason = cause instanceof Error ? cause.message : String(cause);
      return new CollectionError({ message: context ? `${context} (${reason})` : reason });
    },
  });

export const readGrabs = async () => {
  const items: Record<string, unknown> = await chrome.storage.local.get(null);
  return Object.entries(items)
    .filter(([key]) => key.startsWith(prefix))
    .flatMap(([, value]) => Option.toArray(decodeGrab(value)))
    .sort((a, b) => b.createdAt - a.createdAt);
};

export const readSettings = async (): Promise<Settings> => {
  const items: Record<string, unknown> = await chrome.storage.local.get(SETTINGS_STORAGE_KEY);
  return decodeSettings(items[SETTINGS_STORAGE_KEY]);
};

/** Emits once now, then after every change to local storage. */
const storageReads = Stream.callback<void>(
  (queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const listener = (_: unknown, area: string) => area === "local" && Queue.offerUnsafe(queue, undefined);
        chrome.storage.onChanged.addListener(listener);
        Queue.offerUnsafe(queue, undefined);
        return listener;
      }),
      (listener) => Effect.sync(() => chrome.storage.onChanged.removeListener(listener)),
    ),
  { bufferSize: 1, strategy: "sliding" },
);
const tabChanges = Stream.callback<void>(
  (queue) => Effect.acquireRelease(
    Effect.sync(() => {
      const refresh = () => { Queue.offerUnsafe(queue, undefined); };
      const updated = (_: number, change: { url?: string; status?: string }, tab: chrome.tabs.Tab) => {
        if (tab.active && (change.url !== undefined || change.status === "complete")) refresh();
      };
      chrome.tabs.onActivated.addListener(refresh);
      chrome.tabs.onUpdated.addListener(updated);
      chrome.windows.onFocusChanged.addListener(refresh);
      refresh();
      return () => {
        chrome.tabs.onActivated.removeListener(refresh);
        chrome.tabs.onUpdated.removeListener(updated);
        chrome.windows.onFocusChanged.removeListener(refresh);
      };
    }),
    (unsubscribe) => Effect.sync(unsubscribe),
  ),
  { bufferSize: 1, strategy: "sliding" },
);

const isHttpUrl = (url: string | undefined): url is string =>
  url !== undefined && (url.startsWith("http://") || url.startsWith("https://"));

const toPageAnnotation = ({ id, note, locator }: Grab): PageAnnotation => ({ id, note, locator });

const matchingSavedAnnotations = (grabs: ReadonlyArray<Grab>, url: string): Array<PageAnnotation> => {
  const key = pageUrlKey(url);
  return grabs
    .filter((grab) => grab.archivedAt === undefined && pageUrlKey(grab.page.url) === key)
    .map(toPageAnnotation);
};

const sameIdSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) =>
  a.size === b.size && [...a].every((id) => b.has(id));

type AnnotationCommand = Exclude<ContentCommand, { readonly type: "toggle-picker" }>;

export type TopFrameInfo = { readonly documentId: string; readonly url: string };

/** Reads the live top-frame documentId and URL using existing `scripting` permissions. */
export const getTopFrameInfo = async (tabId: number): Promise<TopFrameInfo | undefined> => {
  const results = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    func: () => location.href,
  });
  const top = results?.[0];
  if (!top?.documentId || typeof top.result !== "string") return undefined;
  return { documentId: top.documentId, url: top.result };
};

/**
 * Sends an annotation command only to the verified live top-frame document matching
 * `expectedPageKey`. Re-verifies before and after optional injection, and binds
 * `chrome.tabs.sendMessage` to `{ frameId: 0, documentId }`.
 */
export const sendAnnotationToTab = async <T>(
  tabId: number,
  expectedPageKey: string,
  message: AnnotationCommand,
  options: { readonly injectIfMissing: boolean; readonly isStale?: () => boolean },
): Promise<T | undefined> => {
  if (options.isStale?.()) return undefined;
  const initial = await getTopFrameInfo(tabId);
  if (!initial || options.isStale?.() || pageUrlKey(initial.url) !== expectedPageKey) return undefined;
  try {
    return await chrome.tabs.sendMessage(tabId, message, { frameId: 0, documentId: initial.documentId });
  } catch {
    if (!options.injectIfMissing || options.isStale?.()) return undefined;
  }
  const beforeInject = await getTopFrameInfo(tabId);
  if (!beforeInject || options.isStale?.() || pageUrlKey(beforeInject.url) !== expectedPageKey) return undefined;
  const injectedResults = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [0] },
    files: ["content.js"],
  });
  if (options.isStale?.()) return undefined;
  const afterInject = await getTopFrameInfo(tabId);
  if (
    !afterInject ||
    options.isStale?.() ||
    pageUrlKey(afterInject.url) !== expectedPageKey ||
    afterInject.documentId !== beforeInject.documentId
  ) {
    return undefined;
  }
  const injectedDocId = injectedResults?.[0]?.documentId;
  if (injectedDocId && injectedDocId !== afterInject.documentId) return undefined;
  return await chrome.tabs.sendMessage(tabId, message, { frameId: 0, documentId: afterInject.documentId });
};

const DEFAULT_REPROBE_INTERVAL_MS = 750;
const DEFAULT_PROBE_BACKOFF_MAX_MS = 30_000;

type ProbeBackoff = {
  readonly key: string;
  readonly failures: number;
  readonly retryAt: number;
};

type ProbeGuard = {
  readonly isBlocked: (key: string, now: number) => boolean;
  readonly captureEpoch: () => number;
  readonly recordFailure: (key: string, epoch: number, now: number) => void;
  readonly recordSuccess: (key: string, epoch: number) => void;
};

const probeActiveTabGrabs = async (guard: ProbeGuard): Promise<ReadonlySet<string>> => {
  const epoch = guard.captureEpoch();
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id === undefined || !isHttpUrl(tab.url)) return new Set();
  const pageKey = pageUrlKey(tab.url);
  const probeKey = `${tab.id}:${pageKey}`;
  if (guard.isBlocked(probeKey, Date.now())) return new Set();
  const grabs = await readGrabs();
  const matching = matchingSavedAnnotations(grabs, tab.url);
  if (matching.length === 0) return new Set();
  try {
    const response = await sendAnnotationToTab<{ ok?: boolean; ids?: ReadonlyArray<string> }>(
      tab.id,
      pageKey,
      {
        type: "probe-grabs",
        pageKey,
        annotations: matching.map(({ id, locator }) => ({ id, locator })),
      },
      {
        injectIfMissing: true,
        isStale: () => guard.captureEpoch() !== epoch,
      },
    );
    if (guard.captureEpoch() !== epoch) return new Set();
    if (!response?.ok || !Array.isArray(response.ids)) return new Set();
    guard.recordSuccess(probeKey, epoch);
    const allowed = new Set(matching.map(({ id }) => id));
    return new Set(response.ids.filter((id): id is string => typeof id === "string" && allowed.has(id)));
  } catch {
    guard.recordFailure(probeKey, epoch, Date.now());
    return new Set();
  }
};

export const renderedGrabIdsStream = (
  reprobeIntervalMs = DEFAULT_REPROBE_INTERVAL_MS,
  options?: { readonly backoffBaseMs?: number; readonly backoffMaxMs?: number },
) => {
  const backoffBaseMs = options?.backoffBaseMs ?? reprobeIntervalMs;
  const backoffMaxMs = Math.max(backoffBaseMs, options?.backoffMaxMs ?? DEFAULT_PROBE_BACKOFF_MAX_MS);
  let blockedProbe: ProbeBackoff | undefined;
  let resetEpoch = 0;
  const guard: ProbeGuard = {
    isBlocked: (key, now) => blockedProbe?.key === key && now < blockedProbe.retryAt,
    captureEpoch: () => resetEpoch,
    recordFailure: (key, epoch, now) => {
      if (epoch !== resetEpoch) return;
      const failures = blockedProbe?.key === key ? blockedProbe.failures + 1 : 1;
      const delay = Math.min(backoffMaxMs, backoffBaseMs * 2 ** Math.min(failures - 1, 16));
      blockedProbe = { key, failures, retryAt: now + delay };
    },
    recordSuccess: (key, epoch) => {
      if (epoch !== resetEpoch) return;
      if (blockedProbe?.key === key) blockedProbe = undefined;
    },
  };
  const events = Stream.callback<void>(
    (queue) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const refresh = (resetBlocked: boolean) => {
            if (resetBlocked) {
              resetEpoch += 1;
              blockedProbe = undefined;
            }
            Queue.offerUnsafe(queue, undefined);
          };
          const onActivated = () => refresh(true);
          const onFocusChanged = () => refresh(true);
          const updated = (_: number, change: { url?: string; status?: string }, tab: chrome.tabs.Tab) => {
            if (tab.active && (change.url !== undefined || change.status === "complete")) refresh(true);
          };
          const storageChanged = (changes: Record<string, unknown>, area: string) => {
            if (area === "local" && Object.keys(changes).some((key) => key.startsWith(prefix))) refresh(true);
          };
          const timer = setInterval(() => {
            if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
            refresh(false);
          }, reprobeIntervalMs);
          chrome.tabs.onActivated.addListener(onActivated);
          chrome.tabs.onUpdated.addListener(updated);
          chrome.windows.onFocusChanged.addListener(onFocusChanged);
          chrome.storage.onChanged.addListener(storageChanged);
          refresh(true);
          return () => {
            clearInterval(timer);
            chrome.tabs.onActivated.removeListener(onActivated);
            chrome.tabs.onUpdated.removeListener(updated);
            chrome.windows.onFocusChanged.removeListener(onFocusChanged);
            chrome.storage.onChanged.removeListener(storageChanged);
          };
        }),
        (unsubscribe) => Effect.sync(unsubscribe),
      ),
    { bufferSize: 1, strategy: "sliding" },
  );

  return events.pipe(
    Stream.mapEffect(() =>
      attempt(() => probeActiveTabGrabs(guard)).pipe(Effect.orElseSucceed((): ReadonlySet<string> => new Set())),
    ),
    Stream.changesWith(sameIdSet),
  );
};

/** The Chrome implementation as a plain object, so the service worker can swap the clipboard. */
export const chromeCollection: Collection["Service"] = {
  grabs: storageReads.pipe(
    Stream.mapEffect(() => attempt(readGrabs, "Couldn't read saved grabs")),
  ),
  remove: (ids) =>
    attempt(
      () => withStorageLock(() => chrome.storage.local.remove(ids.map(grabStorageKey))),
      "Couldn't delete grabs",
    ),
  archive: (grabs) => {
    const archivedAt = Date.now();
    return attempt(
      () =>
        withStorageLock(async () => {
          // Only entries that still exist: a delete that finished during the copy must not come back.
          const present = await chrome.storage.local.get(grabs.map(({ id }) => grabStorageKey(id)));
          const updates = archiveUpdates(grabs, present, archivedAt);
          if (Object.keys(updates).length === 0) return;
          await setWithQuotaCompactionUnlocked(updates, (snapshot) => archiveUpdates(grabs, snapshot, archivedAt));
        }),
      "Couldn't archive grabs",
    );
  },
  writeClipboard: (text) => attempt(() => navigator.clipboard.writeText(text), "Couldn't copy to the clipboard"),
  startSelection: attempt(async () => {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab?.id === undefined) throw new Error("no active tab");
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
    await chrome.tabs.sendMessage(tab.id, { type: "toggle-picker" });
  }, "Use the selection shortcut on a new tab. Chrome blocks selection on browser and store pages"),
  shortcut: attempt(() => chrome.commands.getAll()).pipe(
    Effect.map((commands) => commands.find(({ name }) => name === "toggle-selection")?.shortcut || undefined),
    Effect.orElseSucceed(() => undefined),
  ),
  activePageUrl: tabChanges.pipe(
    Stream.mapEffect(() => attempt(() => chrome.tabs.query({ active: true, currentWindow: true })).pipe(
      Effect.map(([tab]) => tab?.url),
      Effect.orElseSucceed(() => undefined),
    )),
  ),
  settings: storageReads.pipe(
    Stream.mapEffect(() => attempt(readSettings).pipe(Effect.orElseSucceed(() => DEFAULT_SETTINGS))),
    Stream.changes,
  ),
  saveSettings: (settings) =>
    validateSettingsTemplates(settings).pipe(
      Effect.andThen(() =>
        attempt(
          () => setWithQuotaCompaction({ [SETTINGS_STORAGE_KEY]: encodeSettings(settings) }),
          "Couldn't save settings",
        ),
      ),
    ),
  shortcuts: attempt(() => chrome.commands.getAll()).pipe(
    Effect.map((commands): ReadonlyArray<ShortcutCommand> =>
      shortcutOrder.map((name) => {
        const match = commands.find((command) => command.name === name);
        return {
          name,
          description: match?.description || shortcutFallback[name],
          shortcut: match?.shortcut || undefined,
        };
      }),
    ),
    Effect.orElseSucceed((): ReadonlyArray<ShortcutCommand> =>
      shortcutOrder.map((name) => ({
        name,
        description: shortcutFallback[name],
        shortcut: undefined,
      })),
    ),
  ),
  openShortcuts: attempt(
    () => chrome.tabs.create({ url: SHORTCUT_URL }),
    "Open chrome://extensions/shortcuts in Chrome to change bindings",
  ).pipe(Effect.asVoid),
  renderedGrabIds: renderedGrabIdsStream(),
  setShowOutlines: (show) =>
    attempt(
      () =>
        withStorageLock(async () => {
          const current = await readSettings();
          const next: Settings = { ...current, showOutlines: show };
          await setWithQuotaCompactionUnlocked({ [SETTINGS_STORAGE_KEY]: encodeSettings(next) });
        }),
      "Couldn't update outlines setting",
    ),
  openGrabOnPage: (grab) =>
    attempt(async () => {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (tab?.id === undefined) throw new Error("no active tab");
      if (!isHttpUrl(tab.url)) {
        throw new Error("Chrome blocks editing on browser and store pages");
      }
      const expectedPageKey = pageUrlKey(grab.page.url);
      if (pageUrlKey(tab.url) !== expectedPageKey) {
        throw new Error("Switch to this grab's page to open it");
      }
      const response = await sendAnnotationToTab<{ ok?: boolean; message?: string }>(
        tab.id,
        expectedPageKey,
        {
          type: "open-grab-editor",
          pageKey: expectedPageKey,
          annotation: toPageAnnotation(grab),
        },
        { injectIfMissing: true },
      );
      if (response === undefined) {
        throw new Error("Switch to this grab's page to open it");
      }
      if (!response.ok) {
        throw new Error(response.message ?? "Could not find this element on the page.");
      }
    }, "Couldn't open grab on this page"),
};

/** @see {@link Collection} */
export const collectionChromeLayer = Layer.succeed(Collection)(chromeCollection);
