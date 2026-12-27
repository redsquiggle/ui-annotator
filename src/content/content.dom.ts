import { Option, Schema } from "effect";

import {
  type ElementSummary,
  type GrabRequest,
  type LocatorHop,
  ReactComponents,
  type Rect,
} from "../grab/grab.models.ts";

/*
 * Same-origin frames and shadow roots are walked from the top frame's content script, so one
 * overlay covers them all. Nodes may come from other realms: compare names, not `instanceof`.
 */

const XHTML = "http://www.w3.org/1999/xhtml";

const isFrame = (element: Element) => element.localName === "iframe" || element.localName === "frame";

const frameDocument = (element: Element) =>
  isFrame(element) ? (element as HTMLIFrameElement).contentDocument : null;

// Reaches closed shadow roots too.
export const shadowOf = (element: Element) =>
  element.namespaceURI === XHTML ? chrome.dom.openOrClosedShadowRoot(element as HTMLElement) : null;

const isShadowRoot = (node: Node): node is ShadowRoot => "host" in node && node.nodeType === 11;

const frameOf = (document: Document) => document.defaultView?.frameElement ?? null;

/** Open and closed shadow roots containing `element`, across nested shadow hosts and same-origin frames. */
export const enclosingShadowRoots = (element: Element): Array<ShadowRoot> => {
  const roots: Array<ShadowRoot> = [];
  for (let current: Element | null = element; current; ) {
    const root = current.getRootNode();
    if (isShadowRoot(root)) {
      roots.push(root);
      current = root.host;
    } else {
      current = frameOf(current.ownerDocument);
    }
  }
  return roots;
};

/** The element hosting `element`'s shadow root or frame document, if any. */
const hostOf = (element: Element) => {
  const root = element.getRootNode();
  return isShadowRoot(root) ? root.host : frameOf(element.ownerDocument);
};

// A frame's content box in its parent's viewport, where the frame's own viewport starts.
const frameOrigin = (frame: Element) => {
  const rect = frame.getBoundingClientRect();
  const style = getComputedStyle(frame);
  return {
    x: rect.left + frame.clientLeft + Number.parseFloat(style.paddingLeft),
    y: rect.top + frame.clientTop + Number.parseFloat(style.paddingTop),
  };
};

/** Offset from `doc`'s viewport origin to the top viewport origin, across nested same-origin frames. */
export const frameViewportOffset = (doc: Document) => {
  let x = 0;
  let y = 0;
  for (let frame = frameOf(doc); frame; frame = frameOf(frame.ownerDocument)) {
    const offset = frameOrigin(frame);
    x += offset.x;
    y += offset.y;
  }
  return { x, y };
};

/** The deepest element at a top-viewport point, through same-origin frames and shadow roots. */
export const deepestAt = (x: number, y: number) => {
  let root: Document | ShadowRoot = document;
  let origin = { x: 0, y: 0 };
  let found: Element | undefined;
  for (let hop = 0; hop < 32; hop++) {
    const element: Element | null = root.elementFromPoint(x - origin.x, y - origin.y);
    if (!element || element === found) break;
    found = element;
    const shadow = shadowOf(element);
    const inner = frameDocument(element);
    if (shadow) root = shadow;
    else if (inner) {
      const offset = frameOrigin(element);
      origin = { x: origin.x + offset.x, y: origin.y + offset.y };
      root = inner;
    } else break;
  }
  return found;
};

const isOpenModalDialog = (element: Element, skip: Element) =>
  element !== skip && element.localName === "dialog" && element.matches(":modal");

const isOpenAutoPopover = (element: Element, skip: Element): element is HTMLElement =>
  element !== skip &&
  element.namespaceURI === XHTML &&
  (element as HTMLElement).popover === "auto" &&
  element.matches(":popover-open");

const topDocumentAncestor = <T extends Element>(
  preferred: Element | undefined,
  predicate: (element: Element) => element is T,
): T | null => {
  if (!preferred || preferred.ownerDocument !== document) return null;
  for (let node: Element | null = preferred; node; ) {
    if (predicate(node)) return node;
    if (node.parentElement) node = node.parentElement;
    else {
      const root = node.getRootNode();
      node = isShadowRoot(root) ? root.host : null;
    }
  }
  return null;
};

const collectMatchesInTree = <T extends Element>(
  root: Document | ShadowRoot,
  selector: string,
  match: (element: Element) => element is T,
  skip: Element,
  out: Array<T>,
) => {
  for (const element of root.querySelectorAll(selector)) {
    if (match(element) && element !== skip) out.push(element);
  }
  const doc = root.nodeType === 9 ? (root as Document) : root.ownerDocument;
  if (!doc?.createTreeWalker) return;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const element = node as Element;
    if (element === skip) continue;
    const shadow = shadowOf(element);
    if (!shadow) continue;
    collectMatchesInTree(shadow, selector, match, skip, out);
  }
};

const collectPopoverTargets = (
  root: Document | ShadowRoot,
  openSet: Set<HTMLElement>,
  skip: Element,
  hasChild: Set<HTMLElement>,
) => {
  const doc = root.nodeType === 9 ? (root as Document) : root.ownerDocument;
  if (!doc?.createTreeWalker) return;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const element = node as Element;
    if (element === skip) continue;
    const target = (element as { popoverTargetElement?: Element | null }).popoverTargetElement;
    if (target && openSet.has(target as HTMLElement)) {
      const owner = topDocumentAncestor(element, (el): el is HTMLElement => openSet.has(el as HTMLElement));
      if (owner && owner !== target) hasChild.add(owner);
    }
    const shadow = shadowOf(element);
    if (shadow) collectPopoverTargets(shadow, openSet, skip, hasChild);
  }
};

const findAllFrames = (
  root: Document | ShadowRoot,
  skip: Element | undefined,
  includeInaccessible: boolean,
  out: Array<{ element: HTMLIFrameElement | HTMLFrameElement; doc: Document | null }>,
) => {
  const doc = root.nodeType === 9 ? (root as Document) : root.ownerDocument;
  if (!doc?.createTreeWalker) return;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const element = node as Element;
    if (element === skip) continue;
    if (isFrame(element)) {
      let inner: Document | null = null;
      try {
        inner = frameDocument(element);
      } catch {
        inner = null;
      }
      const accessible = inner !== null && inner !== doc;
      if (accessible || includeInaccessible) {
        out.push({ element: element as HTMLIFrameElement | HTMLFrameElement, doc: accessible ? inner : null });
      }
      if (accessible && inner) findAllFrames(inner, skip, includeInaccessible, out);
      continue;
    }
    const shadow = shadowOf(element);
    if (shadow) findAllFrames(shadow, skip, includeInaccessible, out);
  }
};

/** Same-origin accessible frame documents reachable from `root` (including shadow roots). */
export const accessibleFrameDocuments = (root: Document | ShadowRoot = document, skip?: Element): Array<Document> => {
  const entries: Array<{ element: HTMLIFrameElement | HTMLFrameElement; doc: Document | null }> = [];
  findAllFrames(root, skip, false, entries);
  return entries.flatMap((entry) => (entry.doc ? [entry.doc] : []));
};

/** All frame elements reachable from `root`, including inaccessible frames and nested accessible frames. */
export const allFrameElements = (
  root: Document | ShadowRoot = document,
  skip?: Element,
): Array<HTMLIFrameElement | HTMLFrameElement> => {
  const entries: Array<{ element: HTMLIFrameElement | HTMLFrameElement; doc: Document | null }> = [];
  findAllFrames(root, skip, true, entries);
  return entries.map((entry) => entry.element);
};

export type FrameShield = { readonly rect: Rect; readonly modalDialog: Element | null };

const assignedSlotOf = (node: Element): Element | null => {
  if (node.assignedSlot) return node.assignedSlot;
  const parent = node.parentElement;
  const parentShadow = parent ? shadowOf(parent) : null;
  if (!parentShadow) return null;
  for (const slot of parentShadow.querySelectorAll("slot")) {
    if ((slot as HTMLSlotElement).assignedElements().includes(node)) return slot;
  }
  return null;
};

export const enclosingModalDialog = (element: Element, skip?: Element): Element | null => {
  for (let node: Element | null = element; node; ) {
    if (node.ownerDocument === document && node !== skip && node.localName === "dialog" && node.matches(":modal")) {
      return node;
    }
    node = assignedSlotOf(node) ?? node.parentElement ?? hostOf(node);
  }
  return null;
};

/** Viewport rects (in top CSS px) of cross-origin/sandboxed frames paired with their enclosing top-document `dialog:modal`, if any. */
export const inaccessibleFrameShields = (root: Document | ShadowRoot = document, skip?: Element): Array<FrameShield> => {
  const shields: Array<FrameShield> = [];
  const doc = root.nodeType === 9 ? (root as Document) : root.ownerDocument;
  if (!doc?.createTreeWalker) return shields;
  const offset = frameViewportOffset(doc);
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const element = node as Element;
    if (element === skip) continue;
    if (isFrame(element)) {
      let inner: Document | null = null;
      try {
        inner = frameDocument(element);
      } catch {
        inner = null;
      }
      if (inner && inner !== doc) {
        shields.push(...inaccessibleFrameShields(inner, skip));
      } else {
        const box = element.getBoundingClientRect();
        if (box.width > 0 && box.height > 0) {
          shields.push({
            rect: { x: box.left + offset.x, y: box.top + offset.y, width: box.width, height: box.height },
            modalDialog: enclosingModalDialog(element, skip),
          });
        }
      }
      continue;
    }
    const shadow = shadowOf(element);
    if (shadow) shields.push(...inaccessibleFrameShields(shadow, skip));
  }
  return shields;
};

const topModalInRoot = (
  root: Document | ShadowRoot,
  x: number,
  y: number,
  openSet: ReadonlySet<Element>,
  skip: Element,
): Element | null => {
  if (typeof root.elementsFromPoint !== "function") return null;
  for (const item of root.elementsFromPoint(x, y)) {
    if (item === skip) continue;
    if (openSet.has(item)) return item;
    const shadow = shadowOf(item);
    if (shadow) {
      const nested = topModalInRoot(shadow, x, y, openSet, skip);
      if (nested) return nested;
    }
    const enclosing = enclosingModalDialog(item, skip);
    if (enclosing && openSet.has(enclosing)) return enclosing;
  }
  return null;
};

/** Open native modal `<dialog>` in the top document (or its shadow roots), skipping `skip`. */
export const findOpenModalDialog = (skip: Element, preferred?: Element): Element | null => {
  const ancestor = topDocumentAncestor(preferred, (el): el is Element => isOpenModalDialog(el, skip));
  if (ancestor) return ancestor;
  const open: Array<Element> = [];
  collectMatchesInTree(document, "dialog:modal", (el): el is Element => isOpenModalDialog(el, skip), skip, open);
  if (open.length === 0) return null;
  if (open.length === 1) return open[0]!;
  const openSet = new Set(open);
  // Top-layer modal backdrops span the viewport, so probing (0, 0) identifies the topmost modal directly.
  const atOrigin = topModalInRoot(document, 0, 0, openSet, skip);
  if (atOrigin) return atOrigin;
  // When a page sets `dialog::backdrop { pointer-events: none }`, only the active (non-inert) modal hits inside its box.
  for (const modal of open) {
    const rect = modal.getBoundingClientRect();
    const left = Math.max(rect.left, 0);
    const top = Math.max(rect.top, 0);
    const right = Math.min(rect.right, window.innerWidth);
    const bottom = Math.min(rect.bottom, window.innerHeight);
    if (right <= left || bottom <= top) continue;
    const hit = topModalInRoot(document, (left + right) / 2, (top + bottom) / 2, openSet, skip);
    if (hit) return hit;
  }
  return open[open.length - 1] ?? null;
};

/** All open native `popover="auto"` elements in the top document (or its shadow roots), skipping `skip`. */
export const findOpenAutoPopovers = (skip: Element): Array<HTMLElement> => {
  const open: Array<HTMLElement> = [];
  collectMatchesInTree(document, ":popover-open", (el): el is HTMLElement => isOpenAutoPopover(el, skip), skip, open);
  return open;
};

/** Whether `element` is inside (or is) an open native `popover="auto"` in the top document, skipping `skip`. */
export const isInsideOpenAutoPopover = (element: Element, skip: Element): boolean =>
  topDocumentAncestor(element, (el): el is HTMLElement => isOpenAutoPopover(el, skip)) !== null;

const UNSAFE_MOUNT_TAGS = new Set([
  "input",
  "textarea",
  "select",
  "option",
  "optgroup",
  "button",
  "a",
  "label",
  "summary",
  "img",
  "picture",
  "video",
  "audio",
  "canvas",
  "iframe",
  "frame",
  "object",
  "embed",
  "br",
  "hr",
  "wbr",
  "area",
  "map",
  "source",
  "track",
  "param",
  "script",
  "style",
  "template",
  "output",
  "progress",
  "meter",
  "datalist",
]);

const INTERACTIVE_MOUNT_TAGS = new Set(["button", "a", "label", "summary"]);

/**
 * Whether an element is safe to mount `<ui-annotator>` under without shadow-root event
 * retargeting or Chromium's 0x0 unslotted light-DOM popover layout on shadow hosts.
 */
export const isDocumentMountable = (element: Element): boolean =>
  element.getRootNode() === document && shadowOf(element) === null;

/**
 * Nearest safe non-body/non-html container ancestor in the top document for `element`.
 * Mounting a top-layer `popover="manual"` host here keeps pre-existing `window` capture
 * outside-pointerdown listeners from treating clicks inside the note panel as outside.
 */
export const findOverlayMountBoundary = (element: Element, skip: Element): HTMLElement | null => {
  const stepUp = (node: Element): Element | null => {
    if (node.parentElement) return node.parentElement;
    const root = node.getRootNode();
    return isShadowRoot(root) ? root.host : null;
  };
  let current: Element | null = element;
  while (current && current.ownerDocument !== document) {
    current = frameOf(current.ownerDocument);
  }
  // If the picked element is inside an interactive control (e.g. a <span> inside a <button>),
  // mount outside that control so its native semantics stay intact.
  for (let probe: Element | null = current; probe; probe = stepUp(probe)) {
    if (INTERACTIVE_MOUNT_TAGS.has(probe.localName)) current = stepUp(probe);
  }
  while (current) {
    if (
      current !== skip &&
      current !== document.body &&
      current !== document.documentElement &&
      isDocumentMountable(current) &&
      current.namespaceURI === XHTML &&
      !UNSAFE_MOUNT_TAGS.has(current.localName)
    ) {
      return current as HTMLElement;
    }
    current = stepUp(current);
  }
  return null;
};

/** Topmost open native `popover="auto"` in the top document (or its shadow roots), skipping `skip`. */
export const findOpenAutoPopover = (skip: Element, _preferred?: Element): HTMLElement | null => {
  const open = findOpenAutoPopovers(skip);
  if (open.length === 0) return null;
  if (open.length === 1) return open[0] ?? null;

  // Popover API guarantees simultaneously open `auto` popovers form one stack.
  // Never short-circuit on `preferred`'s ancestor, or `showPopover({ source: ancestor })`
  // will dismiss an open submenu. Follow `popoverTargetElement` edges to handle submenus
  // declared earlier in DOM order, then break ties by tree order.
  const openSet = new Set(open);
  const hasChild = new Set<HTMLElement>();
  collectPopoverTargets(document, openSet, skip, hasChild);
  for (let i = open.length - 1; i >= 0; i--) {
    const candidate = open[i]!;
    if (!hasChild.has(candidate)) return candidate;
  }
  return open[open.length - 1] ?? null;
};

const intersect = (a: Rect, b: Rect): Rect => {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(0, Math.min(a.x + a.width, b.x + b.width) - x),
    height: Math.max(0, Math.min(a.y + a.height, b.y + b.height) - y),
  };
};

const viewportOf = (document: Document): Rect => ({
  x: 0,
  y: 0,
  width: document.defaultView?.innerWidth ?? 0,
  height: document.defaultView?.innerHeight ?? 0,
});

/** Selection bounds in top-level CSS pixels, restricted to each enclosing viewport. */
export const geometry = (element: Element) => {
  const box = element.getBoundingClientRect();
  const full: Rect = { x: box.left, y: box.top, width: box.width, height: box.height };
  let visible = intersect(full, viewportOf(element.ownerDocument));
  for (let frame = frameOf(element.ownerDocument); frame; frame = frameOf(frame.ownerDocument)) {
    const { x, y } = frameOrigin(frame);
    visible = intersect({ ...visible, x: visible.x + x, y: visible.y + y }, viewportOf(frame.ownerDocument));
  }
  return visible;
};

/** Top, right, bottom, left widths in CSS pixels. */
export type Edges = readonly [number, number, number, number];
export type BoxModel = { readonly margin: Edges; readonly border: Edges; readonly padding: Edges };

// Negative margins count as zero: a ring cannot be narrower than nothing.
export const boxModel = (element: Element): BoxModel => {
  const style = (element.ownerDocument.defaultView ?? window).getComputedStyle(element);
  const edges = (name: (side: string) => string): Edges => {
    const width = (side: string) => Math.max(0, Number.parseFloat(style.getPropertyValue(name(side))) || 0);
    return [width("top"), width("right"), width("bottom"), width("left")];
  };
  return {
    margin: edges((side) => `margin-${side}`),
    border: edges((side) => `border-${side}-width`),
    padding: edges((side) => `padding-${side}`),
  };
};

const xpathIn = (element: Element) => {
  const steps: Array<string> = [];
  for (let node: Element | null = element; node; node = node.parentElement) {
    const siblings = Array.from(node.parentNode?.children ?? [node]);
    const same = siblings.filter((sibling) => sibling.localName === node?.localName);
    const step =
      node.namespaceURI === XHTML ? node.localName : `*[local-name()="${node.localName}"]`;
    steps.unshift(`${step}[${same.indexOf(node) + 1}]`);
  }
  return `/${steps.join("/")}`;
};

/** XPath hops from the top document to `element`, and the frame/shadow hosts between them. */
export const locate = (element: Element) => {
  const hops: Array<LocatorHop> = [];
  const hosts: Array<Element> = [];
  for (let node: Element | null = element; node; ) {
    const root = node.getRootNode();
    const host = hostOf(node);
    const kind = isShadowRoot(root) ? "shadow-root" : host ? "frame" : "document";
    hops.unshift({ root: kind, xpath: xpathIn(node) });
    if (host) hosts.push(host);
    node = host;
  }
  return { hops, hosts };
};

const safeFrameDocument = (element: Element): Document | null => {
  try {
    const inner = frameDocument(element);
    return inner && inner !== element.ownerDocument ? inner : null;
  } catch {
    return null;
  }
};

type LocatorStep = { readonly name: string; readonly index: number };

const LOCATOR_STEP =
  /^(?:\*\[local-name\(\)=(?:"([^"]+)"|'([^']+)')\]|([a-zA-Z][\w.:-]*))(?:\[([1-9]\d*)\])?$/;

const parseLocatorSteps = (xpath: string): Array<LocatorStep> | null => {
  if (!xpath.startsWith("/") || xpath.startsWith("//")) return null;
  const parts = xpath.slice(1).split("/");
  if (parts.length === 0) return null;
  const steps: Array<LocatorStep> = [];
  for (const part of parts) {
    const match = LOCATOR_STEP.exec(part);
    if (!match) return null;
    const name = match[1] ?? match[2] ?? match[3];
    if (!name) return null;
    steps.push({ name, index: match[4] ? Number.parseInt(match[4], 10) : 1 });
  }
  return steps;
};

const walkLocatorSteps = (
  scope: Document | ShadowRoot,
  steps: ReadonlyArray<LocatorStep>,
): Element | null => {
  let children: ArrayLike<Element> | undefined = (scope as { children?: ArrayLike<Element> }).children;
  if (!children && scope.nodeType === 9) {
    const docEl = (scope as Document).documentElement;
    children = docEl ? [docEl] : [];
  }
  if (!children) return null;
  let current: Element | null = null;
  for (const step of steps) {
    let seen = 0;
    let matched: Element | null = null;
    for (let i = 0; i < children.length; i++) {
      const child: Element | undefined = children[i];
      if (!child || child.localName !== step.name) continue;
      seen += 1;
      if (seen === step.index) {
        matched = child;
        break;
      }
    }
    if (!matched) return null;
    current = matched;
    children = current.children;
  }
  return current;
};

const evaluateDocumentXPath = (doc: Document, xpath: string): Element | null => {
  if (typeof doc.evaluate !== "function") return null;
  try {
    const result = doc.evaluate(xpath, doc, null, 9, null);
    const node = result.singleNodeValue;
    return node && node.nodeType === 1 ? (node as Element) : null;
  } catch {
    return null;
  }
};

const queryHop = (
  scope: Document | ShadowRoot,
  xpath: string,
  isShadow: boolean,
): Element | null => {
  const steps = parseLocatorSteps(xpath);
  if (steps) return walkLocatorSteps(scope, steps);
  if (isShadow) return null;
  return evaluateDocumentXPath(scope as Document, xpath);
};

/** Resolves locator hops and collects every connected ShadowRoot traversed along the path, including when a later hop is missing. */
export const resolveLocatorWithRoots = (
  hops: ReadonlyArray<LocatorHop>,
  root: Document = document,
): { readonly element: Element | null; readonly shadowRoots: Array<ShadowRoot> } => {
  const shadowRoots: Array<ShadowRoot> = [];
  if (hops.length === 0) return { element: null, shadowRoots };
  let current: Element | null = null;
  for (let i = 0; i < hops.length; i++) {
    const hop = hops[i]!;
    let scope: Document | ShadowRoot | null;
    if (i === 0) {
      if (hop.root !== "document") return { element: null, shadowRoots };
      scope = root;
    } else if (!current) {
      return { element: null, shadowRoots };
    } else if (hop.root === "frame") {
      scope = safeFrameDocument(current);
    } else if (hop.root === "shadow-root") {
      scope = shadowOf(current);
      if (scope && scope.host.isConnected) shadowRoots.push(scope);
    } else {
      return { element: null, shadowRoots };
    }
    if (!scope) return { element: null, shadowRoots };
    current = queryHop(scope, hop.xpath, hop.root === "shadow-root");
    if (!current) return { element: null, shadowRoots };
  }
  return { element: current, shadowRoots };
};

/** Resolves locator hops produced by {@link locate} across same-origin frames and open/closed shadow roots. */
export const resolveLocator = (
  hops: ReadonlyArray<LocatorHop>,
  root: Document = document,
): Element | null => resolveLocatorWithRoots(hops, root).element;

/**
 * Whether `element` is connected with a visible, non-zero layout box (including off-screen
 * elements that can be scrolled to), checking enclosing same-origin frames as well.
 */
export const isElementRendered = (element: Element): boolean => {
  for (let current: Element | null = element; current; current = frameOf(current.ownerDocument)) {
    if (!current.isConnected) return false;
    const view = current.ownerDocument.defaultView;
    const style = view?.getComputedStyle ? view.getComputedStyle(current) : getComputedStyle(current);
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.visibility === "collapse"
    ) {
      return false;
    }
    const rect = current.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
  }
  return true;
};

/** Scrolls enclosing same-origin frames (outermost first) and `element` into view. */
export const scrollElementIntoView = (element: Element): void => {
  if (!element.isConnected) return;
  const chain: Array<Element> = [];
  for (let current: Element | null = element; current; current = frameOf(current.ownerDocument)) {
    chain.unshift(current);
  }
  for (const node of chain) {
    node.scrollIntoView?.({ block: "center", inline: "nearest", behavior: "instant" });
  }
};

const formFields: Record<string, true> = { input: true, textarea: true, select: true, option: true };

export const summarize = (element: Element): ElementSummary => {
  const text =
    !formFields[element.localName] && "innerText" in element
      ? String(element.innerText).replace(/\s+/g, " ").trim().slice(0, 120)
      : "";
  return {
    tag: element.localName.slice(0, 100),
    id: element.id ? element.id.slice(0, 200) : undefined,
    classes: Array.from(element.classList)
      .slice(0, 6)
      .map((name) => name.slice(0, 200)),
    role: element.getAttribute("role")?.slice(0, 100) ?? undefined,
    label: element.getAttribute("aria-label")?.slice(0, 200) ?? undefined,
    text: text || undefined,
  };
};

/** Keyboard picking moves through the composed tree, skipping the extension's own host. */
export const step = (element: Element, key: string, skip: Element): Element | null => {
  const inner = frameDocument(element);
  const moves: Record<string, () => Element | null> = {
    ArrowUp: () => element.parentElement ?? hostOf(element),
    ArrowDown: () =>
      shadowOf(element)?.firstElementChild ??
      (inner ? (inner.body ?? inner.documentElement) : element.firstElementChild),
    ArrowLeft: () => element.previousElementSibling,
    ArrowRight: () => element.nextElementSibling,
  };
  const target = moves[key]?.() ?? null;
  if (target !== skip) return target;
  return key === "ArrowLeft" ? skip.previousElementSibling : skip.nextElementSibling;
};

/** Forwards a wheel gesture the overlay intercepted to the nearest scroller under it. */
export const scrollFrom = (element: Element | undefined, event: WheelEvent) => {
  // Pixels per WheelEvent.deltaMode unit: pixel, line, page.
  const scale = [1, 16, innerHeight][event.deltaMode] ?? 1;
  const dx = event.deltaX * scale;
  const dy = event.deltaY * scale;
  for (let node = element ?? null; node; node = node.parentElement ?? hostOf(node)) {
    const style = getComputedStyle(node);
    const isDocument = node === node.ownerDocument.scrollingElement;
    const scrollsY = node.scrollHeight > node.clientHeight && (isDocument || /auto|scroll|overlay/.test(style.overflowY));
    const scrollsX = node.scrollWidth > node.clientWidth && (isDocument || /auto|scroll|overlay/.test(style.overflowX));
    if ((dy && scrollsY) || (dx && scrollsX)) {
      node.scrollBy(dx, dy);
      return;
    }
  }
  scrollBy(dx, dy);
};

/** Unique `data-ui-grab-*` probe attribute that works outside secure contexts. */
export const probeAttribute = () => {
  const bytes = crypto.getRandomValues(new Uint8Array(6));
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `data-ui-grab-${hex}`;
};

const FREEZE_STYLE_ATTR = "data-ui-annotator-freeze";
const FREEZE_RESCAN_INTERVAL_MS = 100;

const escapeTag = (tag: string) =>
  typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(tag) : tag;

const buildFreezeCss = (excludeTag: string) => {
  const escaped = escapeTag(excludeTag);
  return `*:not(${escaped}), *:not(${escaped})::before, *:not(${escaped})::after { animation-play-state: paused !important; }`;
};

const isWithinExcluded = (target: Element | null, excludeHost: Element): boolean => {
  for (let node: Element | null = target; node; ) {
    if (node === excludeHost) return true;
    if (node.parentElement) node = node.parentElement;
    else {
      const root = node.getRootNode();
      node = isShadowRoot(root) ? root.host : null;
    }
  }
  return false;
};

export type AnimationFreeze = { readonly refresh: () => void; readonly resume: () => void };

/** Pauses running CSS/Web animations across document, shadow roots, and same-origin frames. */
export const freezeAnimations = (excludeHost: Element): AnimationFreeze => {
  const css = buildFreezeCss(excludeHost.localName.toLowerCase());
  const seenRoots = new Set<Document | ShadowRoot>();
  const paused = new Set<Animation>();
  const styles = new Set<HTMLStyleElement>();
  const observers = new Map<Document | ShadowRoot, MutationObserver>();
  const frameLoadTargets = new Set<Element>();
  let resumed = false;
  let rescanInterval: ReturnType<typeof setInterval> | undefined;

  const pauseRunningAnimations = (root: Document | ShadowRoot) => {
    let animations: ReadonlyArray<Animation>;
    try {
      animations = typeof root.getAnimations === "function" ? root.getAnimations() : [];
    } catch {
      return;
    }
    for (const animation of animations) {
      if (paused.has(animation) || animation.playState !== "running") continue;
      const effect = animation.effect;
      const target = effect && "target" in effect ? (effect as KeyframeEffect).target : null;
      if (isWithinExcluded(target, excludeHost)) continue;
      try {
        animation.pause();
        paused.add(animation);
      } catch {
        // Ignore detached or cross-origin animation failures.
      }
    }
  };

  const injectFreezeStyle = (root: Document | ShadowRoot) => {
    const doc = root.nodeType === 9 ? (root as Document) : root.ownerDocument;
    if (!doc || typeof doc.createElement !== "function") return;
    const container = root.nodeType === 9 ? ((root as Document).head ?? (root as Document).documentElement) : root;
    if (!container || typeof container.append !== "function") return;
    try {
      const style = doc.createElement("style");
      style.setAttribute(FREEZE_STYLE_ATTR, "");
      style.textContent = css;
      container.append(style);
      styles.add(style);
    } catch {
      // Ignore frames that disallow stylesheet injection or detached during activation.
    }
  };

  const onFrameLoad = (event: Event) => {
    if (resumed) return;
    const frame = event.currentTarget;
    if (!frame || typeof frame !== "object" || !("nodeType" in frame) || (frame as Node).nodeType !== 1) return;
    const inner = safeFrameDocument(frame as Element);
    if (inner) freezeRoot(inner);
  };

  const watchFrame = (frame: Element) => {
    if (frameLoadTargets.has(frame) || typeof frame.addEventListener !== "function") return;
    try {
      frame.addEventListener("load", onFrameLoad);
      frameLoadTargets.add(frame);
    } catch {
      // Ignore frames that reject listener registration.
    }
  };

  const scanElement = (element: Element) => {
    if (element === excludeHost || isWithinExcluded(element, excludeHost)) return;
    const shadow = shadowOf(element);
    if (shadow) freezeRoot(shadow);
    if (isFrame(element)) {
      watchFrame(element);
      const inner = safeFrameDocument(element);
      if (inner) freezeRoot(inner);
    }
  };

  const scanSubtree = (element: Element) => {
    if (resumed || element === excludeHost || isWithinExcluded(element, excludeHost)) return;
    scanElement(element);
    const doc = element.ownerDocument;
    if (!doc?.createTreeWalker) return;
    const walker = doc.createTreeWalker(element, NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      scanElement(node as Element);
    }
  };

  const observeRoot = (root: Document | ShadowRoot) => {
    if (observers.has(root) || typeof MutationObserver !== "function") return;
    try {
      const observer = new MutationObserver((records) => {
        if (resumed) return;
        for (const record of records) {
          for (const node of Array.from(record.addedNodes)) {
            if (node.nodeType === 1) scanSubtree(node as Element);
          }
        }
      });
      observer.observe(root, { childList: true, subtree: true });
      observers.set(root, observer);
    } catch {
      // Ignore roots that cannot be observed.
    }
  };

  const freezeRoot = (root: Document | ShadowRoot) => {
    if (resumed || seenRoots.has(root)) return;
    seenRoots.add(root);
    // Pause running animations before injecting styles so CSS animations are captured while still running.
    pauseRunningAnimations(root);
    injectFreezeStyle(root);
    observeRoot(root);
    const doc = root.nodeType === 9 ? (root as Document) : root.ownerDocument;
    if (!doc?.createTreeWalker) return;
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      scanElement(node as Element);
    }
  };

  const rescanRoot = (root: Document | ShadowRoot, visited: Set<Document | ShadowRoot>) => {
    if (resumed || visited.has(root)) return;
    visited.add(root);
    if (!seenRoots.has(root)) {
      freezeRoot(root);
      return;
    }
    const doc = root.nodeType === 9 ? (root as Document) : root.ownerDocument;
    if (!doc?.createTreeWalker) return;
    const walker = doc.createTreeWalker(root, NodeFilter.SHOW_ELEMENT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const element = node as Element;
      if (element === excludeHost || isWithinExcluded(element, excludeHost)) continue;
      const shadow = shadowOf(element);
      if (shadow) rescanRoot(shadow, visited);
      if (isFrame(element)) {
        watchFrame(element);
        const inner = safeFrameDocument(element);
        if (inner) rescanRoot(inner, visited);
      }
    }
  };

  freezeRoot(document);
  if (typeof setInterval === "function") {
    rescanInterval = setInterval(() => {
      if (resumed) return;
      rescanRoot(document, new Set());
    }, FREEZE_RESCAN_INTERVAL_MS);
  }

  return {
    refresh: () => {
      if (resumed) return;
      rescanRoot(document, new Set());
    },
    resume: () => {
      if (resumed) return;
      resumed = true;
      if (rescanInterval !== undefined) {
        clearInterval(rescanInterval);
        rescanInterval = undefined;
      }
      for (const observer of observers.values()) {
        try {
          observer.disconnect();
        } catch {
          // Root may already be detached or cross-origin.
        }
      }
      observers.clear();
      for (const frame of frameLoadTargets) {
        try {
          frame.removeEventListener("load", onFrameLoad);
        } catch {
          // Frame may already be detached or cross-origin.
        }
      }
      frameLoadTargets.clear();
      for (const style of styles) {
        try {
          style.remove();
        } catch {
          // Frame may already be detached or navigated away.
        }
      }
      styles.clear();
      for (const animation of paused) {
        try {
          if (animation.playState === "paused") animation.play();
        } catch {
          // Animation target may already be detached or invalidated.
        }
      }
      paused.clear();
      seenRoots.clear();
    },
  };
};

const PROBE_TIMEOUT_MS = 2000;
const decodeReact = Schema.decodeUnknownOption(ReactComponents);

const probeReactComponents = async (
  element: Element,
  hosts: ReadonlyArray<Element>,
): Promise<ReactComponents> => {
  if (!element.isConnected) return [];
  let attribute: string | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    attribute = probeAttribute();
    element.setAttribute(attribute, "target");
    for (const frameOrShadowHost of hosts) frameOrShadowHost.setAttribute(attribute, "host");
    const response = await Promise.race([
      chrome.runtime.sendMessage({ type: "probe", probeAttribute: attribute }) as Promise<
        { ok?: boolean; react?: unknown } | undefined
      >,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), PROBE_TIMEOUT_MS);
      }),
    ]);
    if (!response?.ok) return [];
    return Option.getOrElse(decodeReact(response.react), () => []);
  } catch {
    return [];
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (attribute) {
      element.removeAttribute(attribute);
      for (const frameOrShadowHost of hosts) frameOrShadowHost.removeAttribute(attribute);
    }
  }
};

export type ElementSnapshot = {
  readonly page: { readonly title: string; readonly url: string };
  readonly element: ElementSummary;
  readonly locator: ReadonlyArray<LocatorHop>;
  /** Starts immediately on select while the target is connected; falls back to [] on failure. */
  readonly react: Promise<ReactComponents>;
};

/** Captures DOM metadata and starts the React fiber probe while the target is connected. */
export const snapshotElement = (element: Element): ElementSnapshot => {
  const located = locate(element);
  return {
    page: { title: document.title.slice(0, 500), url: location.href.slice(0, 4000) },
    element: summarize(element),
    locator: located.hops,
    react: probeReactComponents(element, located.hosts),
  };
};

export type SaveCallbacks = {
  readonly onStart: () => void;
  readonly onSaved: () => void;
  readonly onError: (message: string) => void;
};

/** Sends a grab built from a selection-time snapshot so saves survive element unmount. */
export const saveGrab = async (snapshot: ElementSnapshot, note: string, callbacks: SaveCallbacks) => {
  callbacks.onStart();
  try {
    const react = await snapshot.react;
    const request: GrabRequest = {
      note: note.trim(),
      page: snapshot.page,
      element: snapshot.element,
      locator: snapshot.locator,
      react,
    };
    const response: { ok?: boolean; message?: string } | undefined = await chrome.runtime.sendMessage({
      type: "grab",
      request,
    });
    if (!response?.ok) throw new Error(response?.message ?? "The extension did not answer.");
    callbacks.onSaved();
  } catch (error) {
    callbacks.onError(`Not saved: ${error instanceof Error ? error.message : String(error)}`);
  }
};
