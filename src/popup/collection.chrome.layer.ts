import { Effect, Layer, Option, Queue, Schema, Stream } from "effect";

import { Grab, grabStorageKey } from "../grab/grab.models.ts";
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
};

/** @see {@link Collection} */
export const collectionChromeLayer = Layer.succeed(Collection)(chromeCollection);
