import { expect, test } from "bun:test";
import { Schema } from "effect";

import { GrabRequest } from "../grab/grab.models.ts";
import {
  findOpenAutoPopover,
  findOpenModalDialog,
  findOverlayMountBoundary,
  frameViewportOffset,
  freezeAnimations,
  inaccessibleFrameShields,
  isDocumentMountable,
  isElementRendered,
  isInsideOpenAutoPopover,
  locate,
  probeAttribute,
  resolveLocator,
  saveGrab,
  scrollElementIntoView,
  snapshotElement,
} from "./content.dom.ts";

const withGlobals = async (overrides: Record<string, unknown>, run: () => Promise<void>) => {
  const previous = Object.entries(overrides).map(([key]) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  try {
    await run();
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
};

const makeElement = () => {
  const attributes = new Map<string, string>();
  const removed: Array<string> = [];
  const doc = { title: "LAN App", defaultView: null };
  const element = {
    isConnected: true,
    localName: "button",
    id: "submit",
    classList: ["primary"],
    namespaceURI: "http://www.w3.org/1999/xhtml",
    parentElement: null,
    parentNode: null,
    innerText: "Submit",
    ownerDocument: doc,
    getRootNode: () => doc,
    getAttribute: () => null,
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    removeAttribute: (name: string) => {
      removed.push(name);
      attributes.delete(name);
    },
  } as unknown as Element;
  return { element, doc, attributes, removed };
};

test("snapshotElement probes React immediately and saveGrab succeeds even after element disconnects", async () => {
  const { element, doc, attributes, removed } = makeElement();
  const events: Array<string> = [];
  const sent: Array<{ type: string; probeAttribute?: string; request?: unknown }> = [];
  const state = { saving: false, error: undefined as string | undefined };
  let probeObservedTarget = false;

  await withGlobals(
    {
      crypto: {
        randomUUID: undefined,
        getRandomValues: (bytes: Uint8Array) => {
          bytes.set([0x0a, 0x1b, 0x2c, 0x3d, 0x4e, 0x5f]);
          return bytes;
        },
      },
      document: doc,
      location: { href: "http://192.168.1.20:3000/settings" },
      chrome: {
        runtime: {
          sendMessage: async (message: { type: string; probeAttribute?: string; request?: unknown }) => {
            sent.push(message);
            if (message.type === "probe") {
              probeObservedTarget = attributes.get(message.probeAttribute!) === "target";
              return { ok: true, react: [{ name: "SaveButton", source: "src/SaveButton.tsx:4:1" }] };
            }
            return { ok: true };
          },
        },
      },
    },
    async () => {
      expect(probeAttribute()).toBe("data-ui-grab-0a1b2c3d4e5f");
      const snapshot = snapshotElement(element);
      // Element unmounts before the user finishes typing and clicks Save.
      (element as { isConnected: boolean }).isConnected = false;
      expect(await snapshot.react).toEqual([{ name: "SaveButton", source: "src/SaveButton.tsx:4:1" }]);
      expect(probeObservedTarget).toBe(true);
      expect(removed).toEqual(["data-ui-grab-0a1b2c3d4e5f"]);
      expect(attributes.size).toBe(0);

      await saveGrab(snapshot, "  Check spacing  ", {
        onStart: () => {
          state.saving = true;
          state.error = undefined;
          events.push("start");
        },
        onSaved: () => {
          state.saving = false;
          events.push("saved");
        },
        onError: (message) => {
          state.saving = false;
          state.error = message;
          events.push("error");
        },
      });
    },
  );

  expect(events).toEqual(["start", "saved"]);
  expect(state).toEqual({ saving: false, error: undefined });
  expect(sent.map((message) => message.type)).toEqual(["probe", "grab"]);
  const decoded = Schema.decodeUnknownSync(GrabRequest)(sent[1]!.request);
  expect(decoded).toEqual({
    note: "Check spacing",
    page: { title: "LAN App", url: "http://192.168.1.20:3000/settings" },
    element: { tag: "button", id: "submit", classes: ["primary"], text: "Submit" },
    locator: [{ root: "document", xpath: "/button[1]" }],
    react: [{ name: "SaveButton", source: "src/SaveButton.tsx:4:1" }],
  });
});

test("snapshotElement falls back to empty React metadata on probe errors and saveGrab reports send failures", async () => {
  const { element, doc, removed } = makeElement();
  const state = { saving: false, error: undefined as string | undefined };
  let saved = false;

  await withGlobals(
    {
      crypto: {
        randomUUID: undefined,
        getRandomValues: () => {
          throw new Error("Entropy unavailable");
        },
      },
      document: doc,
      location: { href: "http://192.168.1.20:3000/settings" },
      chrome: {
        runtime: {
          sendMessage: async () => ({ ok: false, message: "Storage full" }),
        },
      },
    },
    async () => {
      const snapshot = snapshotElement(element);
      expect(await snapshot.react).toEqual([]);
      expect(removed).toEqual([]);

      await saveGrab(snapshot, "Keep my note", {
        onStart: () => {
          state.saving = true;
          state.error = undefined;
        },
        onSaved: () => {
          saved = true;
        },
        onError: (message) => {
          state.saving = false;
          state.error = message;
        },
      });
    },
  );

  expect(saved).toBe(false);
  expect(state.saving).toBe(false);
  expect(state.error).toBe("Not saved: Storage full");
});

test("freezeAnimations pauses only running non-excluded animations across shadow roots and frames and resumes them cleanly", async () => {
  type FakeAnim = {
    playState: "running" | "paused" | "finished" | "idle";
    effect: { target: FakeNode | null };
    pauseCalls: number;
    playCalls: number;
    pause: () => void;
    play: () => void;
  };
  const makeAnim = (target: FakeNode | null, playState: FakeAnim["playState"]): FakeAnim => {
    const anim: FakeAnim = {
      playState,
      effect: { target },
      pauseCalls: 0,
      playCalls: 0,
      pause: () => {
        anim.pauseCalls += 1;
        anim.playState = "paused";
      },
      play: () => {
        anim.playCalls += 1;
        anim.playState = "running";
      },
    };
    return anim;
  };

  type FakeStyle = { textContent: string; attrs: Map<string, string>; removed: boolean; setAttribute: (k: string, v: string) => void; remove: () => void };
  const makeDocHelpers = (doc: FakeDoc) => {
    const appended: Array<FakeStyle> = [];
    const head = { append: (style: FakeStyle) => appended.push(style) };
    const anims: Array<FakeAnim> = [];
    Object.assign(doc, {
      head,
      documentElement: head,
      createElement: () => {
        const style: FakeStyle = {
          textContent: "",
          attrs: new Map(),
          removed: false,
          setAttribute: (k, v) => style.attrs.set(k, v),
          remove: () => {
            style.removed = true;
          },
        };
        return style;
      },
      getAnimations: () => anims,
    });
    return { appended, anims };
  };

  const topDoc = makeFakeDoc();
  const top = makeDocHelpers(topDoc);
  const excludeHost = makeFakeElement(topDoc, "ui-annotator");
  const excludeShadow = attachFakeShadow(topDoc, excludeHost);
  const excludeChild = makeFakeElement(topDoc, "div", { shadowRoot: excludeShadow });
  const excludeAnim = makeAnim(excludeChild, "running");

  const pageEl = makeFakeElement(topDoc, "div");
  const runningTopAnim = makeAnim(pageEl, "running");
  const prePausedTopAnim = makeAnim(pageEl, "paused");
  top.anims.push(excludeAnim, runningTopAnim, prePausedTopAnim);

  const shadowHost = makeFakeElement(topDoc, "my-toast");
  const closedShadow = attachFakeShadow(topDoc, shadowHost);
  const shadowChild = makeFakeElement(topDoc, "div", { shadowRoot: closedShadow });
  const shadowStyles: Array<FakeStyle> = [];
  const shadowRunningAnim = makeAnim(shadowChild, "running");
  Object.assign(closedShadow, {
    append: (style: FakeStyle) => shadowStyles.push(style),
    getAnimations: () => [shadowRunningAnim],
  });

  const frameDoc = makeFakeDoc();
  const frame = makeDocHelpers(frameDoc);
  const frameEl = makeFakeElement(frameDoc, "span");
  const frameRunningAnim = makeAnim(frameEl, "running");
  frame.anims.push(frameRunningAnim);
  Object.assign(makeFakeElement(topDoc, "iframe"), { contentDocument: frameDoc });

  await withGlobals(
    {
      document: topDoc,
      NodeFilter: { SHOW_ELEMENT: 1 },
      chrome: { dom: { openOrClosedShadowRoot: (node: FakeNode) => node.shadow ?? null } },
    },
    async () => {
      const freeze = freezeAnimations(excludeHost as unknown as Element);

      expect(runningTopAnim.pauseCalls).toBe(1);
      expect(shadowRunningAnim.pauseCalls).toBe(1);
      expect(frameRunningAnim.pauseCalls).toBe(1);
      expect(prePausedTopAnim.pauseCalls).toBe(0);
      expect(excludeAnim.pauseCalls).toBe(0);

      for (const injected of [top.appended[0], shadowStyles[0], frame.appended[0]]) {
        expect(injected).toBeDefined();
        expect(injected!.textContent).toContain("animation-play-state: paused !important");
        expect(injected!.textContent).not.toContain("transition-duration");
        expect(injected!.textContent).toContain(":not(ui-annotator)");
        expect(injected!.removed).toBe(false);
      }

      // Page finishes/cancels one animation while frozen; resume must not restart it.
      frameRunningAnim.playState = "idle";

      freeze.resume();
      freeze.resume(); // idempotent

      expect(top.appended[0]!.removed).toBe(true);
      expect(shadowStyles[0]!.removed).toBe(true);
      expect(frame.appended[0]!.removed).toBe(true);
      expect(runningTopAnim.playCalls).toBe(1);
      expect(shadowRunningAnim.playCalls).toBe(1);
      expect(frameRunningAnim.playCalls).toBe(0);
      expect(prePausedTopAnim.playCalls).toBe(0);
      expect(excludeAnim.playCalls).toBe(0);
    },
  );
});

test("freezeAnimations discovers dynamically added shadow roots and reloaded same-origin frames and cleans up on resume", async () => {
  type FakeAnim = {
    playState: "running" | "paused" | "finished" | "idle";
    effect: { target: FakeNode | null };
    pauseCalls: number;
    playCalls: number;
    pause: () => void;
    play: () => void;
  };
  const makeAnim = (target: FakeNode | null, playState: FakeAnim["playState"]): FakeAnim => {
    const anim: FakeAnim = {
      playState,
      effect: { target },
      pauseCalls: 0,
      playCalls: 0,
      pause: () => {
        anim.pauseCalls += 1;
        anim.playState = "paused";
      },
      play: () => {
        anim.playCalls += 1;
        anim.playState = "running";
      },
    };
    return anim;
  };

  type FakeStyle = { textContent: string; attrs: Map<string, string>; removed: boolean; setAttribute: (k: string, v: string) => void; remove: () => void };
  const makeStyle = (): FakeStyle => ({
    textContent: "",
    attrs: new Map(),
    removed: false,
    setAttribute(k, v) {
      this.attrs.set(k, v);
    },
    remove() {
      this.removed = true;
    },
  });

  const makeDocHelpers = (doc: FakeDoc) => {
    const appended: Array<FakeStyle> = [];
    const head = { append: (style: FakeStyle) => appended.push(style) };
    const anims: Array<FakeAnim> = [];
    Object.assign(doc, {
      head,
      documentElement: head,
      createElement: () => makeStyle(),
      getAnimations: () => anims,
    });
    return { appended, anims };
  };

  type FakeObserverInstance = {
    target: unknown;
    disconnected: boolean;
    callback: (records: Array<{ addedNodes: Array<unknown> }>) => void;
    observe: (target: unknown) => void;
    disconnect: () => void;
  };
  const observers: Array<FakeObserverInstance> = [];
  class FakeMutationObserver {
    target: unknown = null;
    disconnected = false;
    callback: (records: Array<{ addedNodes: Array<unknown> }>) => void;
    constructor(callback: (records: Array<{ addedNodes: Array<unknown> }>) => void) {
      this.callback = callback;
      observers.push(this);
    }
    observe(target: unknown) {
      this.target = target;
    }
    disconnect() {
      this.disconnected = true;
    }
  }

  const topDoc = makeFakeDoc();
  const top = makeDocHelpers(topDoc);
  const excludeHost = makeFakeElement(topDoc, "ui-annotator");
  attachFakeShadow(topDoc, excludeHost);
  const existingHost = makeFakeElement(topDoc, "existing-host");

  const scheduledIntervals = new Map<number, () => void>();
  const clearedIntervals: Array<number> = [];
  let nextIntervalId = 1;
  const fakeSetInterval = (cb: () => void) => {
    const id = nextIntervalId++;
    scheduledIntervals.set(id, cb);
    return id;
  };
  const fakeClearInterval = (id: number) => {
    clearedIntervals.push(id);
    scheduledIntervals.delete(id);
  };

  const loadListeners = new Map<string, Array<(event: Event) => void>>();
  const initialFrameDoc = makeFakeDoc();
  const initialFrame = makeDocHelpers(initialFrameDoc);
  const iframe = Object.assign(makeFakeElement(topDoc, "iframe"), {
    contentDocument: initialFrameDoc,
    addEventListener: (type: string, listener: (event: Event) => void) => {
      const list = loadListeners.get(type) ?? [];
      list.push(listener);
      loadListeners.set(type, list);
    },
    removeEventListener: (type: string, listener: (event: Event) => void) => {
      const list = loadListeners.get(type) ?? [];
      const idx = list.indexOf(listener);
      if (idx !== -1) list.splice(idx, 1);
      loadListeners.set(type, list);
    },
  });

  await withGlobals(
    {
      document: topDoc,
      MutationObserver: FakeMutationObserver,
      NodeFilter: { SHOW_ELEMENT: 1 },
      setInterval: fakeSetInterval,
      clearInterval: fakeClearInterval,
      chrome: { dom: { openOrClosedShadowRoot: (node: FakeNode) => node.shadow ?? null } },
    },
    async () => {
      const freeze = freezeAnimations(excludeHost as unknown as Element);
      expect(top.appended).toHaveLength(1);
      expect(initialFrame.appended).toHaveLength(1);
      expect(loadListeners.get("load")?.length).toBe(1);

      // Dynamically append a closed shadow-root toast after activation.
      const lateToast = makeFakeElement(topDoc, "late-toast");
      const lateShadow = attachFakeShadow(topDoc, lateToast);
      const lateInner = makeFakeElement(topDoc, "div", { shadowRoot: lateShadow });
      const lateAnim = makeAnim(lateInner, "running");
      const lateStyles: Array<FakeStyle> = [];
      let stylePresentWhenPaused = false;
      const origPause = lateAnim.pause;
      lateAnim.pause = () => {
        stylePresentWhenPaused = lateStyles.length > 0;
        origPause();
      };
      Object.assign(lateShadow, {
        append: (style: FakeStyle) => lateStyles.push(style),
        getAnimations: () => [lateAnim],
      });

      const docObserver = observers.find((obs) => obs.target === topDoc)!;
      docObserver.callback([{ addedNodes: [lateToast] }]);

      expect(lateAnim.pauseCalls).toBe(1);
      expect(stylePresentWhenPaused).toBe(false);
      expect(lateStyles).toHaveLength(1);
      expect(lateStyles[0]!.removed).toBe(false);
      expect(observers.some((obs) => obs.target === lateShadow)).toBe(true);

      // Simulate same-origin iframe navigation to a replacement document via frame load event.
      const nextFrameDoc = makeFakeDoc();
      const nextFrame = makeDocHelpers(nextFrameDoc);
      const nextFrameEl = makeFakeElement(nextFrameDoc, "span");
      const nextFrameAnim = makeAnim(nextFrameEl, "running");
      nextFrame.anims.push(nextFrameAnim);
      iframe.contentDocument = nextFrameDoc;
      for (const listener of loadListeners.get("load") ?? []) {
        listener({ currentTarget: iframe } as unknown as Event);
      }

      expect(nextFrameAnim.pauseCalls).toBe(1);
      expect(nextFrame.appended).toHaveLength(1);
      expect(nextFrame.appended[0]!.removed).toBe(false);

      // Simulate another navigation handled via refresh() hook (e.g. from content.tsx onFrameLoad).
      const thirdFrameDoc = makeFakeDoc();
      const thirdFrame = makeDocHelpers(thirdFrameDoc);
      const thirdFrameEl = makeFakeElement(thirdFrameDoc, "p");
      const thirdFrameAnim = makeAnim(thirdFrameEl, "running");
      thirdFrame.anims.push(thirdFrameAnim);
      iframe.contentDocument = thirdFrameDoc;
      freeze.refresh();

      expect(thirdFrameAnim.pauseCalls).toBe(1);
      expect(thirdFrame.appended).toHaveLength(1);

      // Attach a shadow root with a running animation to an already connected host
      // with NO addedNodes mutation and NO manual refresh() call; periodic scan discovers it.
      const attachedShadow = attachFakeShadow(topDoc, existingHost);
      const attachedInner = makeFakeElement(topDoc, "div", { shadowRoot: attachedShadow });
      const attachedAnim = makeAnim(attachedInner, "running");
      const attachedStyles: Array<FakeStyle> = [];
      Object.assign(attachedShadow, {
        append: (style: FakeStyle) => attachedStyles.push(style),
        getAnimations: () => [attachedAnim],
      });
      expect(scheduledIntervals.size).toBe(1);
      const [intervalId, runPeriodicScan] = Array.from(scheduledIntervals.entries())[0]!;
      expect(attachedAnim.pauseCalls).toBe(0);
      runPeriodicScan();

      expect(attachedAnim.pauseCalls).toBe(1);
      expect(attachedStyles).toHaveLength(1);
      expect(attachedStyles[0]!.removed).toBe(false);
      expect(observers.some((obs) => obs.target === attachedShadow)).toBe(true);

      // Additions targeting excludeHost are ignored.
      const excludeShadow = excludeHost.shadow!;
      docObserver.callback([{ addedNodes: [excludeHost] }]);
      expect(observers.some((obs) => obs.target === excludeShadow)).toBe(false);

      freeze.resume();
      freeze.resume();

      expect(clearedIntervals).toEqual([intervalId]);
      expect(scheduledIntervals.size).toBe(0);

      // Running the stale callback after resume() must not discover or pause new shadow roots.
      const postResumeHost = makeFakeElement(topDoc, "post-resume-host");
      const postResumeShadow = attachFakeShadow(topDoc, postResumeHost);
      const postResumeInner = makeFakeElement(topDoc, "div", { shadowRoot: postResumeShadow });
      const postResumeAnim = makeAnim(postResumeInner, "running");
      const postResumeStyles: Array<FakeStyle> = [];
      Object.assign(postResumeShadow, {
        append: (style: FakeStyle) => postResumeStyles.push(style),
        getAnimations: () => [postResumeAnim],
      });
      runPeriodicScan();
      expect(postResumeAnim.pauseCalls).toBe(0);
      expect(postResumeStyles).toHaveLength(0);

      expect(observers.every((obs) => obs.disconnected)).toBe(true);
      expect(loadListeners.get("load")?.length).toBe(0);
      expect(lateStyles[0]!.removed).toBe(true);
      expect(attachedStyles[0]!.removed).toBe(true);
      expect(nextFrame.appended[0]!.removed).toBe(true);
      expect(thirdFrame.appended[0]!.removed).toBe(true);
      expect(lateAnim.playCalls).toBe(1);
      expect(attachedAnim.playCalls).toBe(1);
      expect(nextFrameAnim.playCalls).toBe(1);
      expect(thirdFrameAnim.playCalls).toBe(1);
    },
  );
});

type FakeNode = {
  localName: string;
  namespaceURI: string;
  nodeType: number;
  popover?: string | null;
  parentElement: FakeNode | null;
  ownerDocument: FakeDoc | null;
  matchesSet: Set<string>;
  shadow?: FakeShadow;
  popoverTargetElement?: FakeNode | null;
  assignedSlot?: FakeNode | null;
  assignedElements?: () => Array<FakeNode>;
  getBoundingClientRect?: () => { left: number; top: number; width: number; height: number };
  matches: (selector: string) => boolean;
  getRootNode: () => FakeDoc | FakeShadow;
};

type FakeShadow = {
  nodeType: number;
  host: FakeNode;
  ownerDocument: FakeDoc;
  nodes: Array<FakeNode>;
  querySelector: (selector: string) => FakeNode | null;
  querySelectorAll: (selector: string) => Array<FakeNode>;
  elementsFromPoint?: (x: number, y: number) => Array<FakeNode>;
};

type FakeDoc = {
  nodeType: number;
  ownerDocument: null;
  nodes: Array<FakeNode>;
  querySelector: (selector: string) => FakeNode | null;
  querySelectorAll: (selector: string) => Array<FakeNode>;
  createTreeWalker: (root: FakeDoc | FakeShadow) => { nextNode: () => FakeNode | null };
  elementsFromPoint?: (x: number, y: number) => Array<FakeNode>;
};

const makeFakeDoc = () => {
  const doc: FakeDoc = {
    nodeType: 9,
    ownerDocument: null,
    nodes: [],
    querySelector: (selector) => doc.nodes.find((node) => node.matches(selector)) ?? null,
    querySelectorAll: (selector) => doc.nodes.filter((node) => node.matches(selector)),
    createTreeWalker: (root) => {
      const nodes = "nodes" in root ? root.nodes : [];
      let index = 0;
      return { nextNode: () => nodes[index++] ?? null };
    },
  };
  return doc;
};

const makeFakeElement = (
  doc: FakeDoc,
  localName: string,
  options: {
    parent?: FakeNode;
    shadowRoot?: FakeShadow;
    popover?: string | null;
    popoverTargetElement?: FakeNode | null;
    matches?: Array<string>;
  } = {},
): FakeNode => {
  const matchesSet = new Set(options.matches ?? []);
  const node: FakeNode = {
    localName,
    namespaceURI: "http://www.w3.org/1999/xhtml",
    nodeType: 1,
    popover: options.popover ?? null,
    popoverTargetElement: options.popoverTargetElement ?? null,
    parentElement: options.parent ?? null,
    ownerDocument: doc,
    matchesSet,
    matches: (selector) => matchesSet.has(selector),
    getRootNode: () => options.shadowRoot ?? doc,
  };
  if (options.shadowRoot) options.shadowRoot.nodes.push(node);
  else doc.nodes.push(node);
  return node;
};

const attachFakeShadow = (doc: FakeDoc, host: FakeNode): FakeShadow => {
  const shadow: FakeShadow = {
    nodeType: 11,
    host,
    ownerDocument: doc,
    nodes: [],
    querySelector: (selector) => shadow.nodes.find((node) => node.matches(selector)) ?? null,
    querySelectorAll: (selector) => shadow.nodes.filter((node) => node.matches(selector)),
  };
  host.shadow = shadow;
  return shadow;
};

test("findOpenModalDialog locates top-document and shadow modal dialogs while skipping host and iframes", async () => {
  const topDoc = makeFakeDoc();
  const skip = makeFakeElement(topDoc, "ui-annotator");
  const skipShadow = attachFakeShadow(topDoc, skip);
  makeFakeElement(topDoc, "dialog", { shadowRoot: skipShadow, matches: ["dialog:modal", ":modal"] });

  const iframeDoc = makeFakeDoc();
  const iframeDialog = makeFakeElement(iframeDoc, "dialog", { matches: ["dialog:modal", ":modal"] });
  const iframeButton = makeFakeElement(iframeDoc, "button", { parent: iframeDialog });

  const shadowHost = makeFakeElement(topDoc, "my-modal");
  const closedShadow = attachFakeShadow(topDoc, shadowHost);
  const shadowDialog = Object.assign(
    makeFakeElement(topDoc, "dialog", { shadowRoot: closedShadow, matches: ["dialog:modal", ":modal"] }),
    { getBoundingClientRect: () => ({ left: 100, top: 80, right: 500, bottom: 320, width: 400, height: 240 }) },
  );
  const shadowButton = makeFakeElement(topDoc, "button", { parent: shadowDialog, shadowRoot: closedShadow });

  await withGlobals(
    {
      document: topDoc,
      window: { innerWidth: 1280, innerHeight: 720 },
      NodeFilter: { SHOW_ELEMENT: 1 },
      chrome: {
        dom: {
          openOrClosedShadowRoot: (element: FakeNode) => element.shadow ?? null,
        },
      },
    },
    async () => {
      expect(findOpenModalDialog(skip as unknown as Element, iframeButton as unknown as Element)).toBe(
        shadowDialog as unknown as Element,
      );
      expect(findOpenModalDialog(skip as unknown as Element, shadowButton as unknown as Element)).toBe(
        shadowDialog as unknown as Element,
      );
      const lightDialog = Object.assign(
        makeFakeElement(topDoc, "dialog", { matches: ["dialog:modal", ":modal"] }),
        { getBoundingClientRect: () => ({ left: 200, top: 120, right: 600, bottom: 360, width: 400, height: 240 }) },
      );

      closedShadow.elementsFromPoint = () => [shadowDialog];

      // Light dialog on top at viewport origin (0, 0).
      topDoc.elementsFromPoint = () => [skip, lightDialog, shadowHost];
      expect(findOpenModalDialog(skip as unknown as Element)).toBe(lightDialog as unknown as Element);

      // Shadow dialog on top at viewport origin (0, 0) via its host's shadow root.
      topDoc.elementsFromPoint = () => [skip, shadowHost, lightDialog];
      expect(findOpenModalDialog(skip as unknown as Element)).toBe(shadowDialog as unknown as Element);

      // When `dialog::backdrop { pointer-events: none }`, (0, 0) misses and probing modal centers finds the active modal.
      topDoc.elementsFromPoint = (x, y) => {
        if (x === 0 && y === 0) return [];
        if (x === 400 && y === 240) return [lightDialog];
        return [];
      };
      expect(findOpenModalDialog(skip as unknown as Element)).toBe(lightDialog as unknown as Element);
    },
  );
});

test("findOpenAutoPopover returns the deepest open popover=auto for nested and source-linked submenus", async () => {
  const topDoc = makeFakeDoc();
  const skip = makeFakeElement(topDoc, "ui-annotator", { popover: "auto", matches: [":popover-open"] });
  const outer = makeFakeElement(topDoc, "div", { popover: "auto", matches: [":popover-open"] });
  const outerButton = makeFakeElement(topDoc, "button", { parent: outer });
  const inner = makeFakeElement(topDoc, "div", { parent: outer, popover: "auto", matches: [":popover-open"] });
  const manual = makeFakeElement(topDoc, "div", { parent: inner, popover: "manual", matches: [":popover-open"] });
  const manualButton = makeFakeElement(topDoc, "button", { parent: manual });

  await withGlobals(
    {
      document: topDoc,
      NodeFilter: { SHOW_ELEMENT: 1 },
      chrome: {
        dom: {
          openOrClosedShadowRoot: (element: FakeNode) => element.shadow ?? null,
        },
      },
    },
    async () => {
      // Picking in the parent menu must still return the open nested submenu (F3).
      expect(findOpenAutoPopover(skip as unknown as Element, outerButton as unknown as Element)).toBe(
        inner as unknown as HTMLElement,
      );
      expect(findOpenAutoPopover(skip as unknown as Element, manualButton as unknown as Element)).toBe(
        inner as unknown as HTMLElement,
      );

      // A sibling submenu after the parent in DOM order (e.g. showPopover({ source: outer })) wins.
      const siblingSub = makeFakeElement(topDoc, "div", { popover: "auto", matches: [":popover-open"] });
      expect(findOpenAutoPopover(skip as unknown as Element, outerButton as unknown as Element)).toBe(
        siblingSub as unknown as HTMLElement,
      );

      // A shadow-DOM open auto popover is also discovered while skipping host and manual popovers.
      const shadowHost = makeFakeElement(topDoc, "my-menu");
      const shadow = attachFakeShadow(topDoc, shadowHost);
      const shadowPop = makeFakeElement(topDoc, "div", { shadowRoot: shadow, popover: "auto", matches: [":popover-open"] });
      expect(findOpenAutoPopover(skip as unknown as Element, outerButton as unknown as Element)).toBe(
        shadowPop as unknown as HTMLElement,
      );
    },
  );
});

test("findOpenAutoPopover follows popoverTargetElement when a submenu precedes its parent in DOM order", async () => {
  const topDoc = makeFakeDoc();
  const skip = makeFakeElement(topDoc, "ui-annotator", { popover: "auto", matches: [":popover-open"] });
  const earlierSub = makeFakeElement(topDoc, "div", { popover: "auto", matches: [":popover-open"] });
  const laterParent = makeFakeElement(topDoc, "div", { popover: "auto", matches: [":popover-open"] });
  const trigger = makeFakeElement(topDoc, "button", { parent: laterParent, popoverTargetElement: earlierSub });

  await withGlobals(
    {
      document: topDoc,
      NodeFilter: { SHOW_ELEMENT: 1 },
      chrome: {
        dom: {
          openOrClosedShadowRoot: (element: FakeNode) => element.shadow ?? null,
        },
      },
    },
    async () => {
      expect(findOpenAutoPopover(skip as unknown as Element, trigger as unknown as Element)).toBe(
        earlierSub as unknown as HTMLElement,
      );
    },
  );
});

test("frameViewportOffset sums border, padding, and bounding rect across nested same-origin frames", async () => {
  const outerFrame = {
    ownerDocument: null as unknown as Document,
    clientLeft: 2,
    clientTop: 3,
    getBoundingClientRect: () => ({ left: 10, top: 20 }),
  };
  const innerFrame = {
    ownerDocument: null as unknown as Document,
    clientLeft: 1,
    clientTop: 4,
    getBoundingClientRect: () => ({ left: 30, top: 40 }),
  };
  const topDoc = { defaultView: { frameElement: null } } as unknown as Document;
  const middleDoc = { defaultView: { frameElement: outerFrame } } as unknown as Document;
  const leafDoc = { defaultView: { frameElement: innerFrame } } as unknown as Document;
  outerFrame.ownerDocument = topDoc;
  innerFrame.ownerDocument = middleDoc;

  await withGlobals(
    {
      getComputedStyle: (el: unknown) =>
        el === outerFrame ? { paddingLeft: "5px", paddingTop: "6px" } : { paddingLeft: "7px", paddingTop: "8px" },
    },
    async () => {
      expect(frameViewportOffset(topDoc)).toEqual({ x: 0, y: 0 });
      expect(frameViewportOffset(leafDoc)).toEqual({ x: 10 + 2 + 5 + 30 + 1 + 7, y: 20 + 3 + 6 + 40 + 4 + 8 });
    },
  );
});

test("findOverlayMountBoundary skips interactive tags and walks out of iframes; isInsideOpenAutoPopover checks ancestors", async () => {
  const topDoc = makeFakeDoc();
  const body = makeFakeElement(topDoc, "body");
  const skip = makeFakeElement(topDoc, "ui-annotator", { parent: body });
  const portal = makeFakeElement(topDoc, "div", { parent: body, popover: "auto", matches: [":popover-open"] });
  const btn = makeFakeElement(topDoc, "button", { parent: portal });
  const span = makeFakeElement(topDoc, "span", { parent: btn });
  const iframe = makeFakeElement(topDoc, "iframe", { parent: portal });
  const frameDoc = {
    nodeType: 9,
    ownerDocument: null,
    defaultView: { frameElement: iframe },
  } as unknown as FakeDoc;
  const frameBtn = { ...makeFakeElement(topDoc, "button"), ownerDocument: frameDoc };
  const topBtn = makeFakeElement(topDoc, "button", { parent: body });

  const shadowHost = makeFakeElement(topDoc, "my-widget", { parent: portal });
  const shadow = attachFakeShadow(topDoc, shadowHost);
  const shadowWrap = makeFakeElement(topDoc, "div", { shadowRoot: shadow });
  const shadowBtn = makeFakeElement(topDoc, "button", { parent: shadowWrap, shadowRoot: shadow });
  const rootShadowHost = makeFakeElement(topDoc, "root-widget", { parent: body });
  const rootShadow = attachFakeShadow(topDoc, rootShadowHost);
  const rootShadowWrap = makeFakeElement(topDoc, "div", { shadowRoot: rootShadow });
  const rootShadowBtn = makeFakeElement(topDoc, "button", { parent: rootShadowWrap, shadowRoot: rootShadow });

  Object.assign(topDoc, { body, documentElement: makeFakeElement(topDoc, "html") });

  await withGlobals(
    {
      document: topDoc,
      NodeFilter: { SHOW_ELEMENT: 1 },
      chrome: {
        dom: {
          openOrClosedShadowRoot: (element: FakeNode) => element.shadow ?? null,
        },
      },
    },
    async () => {
      // Skips interactive controls (button and span inside button) and lands on portal div.
      expect(findOverlayMountBoundary(btn as unknown as Element, skip as unknown as Element)).toBe(
        portal as unknown as HTMLElement,
      );
      expect(findOverlayMountBoundary(span as unknown as Element, skip as unknown as Element)).toBe(
        portal as unknown as HTMLElement,
      );
      expect(findOverlayMountBoundary(frameBtn as unknown as Element, skip as unknown as Element)).toBe(
        portal as unknown as HTMLElement,
      );
      // Skips nodes inside shadow roots and skips shadow hosts, landing on light-DOM portal or null.
      expect(findOverlayMountBoundary(shadowBtn as unknown as Element, skip as unknown as Element)).toBe(
        portal as unknown as HTMLElement,
      );
      expect(findOverlayMountBoundary(rootShadowBtn as unknown as Element, skip as unknown as Element)).toBeNull();
      expect(isDocumentMountable(portal as unknown as Element)).toBe(true);
      expect(isDocumentMountable(shadowHost as unknown as Element)).toBe(false);
      expect(isDocumentMountable(shadowWrap as unknown as Element)).toBe(false);
      expect(findOverlayMountBoundary(topBtn as unknown as Element, skip as unknown as Element)).toBeNull();
      expect(isInsideOpenAutoPopover(btn as unknown as Element, skip as unknown as Element)).toBe(true);
      expect(isInsideOpenAutoPopover(topBtn as unknown as Element, skip as unknown as Element)).toBe(false);
    },
  );
});

test("inaccessibleFrameShields pairs each inaccessible frame with its enclosing top-document dialog:modal", async () => {
  const topDoc = makeFakeDoc();
  const skip = makeFakeElement(topDoc, "ui-annotator");
  const soloFrame = Object.assign(makeFakeElement(topDoc, "iframe"), {
    contentDocument: null,
    getBoundingClientRect: () => ({ left: 1, top: 2, width: 30, height: 40 }),
  });
  const dlgA = makeFakeElement(topDoc, "dialog", { matches: ["dialog:modal", ":modal"] });
  const frameA = Object.assign(makeFakeElement(topDoc, "iframe", { parent: dlgA }), {
    contentDocument: null,
    getBoundingClientRect: () => ({ left: 10, top: 20, width: 50, height: 60 }),
  });
  const dlgB = makeFakeElement(topDoc, "dialog", { matches: ["dialog:modal", ":modal"] });
  const hostInB = makeFakeElement(topDoc, "my-panel", { parent: dlgB });
  const shadowInB = attachFakeShadow(topDoc, hostInB);
  const frameB = Object.assign(makeFakeElement(topDoc, "iframe", { shadowRoot: shadowInB }), {
    contentDocument: null,
    getBoundingClientRect: () => ({ left: 100, top: 120, width: 70, height: 80 }),
  });

  await withGlobals(
    {
      document: topDoc,
      NodeFilter: { SHOW_ELEMENT: 1 },
      chrome: {
        dom: {
          openOrClosedShadowRoot: (element: FakeNode) => element.shadow ?? null,
        },
      },
    },
    async () => {
      const shields = inaccessibleFrameShields(topDoc as unknown as Document, skip as unknown as Element);
      expect(shields).toEqual([
        { rect: { x: 1, y: 2, width: 30, height: 40 }, modalDialog: null },
        { rect: { x: 10, y: 20, width: 50, height: 60 }, modalDialog: dlgA as unknown as Element },
        { rect: { x: 100, y: 120, width: 70, height: 80 }, modalDialog: dlgB as unknown as Element },
      ]);
      // Ensure references are kept used cleanly.
      expect(soloFrame.localName).toBe("iframe");
      expect(frameA.localName).toBe("iframe");
      expect(frameB.localName).toBe("iframe");
    },
  );
});

test("inaccessibleFrameShields follows open, closed, wrapped, forwarded, and framed slots into shadow dialog:modal", async () => {
  const topDoc = makeFakeDoc();
  const skip = makeFakeElement(topDoc, "ui-annotator");

  // 1. Open shadow root dialog projecting a light-DOM iframe (assignedSlot populated).
  const openHost = makeFakeElement(topDoc, "my-open-modal");
  const openShadow = attachFakeShadow(topDoc, openHost);
  const openDlg = makeFakeElement(topDoc, "dialog", { shadowRoot: openShadow, matches: ["dialog:modal", ":modal"] });
  const openSlot = makeFakeElement(topDoc, "slot", { parent: openDlg, shadowRoot: openShadow, matches: ["slot"] });
  const openFrame = Object.assign(makeFakeElement(topDoc, "iframe", { parent: openHost }), {
    assignedSlot: openSlot,
    contentDocument: null,
    getBoundingClientRect: () => ({ left: 10, top: 12, width: 40, height: 30 }),
  });

  // 2. Closed shadow root dialog projecting both a direct iframe and a wrapped subtree (assignedSlot is null).
  const closedHost = makeFakeElement(topDoc, "my-closed-modal");
  const closedShadow = attachFakeShadow(topDoc, closedHost);
  const closedDlg = makeFakeElement(topDoc, "dialog", { shadowRoot: closedShadow, matches: ["dialog:modal", ":modal"] });
  const closedAssigned: Array<FakeNode> = [];
  Object.assign(
    makeFakeElement(topDoc, "slot", { parent: closedDlg, shadowRoot: closedShadow, matches: ["slot"] }),
    { assignedElements: () => closedAssigned },
  );
  const closedDirectFrame = Object.assign(makeFakeElement(topDoc, "iframe", { parent: closedHost }), {
    assignedSlot: null,
    contentDocument: null,
    getBoundingClientRect: () => ({ left: 20, top: 22, width: 50, height: 35 }),
  });
  const closedWrapper = makeFakeElement(topDoc, "div", { parent: closedHost });
  const closedWrappedFrame = Object.assign(makeFakeElement(topDoc, "iframe", { parent: closedWrapper }), {
    assignedSlot: null,
    contentDocument: null,
    getBoundingClientRect: () => ({ left: 30, top: 32, width: 60, height: 45 }),
  });

  // 3. Same-origin iframe slotted into closed shadow dialog, containing an inaccessible child iframe.
  const innerDoc = makeFakeDoc();
  const sameOriginHostFrame = Object.assign(makeFakeElement(topDoc, "iframe", { parent: closedHost }), {
    assignedSlot: null,
    contentDocument: innerDoc,
    clientLeft: 0,
    clientTop: 0,
    getBoundingClientRect: () => ({ left: 5, top: 6, width: 200, height: 100 }),
  });
  Object.assign(innerDoc, { defaultView: { frameElement: sameOriginHostFrame } });
  const innerHtml = makeFakeElement(innerDoc, "html");
  const nestedInaccessibleFrame = Object.assign(makeFakeElement(innerDoc, "iframe", { parent: innerHtml }), {
    assignedSlot: null,
    contentDocument: null,
    getBoundingClientRect: () => ({ left: 10, top: 15, width: 70, height: 40 }),
  });

  // 4. Forwarded slot: closed outer dialog slot receives a slot from a closed inner shadow root.
  const outerFwdHost = makeFakeElement(topDoc, "my-outer-modal");
  const outerFwdShadow = attachFakeShadow(topDoc, outerFwdHost);
  const outerFwdDlg = makeFakeElement(topDoc, "dialog", { shadowRoot: outerFwdShadow, matches: ["dialog:modal", ":modal"] });
  const outerAssigned: Array<FakeNode> = [];
  const outerFwdSlot = Object.assign(
    makeFakeElement(topDoc, "slot", { parent: outerFwdDlg, shadowRoot: outerFwdShadow, matches: ["slot"] }),
    { assignedElements: () => outerAssigned },
  );
  const innerFwdHost = makeFakeElement(topDoc, "my-inner-shell");
  const innerFwdShadow = attachFakeShadow(topDoc, innerFwdHost);
  const innerFwdOuterRef = makeFakeElement(topDoc, "my-outer-ref", { shadowRoot: innerFwdShadow });
  innerFwdOuterRef.shadow = outerFwdShadow;
  const innerFwdAssigned: Array<FakeNode> = [];
  const innerFwdSlot = Object.assign(
    makeFakeElement(topDoc, "slot", { parent: innerFwdOuterRef, shadowRoot: innerFwdShadow, matches: ["slot"] }),
    { assignedElements: () => innerFwdAssigned },
  );
  outerAssigned.push(innerFwdSlot);
  const forwardedFrame = Object.assign(makeFakeElement(topDoc, "iframe", { parent: innerFwdHost }), {
    assignedSlot: null,
    contentDocument: null,
    getBoundingClientRect: () => ({ left: 40, top: 44, width: 80, height: 50 }),
  });
  innerFwdAssigned.push(forwardedFrame);

  closedAssigned.push(closedDirectFrame, closedWrapper, sameOriginHostFrame);

  await withGlobals(
    {
      document: topDoc,
      NodeFilter: { SHOW_ELEMENT: 1 },
      getComputedStyle: () => ({ paddingLeft: "0px", paddingTop: "0px" }),
      chrome: {
        dom: {
          openOrClosedShadowRoot: (element: FakeNode) => element.shadow ?? null,
        },
      },
    },
    async () => {
      const shields = inaccessibleFrameShields(topDoc as unknown as Document, skip as unknown as Element);
      expect(shields).toEqual([
        { rect: { x: 10, y: 12, width: 40, height: 30 }, modalDialog: openDlg as unknown as Element },
        { rect: { x: 20, y: 22, width: 50, height: 35 }, modalDialog: closedDlg as unknown as Element },
        { rect: { x: 30, y: 32, width: 60, height: 45 }, modalDialog: closedDlg as unknown as Element },
        { rect: { x: 15, y: 21, width: 70, height: 40 }, modalDialog: closedDlg as unknown as Element },
        { rect: { x: 40, y: 44, width: 80, height: 50 }, modalDialog: outerFwdDlg as unknown as Element },
      ]);
      expect(openFrame.localName).toBe("iframe");
      expect(closedWrappedFrame.localName).toBe("iframe");
      expect(nestedInaccessibleFrame.localName).toBe("iframe");
      expect(outerFwdSlot.localName).toBe("slot");
    },
  );
});

type TreeNode = {
  nodeType: number;
  localName: string;
  namespaceURI: string;
  parentElement: TreeNode | null;
  parentNode: TreeNode | TreeRoot | null;
  children: Array<TreeNode>;
  ownerDocument: TreeRoot;
  isConnected: boolean;
  shadow?: TreeRoot;
  contentDocument?: TreeRoot | null;
  getRootNode: () => TreeRoot;
  getBoundingClientRect: () => { left: number; top: number; width: number; height: number };
  scrollIntoView: (options?: ScrollIntoViewOptions) => void;
};

type TreeRoot = {
  nodeType: number;
  host?: TreeNode;
  children: Array<TreeNode>;
  documentElement?: TreeNode;
  defaultView?: { frameElement: TreeNode | null; getComputedStyle?: (el: unknown) => { display: string; visibility: string } } | null;
  ownerDocument?: TreeRoot | null;
  evaluate?: (xpath: string, context: unknown, resolver: null, type: number, result: null) => { singleNodeValue: unknown };
};

const XHTML_NS = "http://www.w3.org/1999/xhtml";
const SVG_NS = "http://www.w3.org/2000/svg";

const makeTreeDoc = (frameElement: TreeNode | null = null): TreeRoot => ({
  nodeType: 9,
  children: [],
  defaultView: { frameElement },
  ownerDocument: null,
});

const makeTreeNode = (
  doc: TreeRoot,
  localName: string,
  parent: TreeNode | TreeRoot,
  options: {
    namespaceURI?: string;
    isConnected?: boolean;
    rect?: { left: number; top: number; width: number; height: number };
    contentDocument?: TreeRoot | null;
    scrolled?: Array<{ node: string; options: ScrollIntoViewOptions | undefined }>;
  } = {},
): TreeNode => {
  const isRoot = parent.nodeType === 9 || parent.nodeType === 11;
  const node: TreeNode = {
    nodeType: 1,
    localName,
    namespaceURI: options.namespaceURI ?? XHTML_NS,
    parentElement: isRoot ? null : (parent as TreeNode),
    parentNode: parent,
    children: [],
    ownerDocument: doc,
    isConnected: options.isConnected ?? true,
    contentDocument: options.contentDocument,
    getRootNode: () => {
      let cursor: TreeNode | TreeRoot = parent;
      while (cursor.nodeType === 1) cursor = (cursor as TreeNode).parentNode!;
      return cursor;
    },
    getBoundingClientRect: () => options.rect ?? { left: 0, top: 0, width: 100, height: 40 },
    scrollIntoView: (scrollOptions) => {
      options.scrolled?.push({ node: localName, options: scrollOptions });
    },
  };
  parent.children.push(node);
  if (parent.nodeType === 9) {
    const root = parent as TreeRoot;
    if (!root.documentElement) root.documentElement = node;
  }
  return node;
};

const attachTreeShadow = (doc: TreeRoot, host: TreeNode): TreeRoot => {
  const shadow: TreeRoot = {
    nodeType: 11,
    host,
    children: [],
    ownerDocument: doc,
  };
  host.shadow = shadow;
  return shadow;
};

test("resolveLocator resolves document, SVG local-name, same-origin frame, and open/closed shadow-root hops", async () => {
  const topDoc = makeTreeDoc();
  const html = makeTreeNode(topDoc, "html", topDoc);
  const body = makeTreeNode(topDoc, "body", html);
  const main = makeTreeNode(topDoc, "main", body);
  makeTreeNode(topDoc, "button", main);
  const secondButton = makeTreeNode(topDoc, "button", main);
  const svg = makeTreeNode(topDoc, "svg", main, { namespaceURI: SVG_NS });
  makeTreeNode(topDoc, "path", svg, { namespaceURI: SVG_NS });
  const secondPath = makeTreeNode(topDoc, "path", svg, { namespaceURI: SVG_NS });

  // Same-origin iframe containing a shadow host with nested SVG element.
  const frameDoc = makeTreeDoc();
  const iframe = makeTreeNode(topDoc, "iframe", body, { contentDocument: frameDoc });
  frameDoc.defaultView = { frameElement: iframe };
  const frameHtml = makeTreeNode(frameDoc, "html", frameDoc);
  const frameBody = makeTreeNode(frameDoc, "body", frameHtml);
  const host = makeTreeNode(frameDoc, "my-card", frameBody);
  const closedShadow = attachTreeShadow(frameDoc, host);
  const shadowWrap = makeTreeNode(frameDoc, "div", closedShadow);
  const shadowSvg = makeTreeNode(frameDoc, "svg", shadowWrap, { namespaceURI: SVG_NS });
  const shadowCircle = makeTreeNode(frameDoc, "circle", shadowSvg, { namespaceURI: SVG_NS });

  await withGlobals(
    {
      chrome: {
        dom: {
          openOrClosedShadowRoot: (element: TreeNode) => element.shadow ?? null,
        },
      },
    },
    async () => {
      const topButtonHops = locate(secondButton as unknown as Element).hops;
      expect(resolveLocator(topButtonHops, topDoc as unknown as Document)).toBe(secondButton as unknown as Element);

      const svgHops = locate(secondPath as unknown as Element).hops;
      expect(svgHops[0]?.xpath).toContain('*[local-name()="svg"][1]/*[local-name()="path"][2]');
      expect(resolveLocator(svgHops, topDoc as unknown as Document)).toBe(secondPath as unknown as Element);

      const deepHops = locate(shadowCircle as unknown as Element).hops;
      expect(deepHops.map((h) => h.root)).toEqual(["document", "frame", "shadow-root"]);
      expect(resolveLocator(deepHops, topDoc as unknown as Document)).toBe(shadowCircle as unknown as Element);

      // Empty, invalid root, missing element, and cross-origin frame all return null.
      expect(resolveLocator([], topDoc as unknown as Document)).toBeNull();
      expect(resolveLocator([{ root: "frame", xpath: "/html[1]" }], topDoc as unknown as Document)).toBeNull();
      expect(
        resolveLocator([{ root: "document", xpath: "/html[1]/body[1]/main[1]/button[9]" }], topDoc as unknown as Document),
      ).toBeNull();
      const crossOriginFrame = makeTreeNode(topDoc, "iframe", body, { contentDocument: null });
      const crossOriginHops = [
        ...locate(crossOriginFrame as unknown as Element).hops,
        { root: "frame" as const, xpath: "/html[1]/body[1]/p[1]" },
      ];
      expect(resolveLocator(crossOriginHops, topDoc as unknown as Document)).toBeNull();

      // Non-simple document XPath falls back to document.evaluate.
      topDoc.evaluate = (xpath) => ({
        singleNodeValue: xpath === "//button[@id='second']" ? secondButton : null,
      });
      expect(
        resolveLocator([{ root: "document", xpath: "//button[@id='second']" }], topDoc as unknown as Document),
      ).toBe(secondButton as unknown as Element);
    },
  );
});

test("isElementRendered checks connection, display, visibility, size, and enclosing frames", async () => {
  const styles = new Map<unknown, { display: string; visibility: string }>();
  const topDoc = makeTreeDoc();
  const body = makeTreeNode(topDoc, "body", topDoc);

  const visible = makeTreeNode(topDoc, "button", body, { rect: { left: 10, top: 20, width: 80, height: 32 } });
  const offscreen = makeTreeNode(topDoc, "button", body, { rect: { left: -400, top: 3200, width: 80, height: 32 } });
  const disconnected = makeTreeNode(topDoc, "button", body, { isConnected: false });
  const displayNone = makeTreeNode(topDoc, "div", body);
  styles.set(displayNone, { display: "none", visibility: "visible" });
  const visibilityHidden = makeTreeNode(topDoc, "div", body);
  styles.set(visibilityHidden, { display: "block", visibility: "hidden" });
  const zeroWidth = makeTreeNode(topDoc, "div", body, { rect: { left: 0, top: 0, width: 0, height: 24 } });
  const zeroHeight = makeTreeNode(topDoc, "div", body, { rect: { left: 0, top: 0, width: 24, height: 0 } });

  const frameDoc = makeTreeDoc();
  const hiddenFrame = makeTreeNode(topDoc, "iframe", body, {
    contentDocument: frameDoc,
    rect: { left: 0, top: 0, width: 300, height: 200 },
  });
  frameDoc.defaultView = { frameElement: hiddenFrame };
  const frameEl = makeTreeNode(frameDoc, "button", frameDoc, { rect: { left: 5, top: 5, width: 60, height: 24 } });

  await withGlobals(
    {
      getComputedStyle: (el: unknown) => styles.get(el) ?? { display: "block", visibility: "visible" },
    },
    async () => {
      expect(isElementRendered(visible as unknown as Element)).toBe(true);
      expect(isElementRendered(offscreen as unknown as Element)).toBe(true);
      expect(isElementRendered(disconnected as unknown as Element)).toBe(false);
      expect(isElementRendered(displayNone as unknown as Element)).toBe(false);
      expect(isElementRendered(visibilityHidden as unknown as Element)).toBe(false);
      expect(isElementRendered(zeroWidth as unknown as Element)).toBe(false);
      expect(isElementRendered(zeroHeight as unknown as Element)).toBe(false);

      expect(isElementRendered(frameEl as unknown as Element)).toBe(true);
      styles.set(hiddenFrame, { display: "none", visibility: "visible" });
      expect(isElementRendered(frameEl as unknown as Element)).toBe(false);
    },
  );
});

test("scrollElementIntoView scrolls enclosing same-origin frames outermost-first and skips disconnected nodes", () => {
  const scrolled: Array<{ node: string; options: ScrollIntoViewOptions | undefined }> = [];
  const topDoc = makeTreeDoc();
  const outerDoc = makeTreeDoc();
  const outerFrame = makeTreeNode(topDoc, "iframe", topDoc, { contentDocument: outerDoc, scrolled });
  outerDoc.defaultView = { frameElement: outerFrame };

  const innerDoc = makeTreeDoc();
  const innerFrame = makeTreeNode(outerDoc, "frame", outerDoc, { contentDocument: innerDoc, scrolled });
  innerDoc.defaultView = { frameElement: innerFrame };

  const target = makeTreeNode(innerDoc, "button", innerDoc, { scrolled });
  scrollElementIntoView(target as unknown as Element);
  expect(scrolled.map((entry) => entry.node)).toEqual(["iframe", "frame", "button"]);
  expect(
    scrolled.every(
      (entry) =>
        entry.options?.block === "center" &&
        entry.options?.inline === "nearest" &&
        entry.options?.behavior === "instant",
    ),
  ).toBe(true);

  scrolled.length = 0;
  const detached = makeTreeNode(topDoc, "div", topDoc, { isConnected: false, scrolled });
  scrollElementIntoView(detached as unknown as Element);
  expect(scrolled).toEqual([]);
});
