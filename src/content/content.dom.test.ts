import { expect, test } from "bun:test";
import { Schema } from "effect";

import { GrabRequest } from "../grab/grab.models.ts";
import {
  findOpenAutoPopover,
  findOpenModalDialog,
  findOverlayMountBoundary,
  frameViewportOffset,
  inaccessibleFrameShields,
  isDocumentMountable,
  isInsideOpenAutoPopover,
  probeAttribute,
  saveGrab,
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

test("generates probe attributes and saves without crypto.randomUUID", async () => {
  const { element, doc, attributes, removed } = makeElement();
  const events: Array<string> = [];
  const sent: Array<{ type: string; request: unknown }> = [];
  const state = { saving: false, error: undefined as string | undefined };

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
          sendMessage: async (message: { type: string; request: unknown }) => {
            sent.push(message);
            const { probeAttribute: attr } = Schema.decodeUnknownSync(GrabRequest)(message.request);
            expect(attributes.get(attr)).toBe("target");
            return { ok: true };
          },
        },
      },
    },
    async () => {
      expect(probeAttribute()).toBe("data-ui-grab-0a1b2c3d4e5f");
      await saveGrab(element, "  Check spacing  ", {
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
  expect(sent).toHaveLength(1);
  const decoded = Schema.decodeUnknownSync(GrabRequest)(sent[0]!.request);
  expect(decoded.probeAttribute).toMatch(/^data-ui-grab-[a-z0-9]+$/);
  expect(decoded.probeAttribute).toBe("data-ui-grab-0a1b2c3d4e5f");
  expect(removed).toEqual(["data-ui-grab-0a1b2c3d4e5f"]);
  expect(attributes.size).toBe(0);
});

test("catches save-path failures before attribute assignment and resets saving", async () => {
  const { element, doc, removed } = makeElement();
  const state = { saving: false, error: undefined as string | undefined };
  let saved = false;
  let sentCount = 0;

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
          sendMessage: async () => {
            sentCount += 1;
            return { ok: true };
          },
        },
      },
    },
    async () => {
      await saveGrab(element, "Keep my note", {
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
  expect(sentCount).toBe(0);
  expect(state.saving).toBe(false);
  expect(state.error).toBe("Not saved: Entropy unavailable");
  expect(removed).toEqual([]);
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
};

type FakeDoc = {
  nodeType: number;
  ownerDocument: null;
  nodes: Array<FakeNode>;
  querySelector: (selector: string) => FakeNode | null;
  querySelectorAll: (selector: string) => Array<FakeNode>;
  createTreeWalker: (root: FakeDoc | FakeShadow) => { nextNode: () => FakeNode | null };
};

const makeFakeDoc = () => {
  const doc: FakeDoc = {
    nodeType: 9,
    ownerDocument: null,
    nodes: [],
    querySelector: (selector) => doc.nodes.find((node) => node.matches(selector)) ?? null,
    querySelectorAll: (selector) => doc.nodes.filter((node) => node.matches(selector)),
    createTreeWalker: (root) => {
      let index = 0;
      return { nextNode: () => root.nodes[index++] ?? null };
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
  const shadowDialog = makeFakeElement(topDoc, "dialog", { shadowRoot: closedShadow, matches: ["dialog:modal", ":modal"] });
  const shadowButton = makeFakeElement(topDoc, "button", { parent: shadowDialog, shadowRoot: closedShadow });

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
      expect(findOpenModalDialog(skip as unknown as Element, iframeButton as unknown as Element)).toBe(
        shadowDialog as unknown as Element,
      );
      expect(findOpenModalDialog(skip as unknown as Element, shadowButton as unknown as Element)).toBe(
        shadowDialog as unknown as Element,
      );
      const lightDialog = makeFakeElement(topDoc, "dialog", { matches: ["dialog:modal", ":modal"] });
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
