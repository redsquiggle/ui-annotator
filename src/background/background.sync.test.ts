import { expect, test } from "bun:test";

import { type Grab, grabStorageKey } from "../grab/grab.models.ts";
import { DEFAULT_SETTINGS, SETTINGS_STORAGE_KEY } from "../settings/settings.models.ts";
import {
  annotationsForUrl,
  deleteGrab,
  isHttpUrl,
  syncAllTabAnnotations,
  syncTabAnnotations,
  togglePickerOnTab,
  updateGrabNote,
} from "./background.sync.ts";

const makeGrab = (id: string, overrides: Partial<Grab> = {}): Grab => ({
  id,
  createdAt: 1_700_000_000_000,
  note: `Note ${id}`,
  page: { title: "Checkout", url: "https://example.test/checkout#step-1" },
  element: { tag: "button", id: `btn-${id}`, classes: ["primary"], role: "button", label: "Pay", text: "Pay" },
  locator: [{ root: "document", xpath: "/html[1]/body[1]/button[1]" }],
  react: [{ name: "PayButton", source: "src/PayButton.tsx:10:2" }],
  ...overrides,
});

const createMockLocks = () => {
  const queues = new Map<string, Promise<void>>();
  return {
    request: async <T>(
      name: string,
      _options: { mode?: "exclusive" | "shared" },
      callback: () => Promise<T> | T,
    ): Promise<T> => {
      const previous = queues.get(name) ?? Promise.resolve();
      let release!: () => void;
      const current = new Promise<void>((resolve) => {
        release = resolve;
      });
      queues.set(name, current);
      await previous;
      try {
        return await callback();
      } finally {
        release();
        if (queues.get(name) === current) queues.delete(name);
      }
    },
  };
};

type TabCall = {
  injected: Array<{ tabId: number; files: Array<string> }>;
  messages: Array<{ tabId: number; message: unknown }>;
};

const withMockChrome = async (
  initial: Record<string, unknown>,
  options: {
    tabs?: Array<{ id: number; url?: string }>;
    injectedTabIds?: Set<number>;
  },
  run: (data: Record<string, unknown>, calls: TabCall) => Promise<void>,
) => {
  const data = structuredClone(initial);
  const calls: TabCall = { injected: [], messages: [] };
  const injectedTabIds = options.injectedTabIds ?? new Set<number>();
  const tabs = options.tabs ?? [];

  const previousChrome = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  const previousLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", { configurable: true, value: createMockLocks() });
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      storage: {
        local: {
          get: async (keys: null | string | ReadonlyArray<string>) => {
            if (keys === null) return structuredClone(data);
            if (typeof keys === "string") {
              return keys in data ? { [keys]: structuredClone(data[keys]) } : {};
            }
            const out: Record<string, unknown> = {};
            for (const key of keys) {
              if (key in data) out[key] = structuredClone(data[key]);
            }
            return out;
          },
          set: async (updates: Record<string, unknown>) => {
            for (const [key, value] of Object.entries(updates)) {
              data[key] = structuredClone(value);
            }
          },
          remove: async (keys: string | ReadonlyArray<string>) => {
            for (const key of Array.isArray(keys) ? keys : [keys]) {
              delete data[key];
            }
          },
        },
      },
      tabs: {
        query: async () => tabs,
        sendMessage: async (tabId: number, message: unknown) => {
          calls.messages.push({ tabId, message });
          if (!injectedTabIds.has(tabId)) {
            throw new Error("Could not establish connection. Receiving end does not exist.");
          }
          return { ok: true };
        },
      },
      scripting: {
        executeScript: async ({ target, files }: { target: { tabId: number }; files: Array<string> }) => {
          calls.injected.push({ tabId: target.tabId, files });
          injectedTabIds.add(target.tabId);
          return [];
        },
      },
    },
  });

  try {
    await run(data, calls);
  } finally {
    if (previousChrome) Object.defineProperty(globalThis, "chrome", previousChrome);
    else Reflect.deleteProperty(globalThis, "chrome");
    if (previousLocks) Object.defineProperty(navigator, "locks", previousLocks);
    else Reflect.deleteProperty(navigator, "locks");
  }
};

test("isHttpUrl allows only http and https URLs", () => {
  expect(isHttpUrl("https://example.test/page")).toBe(true);
  expect(isHttpUrl("http://localhost:3000/")).toBe(true);
  expect(isHttpUrl("chrome://settings")).toBe(false);
  expect(isHttpUrl("chrome-extension://abc/popup.html")).toBe(false);
  expect(isHttpUrl("about:blank")).toBe(false);
  expect(isHttpUrl(undefined)).toBe(false);
});

test("annotationsForUrl filters unarchived grabs by pageUrlKey and strips sensitive fields", () => {
  const grabs = [
    makeGrab("active-match", { page: { title: "A", url: "https://example.test/checkout#other" } }),
    makeGrab("archived-match", { archivedAt: 1_700_000_001_000 }),
    makeGrab("query-mismatch", { page: { title: "B", url: "https://example.test/checkout?tab=2" } }),
    makeGrab("other-path", { page: { title: "C", url: "https://example.test/cart" } }),
  ];

  const payload = annotationsForUrl(grabs, "https://example.test/checkout#top");
  expect(payload).toEqual([
    {
      id: "active-match",
      note: "Note active-match",
      locator: [{ root: "document", xpath: "/html[1]/body[1]/button[1]" }],
    },
  ]);
  expect(Object.keys(payload[0]!)).toEqual(["id", "note", "locator"]);
});

test("updateGrabNote updates only note and preserves id, createdAt, element, locator, react, and archivedAt", async () => {
  const original = makeGrab("g1", { archivedAt: 1_700_000_050_000 });
  const key = grabStorageKey("g1");
  await withMockChrome({ [key]: original }, {}, async (data) => {
    await updateGrabNote(
      { id: "g1", note: "  Updated note  " },
      { tab: { id: 1, url: "https://example.test/checkout#step-2" } as chrome.tabs.Tab, frameId: 0 },
    );

    expect(data[key]).toEqual({
      ...original,
      note: "Updated note",
    });

    await expect(
      updateGrabNote(
        { id: "g1", note: "Wrong page" },
        { tab: { id: 2, url: "https://evil.test/checkout" } as chrome.tabs.Tab, frameId: 0 },
      ),
    ).rejects.toThrow("different page");

    await expect(
      updateGrabNote(
        { id: "g1", note: "Subframe" },
        { tab: { id: 1, url: "https://example.test/checkout" } as chrome.tabs.Tab, frameId: 1 },
      ),
    ).rejects.toThrow("top frame");

    await expect(
      updateGrabNote(
        { id: "missing", note: "Nope" },
        { tab: { id: 1, url: "https://example.test/checkout" } as chrome.tabs.Tab, frameId: 0 },
      ),
    ).rejects.toThrow("no longer exists");
  });
});

test("deleteGrab removes matching grab and rejects subframes or mismatched pages", async () => {
  const original = makeGrab("g1");
  const key = grabStorageKey("g1");
  await withMockChrome({ [key]: original }, {}, async (data) => {
    await expect(
      deleteGrab(
        { id: "g1" },
        { tab: { id: 1, url: "https://evil.test/checkout" } as chrome.tabs.Tab, frameId: 0 },
      ),
    ).rejects.toThrow("different page");
    expect(key in data).toBe(true);

    await expect(
      deleteGrab(
        { id: "g1" },
        { tab: { id: 1, url: "https://example.test/checkout" } as chrome.tabs.Tab, frameId: 2 },
      ),
    ).rejects.toThrow("top frame");
    expect(key in data).toBe(true);

    await deleteGrab(
      { id: "g1" },
      { tab: { id: 1, url: "https://example.test/checkout" } as chrome.tabs.Tab, frameId: 0 },
    );
    expect(key in data).toBe(false);
  });
});

test("togglePickerOnTab injects content.js and sends toggle-picker", async () => {
  await withMockChrome({}, {}, async (_data, calls) => {
    await togglePickerOnTab(7);
    expect(calls.injected).toEqual([{ tabId: 7, files: ["content.js"] }]);
    expect(calls.messages).toEqual([{ tabId: 7, message: { type: "toggle-picker" } }]);
  });
});

test("syncTabAnnotations injects only when showOutlines is true and matching saved grabs exist", async () => {
  const grab = makeGrab("g1");
  await withMockChrome(
    {
      [grabStorageKey("g1")]: grab,
      [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, showOutlines: true },
    },
    { injectedTabIds: new Set([3]) },
    async (_data, calls) => {
      // Non-http tab skipped.
      await syncTabAnnotations(1, "chrome://extensions");
      expect(calls.injected).toHaveLength(0);
      expect(calls.messages).toHaveLength(0);

      // Un-injected tab with no matching grabs is not injected.
      await syncTabAnnotations(2, "https://example.test/empty");
      expect(calls.injected).toHaveLength(0);

      // Already-injected tab with no matching grabs still receives sync message to clear outlines.
      await syncTabAnnotations(3, "https://example.test/empty");
      expect(calls.injected).toHaveLength(0);
      expect(calls.messages.at(-1)).toEqual({
        tabId: 3,
        message: { type: "sync-annotations", showOutlines: true, annotations: [] },
      });

      // Un-injected tab WITH matching grabs gets injected then synced with PageAnnotation payload.
      await syncTabAnnotations(4, "https://example.test/checkout#hash");
      expect(calls.injected).toEqual([{ tabId: 4, files: ["content.js"] }]);
      expect(calls.messages.at(-1)).toEqual({
        tabId: 4,
        message: {
          type: "sync-annotations",
          showOutlines: true,
          annotations: [{ id: "g1", note: "Note g1", locator: grab.locator }],
        },
      });
    },
  );

  // When showOutlines is false, un-injected matching tabs are not injected; already-injected tabs are notified.
  await withMockChrome(
    {
      [grabStorageKey("g1")]: grab,
      [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, showOutlines: false },
    },
    {
      tabs: [
        { id: 10, url: "https://example.test/checkout" },
        { id: 11, url: "https://example.test/checkout" },
      ],
      injectedTabIds: new Set([11]),
    },
    async (_data, calls) => {
      await syncAllTabAnnotations();
      expect(calls.injected).toHaveLength(0);
      expect(calls.messages).toContainEqual({
        tabId: 11,
        message: { type: "sync-annotations", showOutlines: false, annotations: [] },
      });
    },
  );
});
