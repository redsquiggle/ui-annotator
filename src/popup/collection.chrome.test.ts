import { expect, test } from "bun:test";
import { Effect, Stream } from "effect";

import type { Grab } from "../grab/grab.models.ts";
import { grabStorageKey, pageUrlKey } from "../grab/grab.models.ts";
import {
  DEFAULT_SETTINGS,
  type Settings,
  SETTINGS_STORAGE_KEY,
  SHORTCUT_URL,
} from "../settings/settings.models.ts";
import { chromeCollection, readGrabs, renderedGrabIdsStream, setWithQuotaCompaction } from "./collection.chrome.layer.ts";

const QUOTA_BYTES = 10_485_760;
const utf8 = new TextEncoder();

const storageBytes = (data: Record<string, unknown>) =>
  Object.entries(data).reduce(
    (sum, [key, value]) => sum + utf8.encode(key).length + utf8.encode(JSON.stringify(value)).length,
    0,
  );

const makeGrab = (id: string, overrides: Partial<Grab> = {}): Grab => ({
  id,
  createdAt: 1_700_000_000_000,
  note: `Note for ${id}`,
  page: { title: "Example", url: "https://example.test/page" },
  element: { tag: "button", classes: ["primary"], text: "Save" },
  locator: [{ root: "document", xpath: "/html/body/button[1]" }],
  react: [{ name: "SaveButton" }],
  ...overrides,
});

const legacyGrab = (grab: Grab, imageBytes = 4_000_000) => ({
  ...grab,
  clipped: false,
  size: { width: 120, height: 48 },
  image: `data:image/webp;base64,${"A".repeat(imageBytes)}`,
});

const createDeferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

const flushMicrotasks = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

const createMockLocks = (lockRequests: Array<{ name: string; mode?: string }>) => {
  const queues = new Map<string, Promise<void>>();
  return {
    request: async <T>(
      name: string,
      options: { mode?: "exclusive" | "shared" },
      callback: () => Promise<T> | T,
    ): Promise<T> => {
      lockRequests.push({ name, mode: options.mode });
      const previous = queues.get(name) ?? Promise.resolve();
      const current = createDeferred();
      queues.set(name, current.promise);
      await previous;
      try {
        return await callback();
      } finally {
        current.resolve();
        if (queues.get(name) === current.promise) queues.delete(name);
      }
    },
  };
};

type ChromeStorageMock = {
  data: Record<string, unknown>;
  setCalls: Array<Record<string, unknown>>;
  removeCalls: Array<string[]>;
  lockRequests: Array<{ name: string; mode?: string }>;
  getAllCalls: number;
  changeListeners: Set<(changes: Record<string, unknown>, area: string) => void>;
  setError?: Error;
  onBeforeGetAll?: (data: Record<string, unknown>) => void;
  onAfterGetAll?: (snapshot: Record<string, unknown>) => Promise<void> | void;
};

const withChromeStorage = async (
  initial: Record<string, unknown>,
  run: (mock: ChromeStorageMock) => Promise<void>,
) => {
  const data = structuredClone(initial);
  const setCalls: Array<Record<string, unknown>> = [];
  const removeCalls: Array<string[]> = [];
  const lockRequests: Array<{ name: string; mode?: string }> = [];
  const changeListeners = new Set<(changes: Record<string, unknown>, area: string) => void>();
  const state: ChromeStorageMock = {
    data,
    setCalls,
    removeCalls,
    lockRequests,
    getAllCalls: 0,
    changeListeners,
  };

  const emitChanges = (changes: Record<string, unknown>) => {
    for (const listener of changeListeners) listener(changes, "local");
  };

  const previous = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  const previousLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: createMockLocks(lockRequests),
  });
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      storage: {
        onChanged: {
          addListener: (listener: (changes: Record<string, unknown>, area: string) => void) =>
            changeListeners.add(listener),
          removeListener: (listener: (changes: Record<string, unknown>, area: string) => void) =>
            changeListeners.delete(listener),
        },
        local: {
          get: async (keys: string | string[] | null) => {
            if (keys === null) {
              state.getAllCalls += 1;
              state.onBeforeGetAll?.(data);
              const snapshot = structuredClone(data);
              await state.onAfterGetAll?.(snapshot);
              return snapshot;
            }
            const list = Array.isArray(keys) ? keys : [keys];
            return Object.fromEntries(
              list.filter((key) => key in data).map((key) => [key, structuredClone(data[key])]),
            );
          },
          set: async (items: Record<string, unknown>) => {
            setCalls.push(structuredClone(items));
            if (state.setError) throw state.setError;
            const next = { ...data, ...structuredClone(items) };
            if (storageBytes(next) > QUOTA_BYTES) {
              throw new Error("QUOTA_BYTES quota exceeded");
            }
            Object.assign(data, structuredClone(items));
            emitChanges(
              Object.fromEntries(Object.entries(items).map(([key, value]) => [key, { newValue: value }])),
            );
          },
          remove: async (keys: string | string[]) => {
            const list = Array.isArray(keys) ? keys : [keys];
            removeCalls.push(list);
            for (const key of list) delete data[key];
            emitChanges(Object.fromEntries(list.map((key) => [key, { newValue: undefined }])));
          },
        },
      },
    },
  });
  try {
    await run(state);
  } finally {
    if (previous) Object.defineProperty(globalThis, "chrome", previous);
    else Reflect.deleteProperty(globalThis, "chrome");
    if (previousLocks) Object.defineProperty(navigator, "locks", previousLocks);
    else Reflect.deleteProperty(navigator, "locks");
  }
};

test("tracks active tabs, navigation and focus until the panel closes", async () => {
  const event = <Args extends unknown[]>() => {
    const listeners = new Set<(...args: Args) => void>();
    return {
      addListener: (listener: (...args: Args) => void) => listeners.add(listener),
      removeListener: (listener: (...args: Args) => void) => listeners.delete(listener),
      emit: (...args: Args) => listeners.forEach((listener) => listener(...args)),
      listeners,
    };
  };
  const onActivated = event<[]>();
  const onUpdated = event<[number, { url?: string; status?: string }, { active: boolean }]>();
  const onFocusChanged = event<[]>();
  let url = "https://first.test/";
  const previous = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: { tabs: { onActivated, onUpdated, query: async () => [{ url }] }, windows: { onFocusChanged } },
  });
  try {
    const seen: Array<string | undefined> = [];
    await Effect.runPromise(chromeCollection.activePageUrl.pipe(
      Stream.take(5),
      Stream.runForEach((current) => Effect.sync(() => {
        seen.push(current);
        switch (seen.length) {
          case 1:
            url = "https://second.test/";
            onActivated.emit();
            break;
          case 2:
            url += "cart";
            onUpdated.emit(2, { url }, { active: true });
            break;
          case 3:
            onUpdated.emit(2, { status: "complete" }, { active: true });
            break;
          case 4:
            url = "https://third.test/";
            onFocusChanged.emit();
        }
      })),
      Effect.timeout("2 seconds"),
    ));
    expect(seen).toEqual(["https://first.test/", "https://second.test/", "https://second.test/cart", "https://second.test/cart", "https://third.test/"]);
    for (const source of [onActivated, onUpdated, onFocusChanged]) expect(source.listeners.size).toBe(0);
  } finally {
    if (previous) Object.defineProperty(globalThis, "chrome", previous);
    else Reflect.deleteProperty(globalThis, "chrome");
  }
});

test("compacts valid legacy grabs on save quota failure without touching other keys or rewriting on read", async () => {
  const savedLegacy = makeGrab("saved-legacy", { createdAt: 100 });
  const archivedLegacy = makeGrab("archived-legacy", { createdAt: 200, archivedAt: 999 });
  const invalidGrab = { id: "corrupt", broken: true };
  const newGrab = makeGrab("new-grab", { createdAt: 300 });

  await withChromeStorage(
    {
      [grabStorageKey(savedLegacy.id)]: legacyGrab(savedLegacy, 5_600_000),
      [grabStorageKey(archivedLegacy.id)]: legacyGrab(archivedLegacy, 5_600_000),
      [grabStorageKey("invalid")]: invalidGrab,
      settings: { theme: "dark" },
    },
    async (mock) => {
      expect(storageBytes(mock.data)).toBeGreaterThan(QUOTA_BYTES);

      const read = await readGrabs();
      expect(read.map((grab) => grab.id)).toEqual([archivedLegacy.id, savedLegacy.id]);
      expect(mock.setCalls).toHaveLength(0);
      expect(mock.getAllCalls).toBe(1);

      await setWithQuotaCompaction({ [grabStorageKey(newGrab.id)]: newGrab });

      expect(mock.setCalls).toHaveLength(2);
      expect(mock.getAllCalls).toBe(2);
      expect(storageBytes(mock.data)).toBeLessThan(QUOTA_BYTES);
      expect(mock.data[grabStorageKey(savedLegacy.id)]).toEqual(savedLegacy);
      expect(mock.data[grabStorageKey(archivedLegacy.id)]).toEqual(archivedLegacy);
      expect(mock.data[grabStorageKey(newGrab.id)]).toEqual(newGrab);
      expect(mock.data[grabStorageKey("invalid")]).toEqual(invalidGrab);
      expect(mock.data.settings).toEqual({ theme: "dark" });
      expect(Object.keys(mock.setCalls[1]!).sort()).toEqual([
        grabStorageKey(archivedLegacy.id),
        grabStorageKey(newGrab.id),
        grabStorageKey(savedLegacy.id),
      ]);
    },
  );
});

test("archive compacts remaining legacy grabs on quota failure, preserves archivedAt, and avoids resurrecting deleted grabs", async () => {
  const active = makeGrab("active", { createdAt: 100 });
  const alreadyArchived = makeGrab("already-archived", { createdAt: 200, archivedAt: 1234 });
  const deletedMidFlight = makeGrab("deleted", { createdAt: 300 });
  const otherSiteLegacy = makeGrab("other-site", {
    createdAt: 400,
    page: { title: "Other", url: "https://other.test/" },
  });
  const invalidGrab = { id: "corrupt", broken: true };

  await withChromeStorage(
    {
      [grabStorageKey(active.id)]: active,
      [grabStorageKey(alreadyArchived.id)]: legacyGrab(alreadyArchived, 5_600_000),
      [grabStorageKey(deletedMidFlight.id)]: deletedMidFlight,
      [grabStorageKey(otherSiteLegacy.id)]: legacyGrab(otherSiteLegacy, 10_600_000),
      [grabStorageKey("invalid")]: invalidGrab,
      prefs: { open: true },
    },
    async (mock) => {
      mock.onBeforeGetAll = (data) => {
        delete data[grabStorageKey(deletedMidFlight.id)];
      };

      const staleAlreadyArchived: Grab = {
        id: alreadyArchived.id,
        createdAt: alreadyArchived.createdAt,
        note: alreadyArchived.note,
        page: alreadyArchived.page,
        element: alreadyArchived.element,
        locator: alreadyArchived.locator,
        react: alreadyArchived.react,
      };

      await Effect.runPromise(chromeCollection.archive([active, staleAlreadyArchived, deletedMidFlight]));

      expect(mock.setCalls).toHaveLength(2);
      expect(mock.getAllCalls).toBe(1);
      expect(storageBytes(mock.data)).toBeLessThan(QUOTA_BYTES);

      const storedActive = mock.data[grabStorageKey(active.id)] as Grab;
      expect(storedActive.archivedAt).toBeDefined();
      expect(storedActive.note).toBe(active.note);
      expect(mock.data[grabStorageKey(alreadyArchived.id)]).toEqual(alreadyArchived);
      expect(mock.data[grabStorageKey(otherSiteLegacy.id)]).toEqual(otherSiteLegacy);
      expect(grabStorageKey(deletedMidFlight.id) in mock.data).toBe(false);
      expect(mock.data[grabStorageKey("invalid")]).toEqual(invalidGrab);
      expect(mock.data.prefs).toEqual({ open: true });
    },
  );
});

test("serializes remove queued after setWithQuotaCompaction snapshot capture without resurrecting deleted legacy grabs", async () => {
  const keptLegacy = makeGrab("kept-legacy", { createdAt: 100 });
  const deletedLegacy = makeGrab("deleted-legacy", { createdAt: 200 });
  const newGrab = makeGrab("new-grab", { createdAt: 300 });
  const invalidGrab = { id: "corrupt", broken: true };

  await withChromeStorage(
    {
      [grabStorageKey(keptLegacy.id)]: legacyGrab(keptLegacy, 5_600_000),
      [grabStorageKey(deletedLegacy.id)]: legacyGrab(deletedLegacy, 5_600_000),
      [grabStorageKey("invalid")]: invalidGrab,
      settings: { theme: "dark" },
    },
    async (mock) => {
      const snapshotCaptured = createDeferred();
      const releaseRetry = createDeferred();
      mock.onAfterGetAll = async (snapshot) => {
        expect(grabStorageKey(deletedLegacy.id) in snapshot).toBe(true);
        snapshotCaptured.resolve();
        await releaseRetry.promise;
      };

      const savePromise = setWithQuotaCompaction({ [grabStorageKey(newGrab.id)]: newGrab });
      await snapshotCaptured.promise;

      const removePromise = Effect.runPromise(chromeCollection.remove([deletedLegacy.id]));
      await flushMicrotasks();
      expect(mock.removeCalls).toHaveLength(0);

      releaseRetry.resolve();
      await Promise.all([savePromise, removePromise]);

      expect(mock.removeCalls).toEqual([[grabStorageKey(deletedLegacy.id)]]);
      expect(grabStorageKey(deletedLegacy.id) in mock.data).toBe(false);
      expect(mock.data[grabStorageKey(keptLegacy.id)]).toEqual(keptLegacy);
      expect(mock.data[grabStorageKey(newGrab.id)]).toEqual(newGrab);
      expect(mock.data[grabStorageKey("invalid")]).toEqual(invalidGrab);
      expect(mock.data.settings).toEqual({ theme: "dark" });
      expect(storageBytes(mock.data)).toBeLessThan(QUOTA_BYTES);
      expect(mock.lockRequests).toHaveLength(2);
      expect(new Set(mock.lockRequests.map(({ name }) => name)).size).toBe(1);
      expect(mock.lockRequests.every(({ mode }) => mode === "exclusive")).toBe(true);
    },
  );
});

test("serializes remove queued after archive snapshot capture without deadlock or resurrecting deleted grabs", async () => {
  const active = makeGrab("active", { createdAt: 100 });
  const alreadyArchived = makeGrab("already-archived", { createdAt: 200, archivedAt: 1234 });
  const deletedTarget = makeGrab("deleted-target", { createdAt: 300 });
  const deletedLegacy = makeGrab("deleted-legacy", {
    createdAt: 400,
    page: { title: "Other", url: "https://deleted.test/" },
  });
  const keptLegacy = makeGrab("kept-legacy", {
    createdAt: 500,
    page: { title: "Kept", url: "https://kept.test/" },
  });
  const invalidGrab = { id: "corrupt", broken: true };

  await withChromeStorage(
    {
      [grabStorageKey(active.id)]: active,
      [grabStorageKey(alreadyArchived.id)]: legacyGrab(alreadyArchived, 5_600_000),
      [grabStorageKey(deletedTarget.id)]: deletedTarget,
      [grabStorageKey(deletedLegacy.id)]: legacyGrab(deletedLegacy, 5_600_000),
      [grabStorageKey(keptLegacy.id)]: legacyGrab(keptLegacy, 5_600_000),
      [grabStorageKey("invalid")]: invalidGrab,
      prefs: { open: true },
    },
    async (mock) => {
      const snapshotCaptured = createDeferred();
      const releaseRetry = createDeferred();
      mock.onAfterGetAll = async (snapshot) => {
        expect(grabStorageKey(deletedTarget.id) in snapshot).toBe(true);
        expect(grabStorageKey(deletedLegacy.id) in snapshot).toBe(true);
        snapshotCaptured.resolve();
        await releaseRetry.promise;
      };

      const staleAlreadyArchived: Grab = {
        id: alreadyArchived.id,
        createdAt: alreadyArchived.createdAt,
        note: alreadyArchived.note,
        page: alreadyArchived.page,
        element: alreadyArchived.element,
        locator: alreadyArchived.locator,
        react: alreadyArchived.react,
      };

      const archivePromise = Effect.runPromise(
        chromeCollection.archive([active, staleAlreadyArchived, deletedTarget]),
      );
      await snapshotCaptured.promise;

      const removePromise = Effect.runPromise(
        chromeCollection.remove([deletedTarget.id, deletedLegacy.id]),
      );
      await flushMicrotasks();
      expect(mock.removeCalls).toHaveLength(0);

      releaseRetry.resolve();
      await Promise.all([archivePromise, removePromise]);

      expect(mock.removeCalls).toEqual([[grabStorageKey(deletedTarget.id), grabStorageKey(deletedLegacy.id)]]);
      expect(grabStorageKey(deletedTarget.id) in mock.data).toBe(false);
      expect(grabStorageKey(deletedLegacy.id) in mock.data).toBe(false);
      const storedActive = mock.data[grabStorageKey(active.id)] as Grab;
      expect(storedActive.archivedAt).toBeDefined();
      expect(storedActive.note).toBe(active.note);
      expect(mock.data[grabStorageKey(alreadyArchived.id)]).toEqual(alreadyArchived);
      expect(mock.data[grabStorageKey(keptLegacy.id)]).toEqual(keptLegacy);
      expect(mock.data[grabStorageKey("invalid")]).toEqual(invalidGrab);
      expect(mock.data.prefs).toEqual({ open: true });
      expect(storageBytes(mock.data)).toBeLessThan(QUOTA_BYTES);
      expect(mock.lockRequests).toHaveLength(2);
      expect(new Set(mock.lockRequests.map(({ name }) => name)).size).toBe(1);
      expect(mock.lockRequests.every(({ mode }) => mode === "exclusive")).toBe(true);
    },
  );
});

test("fails cleanly without looping or deleting data on non-quota and uncompactable quota errors", async () => {
  const existing = makeGrab("existing");
  const next = makeGrab("next");

  await withChromeStorage({ [grabStorageKey(existing.id)]: legacyGrab(existing, 100) }, async (mock) => {
    mock.setError = new Error("storage temporarily unavailable");
    await expect(setWithQuotaCompaction({ [grabStorageKey(next.id)]: next })).rejects.toThrow(
      "storage temporarily unavailable",
    );
    expect(mock.getAllCalls).toBe(0);
    expect(mock.setCalls).toHaveLength(1);
    expect(mock.data[grabStorageKey(existing.id)]).toEqual(legacyGrab(existing, 100));
  });

  const hugeNonGrab = "B".repeat(QUOTA_BYTES + 100);
  await withChromeStorage(
    {
      [grabStorageKey(existing.id)]: existing,
      other: hugeNonGrab,
    },
    async (mock) => {
      await expect(setWithQuotaCompaction({ [grabStorageKey(next.id)]: next })).rejects.toThrow(/quota/i);
      expect(mock.getAllCalls).toBe(1);
      expect(mock.setCalls).toHaveLength(1);
      expect(mock.data[grabStorageKey(existing.id)]).toEqual(existing);
      expect(mock.data.other).toBe(hugeNonGrab);
    },
  );

  await withChromeStorage(
    {
      [grabStorageKey(existing.id)]: legacyGrab(existing, 100),
      other: hugeNonGrab,
    },
    async (mock) => {
      await expect(setWithQuotaCompaction({ [grabStorageKey(next.id)]: next })).rejects.toThrow(/quota/i);
      expect(mock.getAllCalls).toBe(1);
      expect(mock.setCalls).toHaveLength(2);
      expect(mock.data[grabStorageKey(existing.id)]).toEqual(legacyGrab(existing, 100));
      expect(mock.data.other).toBe(hugeNonGrab);
    },
  );
});

test("settings emits DEFAULT_SETTINGS for absent or malformed settings:v1 without writing on read", async () => {
  await withChromeStorage({}, async (mock) => {
    const initial = await Effect.runPromise(Stream.runHead(chromeCollection.settings));
    expect(initial._tag).toBe("Some");
    if (initial._tag === "Some") expect(initial.value).toEqual(DEFAULT_SETTINGS);
    expect(mock.setCalls).toHaveLength(0);
    expect(mock.changeListeners.size).toBe(0);
  });

  await withChromeStorage(
    { [SETTINGS_STORAGE_KEY]: { wrapperTemplate: 42, itemTemplate: null, archiveOnCopy: "yes" } },
    async (mock) => {
      const initial = await Effect.runPromise(Stream.runHead(chromeCollection.settings));
      expect(initial._tag).toBe("Some");
      if (initial._tag === "Some") expect(initial.value).toEqual(DEFAULT_SETTINGS);
      expect(mock.setCalls).toHaveLength(0);
      expect(mock.changeListeners.size).toBe(0);
    },
  );

  await withChromeStorage(
    { [SETTINGS_STORAGE_KEY]: { wrapperTemplate: "{{grabs}}", itemTemplate: "{{#note}}", archiveOnCopy: false } },
    async (mock) => {
      const initial = await Effect.runPromise(Stream.runHead(chromeCollection.settings));
      expect(initial._tag).toBe("Some");
      if (initial._tag === "Some") expect(initial.value).toEqual(DEFAULT_SETTINGS);
      expect(mock.setCalls).toHaveLength(0);
      expect(mock.changeListeners.size).toBe(0);
    },
  );
});

test("saveSettings locks, persists settings:v1 with quota compaction, preserves unrelated keys, and re-emits on settings changes only", async () => {
  const existingLegacy = makeGrab("legacy", { createdAt: 100 });
  const updatedGrab = makeGrab("other-grab", { createdAt: 200 });
  const nextSettings: Settings = {
    wrapperTemplate: "Review ({{count}}):\n{{grabs}}",
    itemTemplate: "- {{text}} ({{note}})",
    archiveOnCopy: false,
    showOutlines: false,
  };

  const initialNonImageBytes = storageBytes({
    [grabStorageKey(existingLegacy.id)]: legacyGrab(existingLegacy, 0),
    [grabStorageKey(updatedGrab.id)]: updatedGrab,
    settings: { theme: "dark" },
  });
  const imageBytes = QUOTA_BYTES - initialNonImageBytes - 10;

  await withChromeStorage(
    {
      [grabStorageKey(existingLegacy.id)]: legacyGrab(existingLegacy, imageBytes),
      settings: { theme: "dark" },
    },
    async (mock) => {
      const seen: Array<Settings> = [];
      const streamRun = Effect.runPromise(
        chromeCollection.settings.pipe(
          Stream.take(2),
          Stream.runForEach((value) =>
            Effect.promise(async () => {
              seen.push(value);
              if (seen.length === 1) {
                await chrome.storage.local.set({ [grabStorageKey(updatedGrab.id)]: updatedGrab });
                await flushMicrotasks();
                await Effect.runPromise(chromeCollection.saveSettings(nextSettings));
              }
            }),
          ),
          Effect.timeout("2 seconds"),
        ),
      );

      await streamRun;

      expect(seen).toEqual([DEFAULT_SETTINGS, nextSettings]);
      expect(mock.data[SETTINGS_STORAGE_KEY]).toEqual(nextSettings);
      expect(mock.data[grabStorageKey(existingLegacy.id)]).toEqual(existingLegacy);
      expect(mock.data[grabStorageKey(updatedGrab.id)]).toEqual(updatedGrab);
      expect(mock.data.settings).toEqual({ theme: "dark" });
      expect(mock.lockRequests).toEqual([{ name: "ui-annotator:storage.local", mode: "exclusive" }]);
      expect(mock.changeListeners.size).toBe(0);
    },
  );
});

test("saveSettings fails with CollectionError on invalid Mustache syntax without overwriting stored settings", async () => {
  const existing: Settings = {
    wrapperTemplate: "Keep:\n{{grabs}}",
    itemTemplate: "- {{text}}",
    archiveOnCopy: false,
    showOutlines: true,
  };

  await withChromeStorage({ [SETTINGS_STORAGE_KEY]: existing }, async (mock) => {
    const badWrapper = await Effect.runPromise(
      chromeCollection.saveSettings({ ...existing, wrapperTemplate: "{{#grabs}}unclosed" }).pipe(Effect.flip),
    );
    expect(badWrapper._tag).toBe("CollectionError");

    const badItem = await Effect.runPromise(
      chromeCollection.saveSettings({ ...existing, itemTemplate: "{{#note}}unclosed" }).pipe(Effect.flip),
    );
    expect(badItem._tag).toBe("CollectionError");

    expect(mock.setCalls).toHaveLength(0);
    expect(mock.data[SETTINGS_STORAGE_KEY]).toEqual(existing);
  });
});

test("shortcuts returns toggle-selection and copy-all entries and openShortcuts opens the Chrome shortcuts page", async () => {
  const createdUrls: Array<string | undefined> = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      commands: {
        getAll: async () => [
          { name: "toggle-selection", description: "Pick element", shortcut: "Alt+Shift+P" },
          { name: "copy-all", description: "", shortcut: "" },
        ],
      },
      tabs: {
        create: async ({ url }: { url?: string }) => {
          createdUrls.push(url);
          return {};
        },
      },
    },
  });
  try {
    const shortcuts = await Effect.runPromise(chromeCollection.shortcuts);
    expect(shortcuts).toEqual([
      { name: "toggle-selection", description: "Pick element", shortcut: "Alt+Shift+P" },
      { name: "copy-all", description: "Copy a prompt for this site's saved grabs", shortcut: undefined },
    ]);

    await Effect.runPromise(chromeCollection.openShortcuts);
    expect(createdUrls).toEqual([SHORTCUT_URL]);
  } finally {
    if (previous) Object.defineProperty(globalThis, "chrome", previous);
    else Reflect.deleteProperty(globalThis, "chrome");
  }
});

test("startSelection injects content.js and sends toggle-picker to the active tab", async () => {
  const calls: Array<unknown> = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      tabs: {
        query: async () => [{ id: 42 }],
        sendMessage: async (tabId: number, message: unknown) => {
          calls.push({ kind: "sendMessage", tabId, message });
          return { ok: true };
        },
      },
      scripting: {
        executeScript: async (injection: unknown) => {
          calls.push({ kind: "executeScript", injection });
          return [];
        },
      },
    },
  });
  try {
    await Effect.runPromise(chromeCollection.startSelection);
    expect(calls).toEqual([
      { kind: "executeScript", injection: { target: { tabId: 42 }, files: ["content.js"] } },
      { kind: "sendMessage", tabId: 42, message: { type: "toggle-picker" } },
    ]);
  } finally {
    if (previous) Object.defineProperty(globalThis, "chrome", previous);
    else Reflect.deleteProperty(globalThis, "chrome");
  }
});

test("setShowOutlines locks storage, updates only showOutlines, and defaults cleanly when absent", async () => {
  const existing: Settings = {
    wrapperTemplate: "Review ({{count}}):\n{{grabs}}",
    itemTemplate: "- {{text}}",
    archiveOnCopy: false,
    showOutlines: true,
  };

  await withChromeStorage(
    {
      [SETTINGS_STORAGE_KEY]: existing,
      unrelated: { keep: true },
    },
    async (mock) => {
      await Effect.runPromise(chromeCollection.setShowOutlines(false));
      expect(mock.data[SETTINGS_STORAGE_KEY]).toEqual({ ...existing, showOutlines: false });
      expect(mock.data.unrelated).toEqual({ keep: true });
      expect(mock.lockRequests).toEqual([{ name: "ui-annotator:storage.local", mode: "exclusive" }]);
    },
  );

  await withChromeStorage({}, async (mock) => {
    await Effect.runPromise(chromeCollection.setShowOutlines(false));
    expect(mock.data[SETTINGS_STORAGE_KEY]).toEqual({ ...DEFAULT_SETTINGS, showOutlines: false });
  });
});

test("renderedGrabIds skips restricted or unmatched tabs, probes matching saved grabs, and ignores settings changes", async () => {
  const makeEvent = <Args extends unknown[]>() => {
    const listeners = new Set<(...args: Args) => void>();
    return {
      addListener: (listener: (...args: Args) => void) => listeners.add(listener),
      removeListener: (listener: (...args: Args) => void) => listeners.delete(listener),
      emit: (...args: Args) => listeners.forEach((listener) => listener(...args)),
      listeners,
    };
  };

  const onActivated = makeEvent<[]>();
  const onUpdated = makeEvent<[number, { url?: string; status?: string }, { active: boolean }]>();
  const onFocusChanged = makeEvent<[]>();
  const onStorageChanged = makeEvent<[Record<string, unknown>, string]>();

  const matchingA = makeGrab("match-a", { page: { title: "Checkout", url: "https://example.test/checkout#top" } });
  const matchingB = makeGrab("match-b", { page: { title: "Checkout", url: "https://example.test/checkout" } });
  const otherPath = makeGrab("other-path", { page: { title: "Cart", url: "https://example.test/cart" } });
  const archivedSameUrl = makeGrab("archived", {
    page: { title: "Checkout", url: "https://example.test/checkout" },
    archivedAt: 123,
  });

  const storage: Record<string, unknown> = {
    [grabStorageKey(matchingA.id)]: matchingA,
    [grabStorageKey(matchingB.id)]: matchingB,
    [grabStorageKey(otherPath.id)]: otherPath,
    [grabStorageKey(archivedSameUrl.id)]: archivedSameUrl,
  };

  let activeTab = { id: 1, url: "chrome://settings" };
  let injected = false;
  let injectShouldFail = false;
  const calls: Array<unknown> = [];

  const previous = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      storage: {
        onChanged: onStorageChanged,
        local: {
          get: async () => structuredClone(storage),
        },
      },
      tabs: {
        onActivated,
        onUpdated,
        query: async () => [activeTab],
        sendMessage: async (tabId: number, message: unknown, options?: unknown) => {
          calls.push({ kind: "sendMessage", tabId, message, options });
          if (!injected) throw new Error("Receiving end does not exist.");
          return { ok: true, ids: [matchingA.id, "unexpected-id"] };
        },
      },
      windows: { onFocusChanged },
      scripting: {
        executeScript: async (injection: { target: { tabId: number; frameIds?: Array<number> }; files?: Array<string>; func?: () => unknown }) => {
          if (injection.func) {
            return [{ frameId: 0, documentId: `doc-${injection.target.tabId}`, result: activeTab.url }];
          }
          calls.push({ kind: "executeScript", injection });
          if (injectShouldFail) throw new Error("Cannot access contents of url");
          injected = true;
          return [{ frameId: 0, documentId: `doc-${injection.target.tabId}` }];
        },
      },
    },
  });

  try {
    const seq: Array<Array<string>> = [];
    await Effect.runPromise(
      chromeCollection.renderedGrabIds.pipe(
        Stream.take(3),
        Stream.runForEach((ids) =>
          Effect.promise(async () => {
            seq.push([...ids].sort());
            if (seq.length === 1) {
              expect(calls).toHaveLength(0);
              activeTab = { id: 2, url: "https://other.test/empty" };
              onActivated.emit();
              await flushMicrotasks();
              expect(calls).toHaveLength(0);

              // Settings change must not trigger a probe.
              onStorageChanged.emit({ [SETTINGS_STORAGE_KEY]: { newValue: DEFAULT_SETTINGS } }, "local");
              await flushMicrotasks();
              expect(calls).toHaveLength(0);

              activeTab = { id: 3, url: "https://example.test/checkout" };
              onUpdated.emit(3, { url: activeTab.url }, { active: true });
            } else if (seq.length === 2) {
              // Injects once into top frame and probes only the matching saved grabs with documentId + pageKey.
              const checkoutKey = pageUrlKey("https://example.test/checkout");
              expect(calls).toEqual([
                {
                  kind: "sendMessage",
                  tabId: 3,
                  message: {
                    type: "probe-grabs",
                    pageKey: checkoutKey,
                    annotations: [
                      { id: matchingA.id, locator: matchingA.locator },
                      { id: matchingB.id, locator: matchingB.locator },
                    ],
                  },
                  options: { frameId: 0, documentId: "doc-3" },
                },
                { kind: "executeScript", injection: { target: { tabId: 3, frameIds: [0] }, files: ["content.js"] } },
                {
                  kind: "sendMessage",
                  tabId: 3,
                  message: {
                    type: "probe-grabs",
                    pageKey: checkoutKey,
                    annotations: [
                      { id: matchingA.id, locator: matchingA.locator },
                      { id: matchingB.id, locator: matchingB.locator },
                    ],
                  },
                  options: { frameId: 0, documentId: "doc-3" },
                },
              ]);

              // Switching to a restricted http page where injection throws emits empty set cleanly.
              injected = false;
              injectShouldFail = true;
              activeTab = { id: 4, url: "https://example.test/checkout" };
              onActivated.emit();
            }
          }),
        ),
        Effect.timeout("2 seconds"),
      ),
    );

    expect(seq).toEqual([[], [matchingA.id], []]);
    expect(onActivated.listeners.size).toBe(0);
    expect(onUpdated.listeners.size).toBe(0);
    expect(onFocusChanged.listeners.size).toBe(0);
    expect(onStorageChanged.listeners.size).toBe(0);
  } finally {
    if (previous) Object.defineProperty(globalThis, "chrome", previous);
    else Reflect.deleteProperty(globalThis, "chrome");
  }
});

test("renderedGrabIds updates on DOM-only show/hide transitions without tab, focus, or storage events even with outlines off", async () => {
  const makeEvent = <Args extends unknown[]>() => {
    const listeners = new Set<(...args: Args) => void>();
    return {
      addListener: (listener: (...args: Args) => void) => listeners.add(listener),
      removeListener: (listener: (...args: Args) => void) => listeners.delete(listener),
      listeners,
    };
  };

  const onActivated = makeEvent<[]>();
  const onUpdated = makeEvent<[]>();
  const onFocusChanged = makeEvent<[]>();
  const onStorageChanged = makeEvent<[]>();
  const grab = makeGrab("dyn-1", { page: { title: "Checkout", url: "https://example.test/checkout" } });
  const storage: Record<string, unknown> = {
    [grabStorageKey(grab.id)]: grab,
    [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, showOutlines: false },
  };
  let renderedIds: Array<string> = [grab.id];
  const phases = [
    [grab.id], // initial: visible
    [], // DOM hides/unmounts without any tab/focus/storage event
    [grab.id], // DOM reveals/mounts without any tab/focus/storage event
  ];
  let probeCount = 0;

  const previous = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      storage: {
        onChanged: onStorageChanged,
        local: { get: async () => structuredClone(storage) },
      },
      tabs: {
        onActivated,
        onUpdated,
        query: async () => [{ id: 5, url: "https://example.test/checkout" }],
        sendMessage: async () => {
          renderedIds = phases[Math.min(probeCount, phases.length - 1)]!;
          probeCount += 1;
          return { ok: true, ids: renderedIds };
        },
      },
      windows: { onFocusChanged },
      scripting: {
        executeScript: async ({ func }: { func?: () => unknown }) =>
          func ? [{ frameId: 0, documentId: "doc-5", result: "https://example.test/checkout" }] : [],
      },
    },
  });

  try {
    const seen: Array<Array<string>> = [];
    await Effect.runPromise(
      renderedGrabIdsStream(25).pipe(
        Stream.take(3),
        Stream.runForEach((ids) => Effect.sync(() => seen.push([...ids]))),
        Effect.timeout("2 seconds"),
      ),
    );
    expect(seen).toEqual([[grab.id], [], [grab.id]]);
    expect(onActivated.listeners.size).toBe(0);
    expect(onUpdated.listeners.size).toBe(0);
    expect(onFocusChanged.listeners.size).toBe(0);
    expect(onStorageChanged.listeners.size).toBe(0);
  } finally {
    if (previous) Object.defineProperty(globalThis, "chrome", previous);
    else Reflect.deleteProperty(globalThis, "chrome");
  }
});

test("renderedGrabIds recovers automatically after a transient executeScript failure once backoff elapses and ignores stale rejections after a reset", async () => {
  const makeEvent = <Args extends unknown[]>() => {
    const listeners = new Set<(...args: Args) => void>();
    return {
      addListener: (listener: (...args: Args) => void) => listeners.add(listener),
      removeListener: (listener: (...args: Args) => void) => listeners.delete(listener),
      emit: (...args: Args) => listeners.forEach((listener) => listener(...args)),
      listeners,
    };
  };

  const onActivated = makeEvent<[]>();
  const onUpdated = makeEvent<[number, { url?: string; status?: string }, { active: boolean }]>();
  const onFocusChanged = makeEvent<[]>();
  const onStorageChanged = makeEvent<[Record<string, unknown>, string]>();
  const grab = makeGrab("retry-1", { page: { title: "Checkout", url: "https://example.test/checkout" } });
  const storage: Record<string, unknown> = {
    [grabStorageKey(grab.id)]: grab,
    [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, showOutlines: false },
  };

  let failOnce = true;
  let scriptCalls = 0;
  let injected = false;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      storage: {
        onChanged: onStorageChanged,
        local: { get: async () => structuredClone(storage) },
      },
      tabs: {
        onActivated,
        onUpdated,
        query: async () => [{ id: 8, url: "https://example.test/checkout" }],
        sendMessage: async () => {
          if (!injected) throw new Error("Receiving end does not exist.");
          return { ok: true, ids: [grab.id] };
        },
      },
      windows: { onFocusChanged },
      scripting: {
        executeScript: async ({ func }: { func?: () => unknown }) => {
          if (func) return [{ frameId: 0, documentId: "doc-8", result: "https://example.test/checkout" }];
          scriptCalls += 1;
          if (failOnce) {
            failOnce = false;
            throw new Error("Transient injection failure");
          }
          injected = true;
          return [{ frameId: 0, documentId: "doc-8" }];
        },
      },
    },
  });

  try {
    // Part 1: Reject the first executeScript once, then recover automatically on timer ticks with NO external events.
    const seen: Array<Array<string>> = [];
    await Effect.runPromise(
      renderedGrabIdsStream(20, { backoffBaseMs: 30, backoffMaxMs: 120 }).pipe(
        Stream.take(2),
        Stream.runForEach((ids) => Effect.sync(() => seen.push([...ids]))),
        Effect.timeout("2 seconds"),
      ),
    );
    expect(seen).toEqual([[], [grab.id]]);
    expect(scriptCalls).toBe(2);

    // Part 2: A stale rejection completing after a reset event must not block the queued reload probe.
    injected = false;
    scriptCalls = 0;
    let rejectStale!: (error: Error) => void;
    const staleRejected = new Promise<never>((_, reject) => {
      rejectStale = reject;
    });
    let signalFirstStarted!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      signalFirstStarted = resolve;
    });
    let staleInjectIssued = false;

    (globalThis.chrome as typeof chrome).scripting.executeScript = (async ({ func }: { func?: () => unknown }) => {
      if (func) return [{ frameId: 0, documentId: "doc-8", result: "https://example.test/checkout" }];
      scriptCalls += 1;
      if (!staleInjectIssued) {
        staleInjectIssued = true;
        signalFirstStarted();
        return staleRejected;
      }
      injected = true;
      return [{ frameId: 0, documentId: "doc-8" }];
    }) as typeof chrome.scripting.executeScript;

    const staleSeq: Array<Array<string>> = [];
    const run = Effect.runPromise(
      renderedGrabIdsStream(500, { backoffBaseMs: 60_000, backoffMaxMs: 60_000 }).pipe(
        Stream.take(2),
        Stream.runForEach((ids) => Effect.sync(() => staleSeq.push([...ids]))),
        Effect.timeout("2 seconds"),
      ),
    );

    await firstStarted;
    // Trigger reload reset (bumps epoch and clears backoff), THEN reject the older in-flight probe.
    onUpdated.emit(8, { status: "complete" }, { active: true });
    rejectStale(new Error("Stale injection failure"));
    await run;

    expect(staleSeq).toEqual([[], [grab.id]]);
    expect(scriptCalls).toBe(2);
    expect(onActivated.listeners.size).toBe(0);
    expect(onUpdated.listeners.size).toBe(0);
    expect(onFocusChanged.listeners.size).toBe(0);
    expect(onStorageChanged.listeners.size).toBe(0);
  } finally {
    if (previous) Object.defineProperty(globalThis, "chrome", previous);
    else Reflect.deleteProperty(globalThis, "chrome");
  }
});

test("openGrabOnPage injects when needed, fails cleanly on missing element without re-injecting, and rejects restricted or mismatched tabs", async () => {
  const grab = makeGrab("g1", { page: { title: "Checkout", url: "https://example.test/checkout#hash" } });
  const expectedKey = pageUrlKey(grab.page.url);
  let activeTab: { id?: number; url?: string } = { id: 10, url: "chrome://extensions" };
  let liveFrame = { documentId: "doc-10", url: "https://example.test/checkout" };
  let injected = false;
  let reply: { ok?: boolean; message?: string } = { ok: true };
  let navigateAfterInitialSend = false;
  const calls: Array<unknown> = [];

  const previous = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      tabs: {
        query: async () => [activeTab],
        sendMessage: async (tabId: number, message: unknown, options?: unknown) => {
          calls.push({ kind: "sendMessage", tabId, message, options });
          if (!injected) {
            if (navigateAfterInitialSend) {
              liveFrame = { documentId: "doc-other", url: "https://evil.test/steal" };
            }
            throw new Error("Receiving end does not exist.");
          }
          return reply;
        },
      },
      scripting: {
        executeScript: async (injection: { target: { tabId: number; frameIds?: Array<number> }; files?: Array<string>; func?: () => unknown }) => {
          if (injection.func) {
            return [{ frameId: 0, documentId: liveFrame.documentId, result: liveFrame.url }];
          }
          calls.push({ kind: "executeScript", injection });
          injected = true;
          return [{ frameId: 0, documentId: liveFrame.documentId }];
        },
      },
    },
  });

  try {
    const restrictedErr = await Effect.runPromise(chromeCollection.openGrabOnPage(grab).pipe(Effect.flip));
    expect(restrictedErr.message).toContain("browser and store pages");
    expect(calls).toHaveLength(0);

    activeTab = { id: 10, url: "https://example.test/cart" };
    const mismatchErr = await Effect.runPromise(chromeCollection.openGrabOnPage(grab).pipe(Effect.flip));
    expect(mismatchErr.message).toContain("Switch to this grab's page");
    expect(calls).toHaveLength(0);

    activeTab = { id: 10, url: "https://example.test/checkout" };
    await Effect.runPromise(chromeCollection.openGrabOnPage(grab));
    expect(calls).toEqual([
      {
        kind: "sendMessage",
        tabId: 10,
        message: {
          type: "open-grab-editor",
          pageKey: expectedKey,
          annotation: { id: grab.id, note: grab.note, locator: grab.locator },
        },
        options: { frameId: 0, documentId: "doc-10" },
      },
      { kind: "executeScript", injection: { target: { tabId: 10, frameIds: [0] }, files: ["content.js"] } },
      {
        kind: "sendMessage",
        tabId: 10,
        message: {
          type: "open-grab-editor",
          pageKey: expectedKey,
          annotation: { id: grab.id, note: grab.note, locator: grab.locator },
        },
        options: { frameId: 0, documentId: "doc-10" },
      },
    ]);

    // Navigation between failed initial send and retry aborts without injecting or delivering to page B.
    calls.length = 0;
    injected = false;
    navigateAfterInitialSend = true;
    liveFrame = { documentId: "doc-10", url: "https://example.test/checkout" };
    const navErr = await Effect.runPromise(chromeCollection.openGrabOnPage(grab).pipe(Effect.flip));
    expect(navErr.message).toContain("Switch to this grab's page");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ kind: "sendMessage", tabId: 10, options: { frameId: 0, documentId: "doc-10" } });

    calls.length = 0;
    injected = true;
    navigateAfterInitialSend = false;
    liveFrame = { documentId: "doc-10", url: "https://example.test/checkout" };
    reply = { ok: false, message: "Could not find this element on the page." };
    const missingErr = await Effect.runPromise(chromeCollection.openGrabOnPage(grab).pipe(Effect.flip));
    expect(missingErr.message).toContain("Could not find this element on the page.");
    expect(calls).toHaveLength(1);
  } finally {
    if (previous) Object.defineProperty(globalThis, "chrome", previous);
    else Reflect.deleteProperty(globalThis, "chrome");
  }
});
