import { expect, test } from "bun:test";

import { type Grab, grabStorageKey, pageUrlKey } from "../grab/grab.models.ts";
import { DEFAULT_SETTINGS, SETTINGS_STORAGE_KEY } from "../settings/settings.models.ts";
import {
  annotationsForUrl,
  clearTabSyncGeneration,
  deleteGrab,
  isHttpUrl,
  probeElement,
  saveGrab,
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
  injected: Array<{ tabId: number; files: Array<string>; frameIds?: Array<number> }>;
  messages: Array<{ tabId: number; message: unknown; options?: unknown }>;
};

const withMockChrome = async (
  initial: Record<string, unknown>,
  options: {
    tabs?: Array<{ id: number; url?: string }>;
    injectedTabIds?: Set<number>;
    frameInfo?: (tabId: number) => { documentId: string; url: string } | undefined;
    onBeforeInject?: (tabId: number) => void;
    onAfterInject?: (tabId: number) => void;
    onReadStorage?: (keys: null | string | ReadonlyArray<string>) => Promise<void> | void;
  },
  run: (data: Record<string, unknown>, calls: TabCall) => Promise<void>,
) => {
  const data = structuredClone(initial);
  const calls: TabCall = { injected: [], messages: [] };
  const injectedTabIds = options.injectedTabIds ?? new Set<number>();
  const tabs = options.tabs ?? [];
  const docIds = new Map<number, string>();
  const defaultFrameInfo = (tabId: number) => {
    const tab = tabs.find((entry) => entry.id === tabId);
    if (!tab?.url) return undefined;
    let docId = docIds.get(tabId);
    if (!docId) {
      docId = `doc-${tabId}`;
      docIds.set(tabId, docId);
    }
    return { documentId: docId, url: tab.url };
  };

  const previousChrome = Object.getOwnPropertyDescriptor(globalThis, "chrome");
  const previousLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
  Object.defineProperty(navigator, "locks", { configurable: true, value: createMockLocks() });
  Object.defineProperty(globalThis, "chrome", {
    configurable: true,
    value: {
      storage: {
        local: {
          get: async (keys: null | string | ReadonlyArray<string>) => {
            await options.onReadStorage?.(keys);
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
        sendMessage: async (tabId: number, message: unknown, sendOptions?: unknown) => {
          calls.messages.push({ tabId, message, ...(sendOptions !== undefined ? { options: sendOptions } : {}) });
          if (!injectedTabIds.has(tabId)) {
            throw new Error("Could not establish connection. Receiving end does not exist.");
          }
          return { ok: true };
        },
      },
      scripting: {
        executeScript: async ({
          target,
          files,
          func,
        }: {
          target: { tabId: number; frameIds?: Array<number> };
          files?: Array<string>;
          func?: () => unknown;
        }) => {
          if (func) {
            const info = (options.frameInfo ?? defaultFrameInfo)(target.tabId);
            return info ? [{ frameId: 0, documentId: info.documentId, result: info.url }] : [];
          }
          options.onBeforeInject?.(target.tabId);
          calls.injected.push({ tabId: target.tabId, files: files ?? [], ...(target.frameIds ? { frameIds: target.frameIds } : {}) });
          injectedTabIds.add(target.tabId);
          const info = (options.frameInfo ?? defaultFrameInfo)(target.tabId);
          options.onAfterInject?.(target.tabId);
          return info ? [{ frameId: 0, documentId: info.documentId }] : [];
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
  const checkoutKey = pageUrlKey("https://example.test/checkout#hash");
  const emptyKey = pageUrlKey("https://example.test/empty");
  await withMockChrome(
    {
      [grabStorageKey("g1")]: grab,
      [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, showOutlines: true },
    },
    {
      tabs: [
        { id: 2, url: "https://example.test/empty" },
        { id: 3, url: "https://example.test/empty" },
        { id: 4, url: "https://example.test/checkout#hash" },
      ],
      injectedTabIds: new Set([3]),
    },
    async (_data, calls) => {
      // Non-http tab skipped.
      await syncTabAnnotations(1, "chrome://extensions");
      expect(calls.injected).toHaveLength(0);
      expect(calls.messages).toHaveLength(0);

      // Un-injected tab with no matching grabs is not injected.
      await syncTabAnnotations(2, "https://example.test/empty");
      expect(calls.injected).toHaveLength(0);

      // Already-injected tab with no matching grabs still receives sync message bound to documentId.
      await syncTabAnnotations(3, "https://example.test/empty");
      expect(calls.injected).toHaveLength(0);
      expect(calls.messages.at(-1)).toEqual({
        tabId: 3,
        message: { type: "sync-annotations", pageKey: emptyKey, showOutlines: true, annotations: [] },
        options: { frameId: 0, documentId: "doc-3" },
      });

      // Un-injected tab WITH matching grabs gets injected into top frame then synced with documentId + pageKey.
      await syncTabAnnotations(4, "https://example.test/checkout#hash");
      expect(calls.injected).toEqual([{ tabId: 4, files: ["content.js"], frameIds: [0] }]);
      expect(calls.messages.at(-1)).toEqual({
        tabId: 4,
        message: {
          type: "sync-annotations",
          pageKey: checkoutKey,
          showOutlines: true,
          annotations: [{ id: "g1", note: "Note g1", locator: grab.locator }],
        },
        options: { frameId: 0, documentId: "doc-4" },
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
        message: {
          type: "sync-annotations",
          pageKey: pageUrlKey("https://example.test/checkout"),
          showOutlines: false,
          annotations: [],
        },
        options: { frameId: 0, documentId: "doc-11" },
      });
    },
  );
});

test("syncTabAnnotations aborts retry when URL or document changes or a newer sync supersedes it", async () => {
  const grab = makeGrab("g1");
  let frameState = { documentId: "doc-a", url: "https://example.test/checkout" };
  let probeCount = 0;

  // 1. Tab navigates from page A to page B after failed initial send -> does not inject or send to B.
  await withMockChrome(
    {
      [grabStorageKey("g1")]: grab,
      [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, showOutlines: true },
    },
    {
      frameInfo: () => {
        probeCount += 1;
        if (probeCount >= 2) {
          frameState = { documentId: "doc-b", url: "https://other.test/private" };
        }
        return frameState;
      },
    },
    async (_data, calls) => {
      await syncTabAnnotations(20, "https://example.test/checkout");
      expect(calls.injected).toHaveLength(0);
      expect(calls.messages).toHaveLength(1);
      expect(calls.messages[0]).toMatchObject({ tabId: 20, options: { frameId: 0, documentId: "doc-a" } });
    },
  );

  // 2. Same-document SPA navigation happens during injection -> retry is aborted.
  let spaState = { documentId: "doc-a", url: "https://example.test/checkout" };
  await withMockChrome(
    {
      [grabStorageKey("g1")]: grab,
      [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, showOutlines: true },
    },
    {
      frameInfo: () => spaState,
      onAfterInject: () => {
        spaState = { documentId: "doc-a", url: "https://example.test/account" };
      },
    },
    async (_data, calls) => {
      await syncTabAnnotations(21, "https://example.test/checkout");
      expect(calls.injected).toHaveLength(1);
      expect(calls.messages).toHaveLength(1);
      expect(calls.messages[0]).toMatchObject({ tabId: 21, options: { frameId: 0, documentId: "doc-a" } });
    },
  );

  // 3. A newer navigation (even to a non-HTTP URL) supersedes an in-flight sync for the same tabId.
  let releaseRead!: () => void;
  const readPaused = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });
  let started = false;
  let signalStarted!: () => void;
  const readStarted = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });

  await withMockChrome(
    {
      [grabStorageKey("g1")]: grab,
      [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, showOutlines: true },
    },
    {
      tabs: [{ id: 22, url: "https://example.test/checkout" }],
      injectedTabIds: new Set([22]),
      onReadStorage: async () => {
        if (!started) {
          started = true;
          signalStarted();
          await readPaused;
        }
      },
    },
    async (_data, calls) => {
      const older = syncTabAnnotations(22, "https://example.test/checkout");
      await readStarted;
      await syncTabAnnotations(22, "chrome://settings");
      releaseRead();
      await older;
      expect(calls.messages).toHaveLength(0);
      clearTabSyncGeneration(22);
    },
  );
});

test("syncAllTabAnnotations skips a stale batch tab when a direct navigation sync started while reads were paused", async () => {
  const routeA = "https://example.test/route-a";
  const routeB = "https://example.test/route-b";
  const grabA = makeGrab("ga", { page: { title: "A", url: routeA } });
  const grabB = makeGrab("gb", { page: { title: "B", url: routeB } });

  let releaseBatchRead!: () => void;
  const batchReadPaused = new Promise<void>((resolve) => {
    releaseBatchRead = resolve;
  });
  let signalBatchReadStarted!: () => void;
  const batchReadStarted = new Promise<void>((resolve) => {
    signalBatchReadStarted = resolve;
  });

  let releaseNavSend!: () => void;
  const navSendPaused = new Promise<void>((resolve) => {
    releaseNavSend = resolve;
  });
  let signalNavSendStarted!: () => void;
  const navSendStarted = new Promise<void>((resolve) => {
    signalNavSendStarted = resolve;
  });

  let pausedBatchRead = false;
  let pausedNavProbe = false;
  let currentUrl = routeA;
  const tabs = [{ id: 30, url: routeA }];

  await withMockChrome(
    {
      [grabStorageKey("ga")]: grabA,
      [grabStorageKey("gb")]: grabB,
      [SETTINGS_STORAGE_KEY]: { ...DEFAULT_SETTINGS, showOutlines: true },
    },
    {
      tabs,
      injectedTabIds: new Set([30]),
      frameInfo: (tabId) => ({ documentId: `doc-${tabId}`, url: currentUrl }),
      onReadStorage: async (keys) => {
        if (!pausedBatchRead && keys === null) {
          pausedBatchRead = true;
          signalBatchReadStarted();
          await batchReadPaused;
        }
      },
    },
    async (_data, calls) => {
      const originalExecuteScript = chrome.scripting.executeScript;
      chrome.scripting.executeScript = (async (injection: Parameters<typeof chrome.scripting.executeScript>[0]) => {
        if (!pausedNavProbe && injection.func && currentUrl === routeB) {
          pausedNavProbe = true;
          signalNavSendStarted();
          await navSendPaused;
        }
        return originalExecuteScript(injection);
      }) as typeof chrome.scripting.executeScript;

      const batch = syncAllTabAnnotations();
      await batchReadStarted;

      // Simulate same-document pushState from A to B while the batch awaits storage reads.
      currentUrl = routeB;
      tabs[0]!.url = routeB;
      const nav = syncTabAnnotations(30, routeB);
      await navSendStarted;

      // Release the older batch BEFORE the newer navigation sync finishes.
      releaseBatchRead();
      await batch;
      expect(calls.messages).toHaveLength(0);

      // Now finish route B's sync: it must not have been superseded by the older batch.
      releaseNavSend();
      await nav;
      expect(calls.messages).toEqual([
        {
          tabId: 30,
          message: {
            type: "sync-annotations",
            pageKey: pageUrlKey(routeB),
            showOutlines: true,
            annotations: [{ id: "gb", note: "Note gb", locator: grabB.locator }],
          },
          options: { frameId: 0, documentId: "doc-30" },
        },
      ]);
      clearTabSyncGeneration(30);
    },
  );
});

test("probeElement validates React metadata in MAIN world and saveGrab persists snapshot without re-probing", async () => {
  await withMockChrome({}, {}, async (data) => {
    const scriptCalls: Array<{ world?: string; args?: ReadonlyArray<unknown> }> = [];
    let nextResult: unknown = [{ name: "ToastCard", source: "src/ToastCard.tsx:8:2" }];
    let shouldReject = false;

    chrome.scripting.executeScript = (async (injection: {
      world?: string;
      args?: ReadonlyArray<unknown>;
    }) => {
      scriptCalls.push({ world: injection.world, args: injection.args });
      if (shouldReject) throw new Error("Frame gone");
      return [{ frameId: 0, documentId: "doc-42", result: nextResult }];
    }) as typeof chrome.scripting.executeScript;

    const topSender = { tab: { id: 42 } as chrome.tabs.Tab, frameId: 0 };
    const found = await probeElement({ probeAttribute: "data-ui-grab-abc123" }, topSender);
    expect(found).toEqual([{ name: "ToastCard", source: "src/ToastCard.tsx:8:2" }]);
    expect(scriptCalls).toEqual([{ world: "MAIN", args: ["data-ui-grab-abc123"] }]);

    // Invalid probe payload falls back to [].
    nextResult = [{ bad: true }];
    expect(await probeElement({ probeAttribute: "data-ui-grab-abc123" }, topSender)).toEqual([]);

    // Failed MAIN-world execution falls back to [].
    shouldReject = true;
    expect(await probeElement({ probeAttribute: "data-ui-grab-abc123" }, topSender)).toEqual([]);

    // Subframes and invalid probe attributes are rejected.
    await expect(
      probeElement({ probeAttribute: "data-ui-grab-abc123" }, { tab: { id: 42 } as chrome.tabs.Tab, frameId: 1 }),
    ).rejects.toThrow("top frame");
    await expect(probeElement({ probeAttribute: "bad-attr" }, topSender)).rejects.toThrow();

    // saveGrab validates and persists request.react directly without calling executeScript again.
    scriptCalls.length = 0;
    await saveGrab(
      {
        note: "Toast disappears quickly",
        page: { title: "App", url: "https://example.test/dashboard" },
        element: { tag: "div", id: "toast", classes: ["toast"], text: "Saved" },
        locator: [{ root: "document", xpath: "/html[1]/body[1]/div[1]" }],
        react: [{ name: "ToastCard", source: "src/ToastCard.tsx:8:2" }],
      },
      topSender,
    );
    expect(scriptCalls).toHaveLength(0);
    const savedValues = Object.values(data) as Array<Grab>;
    expect(savedValues).toHaveLength(1);
    expect(savedValues[0]?.react).toEqual([{ name: "ToastCard", source: "src/ToastCard.tsx:8:2" }]);
    expect(savedValues[0]?.note).toBe("Toast disappears quickly");
  });
});
