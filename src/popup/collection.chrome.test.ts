import { expect, test } from "bun:test";
import { Effect, Layer, Stream } from "effect";
import { Atom, AtomRegistry, AsyncResult } from "effect/reactivity";

import type { Grab } from "../grab/grab.models.ts";
import { grabStorageKey } from "../grab/grab.models.ts";
import {
  DEFAULT_SETTINGS,
  type Settings,
  SETTINGS_STORAGE_KEY,
  SHORTCUT_URL,
} from "../settings/settings.models.ts";
import { chromeCollection, readGrabs, setWithQuotaCompaction } from "./collection.chrome.layer.ts";
import { Collection } from "./collection.service.ts";
import { collectionRuntime, shortcutsAtom } from "./popup.atoms.ts";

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

test("shortcutsAtom retains initial bindings until refreshed and reflects updated and cleared chrome.commands", async () => {
  let commands = [
    { name: "toggle-selection", description: "Pick element", shortcut: "Alt+Shift+P" },
    { name: "copy-all", description: "Copy all", shortcut: "Alt+Shift+A" },
  ];
  const previous = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      commands: {
        getAll: async () => commands,
      },
    },
  });

  const registry = AtomRegistry.make({
    initialValues: [Atom.initialValue(collectionRuntime.layer, Layer.succeed(Collection)(chromeCollection))],
  });
  const unmount = registry.mount(shortcutsAtom);

  const waitForResult = async (predicate: (shortcuts: ReadonlyArray<{ name: string; shortcut: string | undefined }>) => boolean) => {
    for (let i = 0; i < 50; i += 1) {
      const current = registry.get(shortcutsAtom);
      if (AsyncResult.isSuccess(current) && predicate(current.value)) return current.value;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for shortcutsAtom; last=${JSON.stringify(registry.get(shortcutsAtom))}`);
  };

  try {
    const initial = await waitForResult((items) => items.length === 2);
    expect(initial.map(({ name, shortcut }) => [name, shortcut])).toEqual([
      ["toggle-selection", "Alt+Shift+P"],
      ["copy-all", "Alt+Shift+A"],
    ]);

    commands = [
      { name: "toggle-selection", description: "Pick element", shortcut: "Ctrl+Shift+Y" },
      { name: "copy-all", description: "Copy all", shortcut: "" },
    ];
    await flushMicrotasks();
    const stillInitial = registry.get(shortcutsAtom);
    expect(AsyncResult.isSuccess(stillInitial)).toBe(true);
    if (AsyncResult.isSuccess(stillInitial)) {
      expect(stillInitial.value.map(({ name, shortcut }) => [name, shortcut])).toEqual([
        ["toggle-selection", "Alt+Shift+P"],
        ["copy-all", "Alt+Shift+A"],
      ]);
    }

    registry.refresh(shortcutsAtom);
    const updated = await waitForResult(
      (items) => items.find(({ name }) => name === "toggle-selection")?.shortcut === "Ctrl+Shift+Y",
    );
    expect(updated.map(({ name, shortcut }) => [name, shortcut])).toEqual([
      ["toggle-selection", "Ctrl+Shift+Y"],
      ["copy-all", undefined],
    ]);
  } finally {
    unmount();
    if (previous) Object.defineProperty(globalThis, "chrome", previous);
    else Reflect.deleteProperty(globalThis, "chrome");
  }
});
