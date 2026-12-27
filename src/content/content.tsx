import * as stylex from "@stylexjs/stylex";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Atom, AtomRegistry } from "effect/reactivity";
import { createRoot } from "react-dom/client";

import { type PageAnnotation, pageUrlKey, type Rect } from "../grab/grab.models.ts";
import {
  accessibleFrameDocuments,
  allFrameElements,
  type AnimationFreeze,
  type BoxModel,
  boxModel,
  deepestAt,
  type ElementSnapshot,
  enclosingModalDialog,
  enclosingShadowRoots,
  findOpenAutoPopover,
  findOpenAutoPopovers,
  findOpenModalDialog,
  findOverlayMountBoundary,
  type FrameShield,
  frameViewportOffset,
  freezeAnimations,
  geometry,
  inaccessibleFrameShields,
  isDocumentMountable,
  isElementRendered,
  isInsideOpenAutoPopover,
  resolveLocator,
  resolveLocatorWithRoots,
  saveGrab,
  scrollElementIntoView,
  scrollFrom,
  shadowOf,
  snapshotElement,
  step,
} from "./content.dom.ts";
import {
  AnnotationOutline,
  type EditButtonPosition,
  Inspect,
  NotePanel,
  overlayStyles,
  PickerHint,
  resolveEditButtonPositions,
  Selection,
  Toast,
} from "./overlay.component.tsx";

/*
 * Injected on demand into the top frame by the background worker or side panel.
 * Bare injection initializes the overlay and message listener idempotently without
 * starting the picker; commands arrive via chrome.runtime.onMessage.
 */

export type ContentCommand =
  | { readonly type: "toggle-picker" }
  | {
      readonly type: "sync-annotations";
      readonly pageKey: string;
      readonly showOutlines: boolean;
      readonly annotations: ReadonlyArray<PageAnnotation>;
    }
  | {
      readonly type: "probe-grabs";
      readonly pageKey: string;
      readonly annotations: ReadonlyArray<Pick<PageAnnotation, "id" | "locator">>;
    }
  | {
      readonly type: "open-grab-editor";
      readonly pageKey: string;
      readonly annotation: PageAnnotation;
    };

type Target = {
  readonly element: Element;
  readonly visible: Rect;
  readonly box: BoxModel;
  readonly name: string;
  readonly size: string;
  readonly label: string;
  readonly snapshot?: ElementSnapshot | undefined;
};
type EditingState = { readonly id: string; readonly note: string };
type Picker = {
  readonly active: boolean;
  readonly hovered?: Target | undefined;
  readonly selected?: Target | undefined;
  readonly editing?: EditingState | undefined;
  readonly saving: boolean;
  readonly deleting: boolean;
  readonly error?: string | undefined;
  readonly useModalDialog: boolean;
  readonly frameShields: ReadonlyArray<Rect>;
};
type Outline = { readonly id: string; readonly rect: Rect; readonly buttonPos: EditButtonPosition };

declare global {
  // oxlint-disable-next-line no-var -- an isolated-world global marks an existing injection.
  var uiAnnotatorInitialized: boolean | undefined;
}

// Replaced with the compiled StyleX CSS at build time (vite.content.config.ts).
const css = "__UI_ANNOTATOR_CSS__";

const CAPTURE_EVENTS = [
  "pointermove",
  "pointerdown",
  "pointerup",
  "pointercancel",
  "pointerleave",
  "pointerout",
  "mouseleave",
  "mouseout",
  "mousedown",
  "mouseup",
  "click",
  "contextmenu",
  "wheel",
  "keydown",
  "keyup",
  "keypress",
  "focusin",
  "focusout",
  "blur",
  "input",
] as const;

const activationAnnouncement = "Element picker active. Click an element, or use arrow keys and Enter. Esc exits.";

const off: Picker = { active: false, saving: false, deleting: false, useModalDialog: false, frameShields: [] };
// Kept alive: the controller writes them before React mounts and subscribes.
const pickerAtom = Atom.make<Picker>(off).pipe(Atom.keepAlive);
const outlinesAtom = Atom.make<ReadonlyArray<Outline>>([]).pipe(Atom.keepAlive);
const toastAtom = Atom.make<string | undefined>(undefined).pipe(Atom.keepAlive);
const registry = AtomRegistry.make();

const HOST_STYLE =
  "all: initial; position: fixed; inset: 0 auto auto 0; margin: 0; border: 0; padding: 0; width: 0; height: 0; background: transparent; overflow: visible; pointer-events: none; display: none;";

const host = document.createElement("ui-annotator");
host.popover = "manual";
host.style.cssText = HOST_STYLE;
const shadow = host.attachShadow({ mode: "closed" });

type ModalShieldEntry = { readonly host: HTMLElement; readonly shadow: ShadowRoot };
const modalShieldHosts = new Map<Element, ModalShieldEntry>();

type FrameEntry = { readonly doc: Document; readonly handler: (event: Event) => void };
type OutlineFrameEntry = { readonly doc: Document; readonly onScroll: () => void; readonly onResize: () => void };
type CapturedNotePointer = { readonly pointerId: number; readonly button: HTMLButtonElement | null };

type SavedShadowFocus = {
  readonly element: HTMLElement;
  readonly selectionStart?: number | null;
  readonly selectionEnd?: number | null;
  readonly selectionDirection?: "forward" | "backward" | "none" | null;
};

let pointer: { x: number; y: number } | undefined;
let returnFocus: Element | null = null;
let activeAutoPopover: HTMLElement | null = null;
let modalDialogEl: HTMLDialogElement | null = null;
let capturedNotePointer: CapturedNotePointer | null = null;
let listenersAttached = false;
let animationFreeze: AnimationFreeze | null = null;
let hostDetachmentObserver: MutationObserver | null = null;
let mountAncestors: Array<HTMLElement> = [];
let lastShadowFocus: SavedShadowFocus | null = null;
const frameListeners = new Map<Window, FrameEntry>();
const frameLoadElements = new Set<HTMLIFrameElement | HTMLFrameElement>();
let escapeKeyUpTimer: ReturnType<typeof setTimeout> | undefined;
let savedCursor: { value: string; priority: string } | undefined;

let syncedShowOutlines = false;
let syncedAnnotations: ReadonlyArray<PageAnnotation> = [];
const annotationsById = new Map<string, PageAnnotation>();
const resolvedElements = new Map<string, Element | null>();
const resolvedShadowRoots = new Map<string, ReadonlyArray<ShadowRoot>>();
let outlineObserversAttached = false;
let outlineRafId: number | undefined;
let outlineNeedsResolve = false;
let outlineNeedsRepromote = false;
let outlineResizeObserver: ResizeObserver | undefined;
const observedResizeElements = new Set<Element>();
const outlineMutationObservers = new Map<Document, MutationObserver>();
const outlineShadowObservers = new Map<ShadowRoot, MutationObserver>();
const outlineFrameWindows = new Map<Window, OutlineFrameEntry>();
const outlineFrameLoadElements = new Set<HTMLIFrameElement | HTMLFrameElement>();

const OUTLINE_OBSERVER_OPTIONS: MutationObserverInit = {
  childList: true,
  subtree: true,
  attributes: true,
  attributeFilter: ["style", "class", "hidden", "open", "inert"],
};

const set = (patch: Partial<Picker>) => registry.set(pickerAtom, { ...registry.get(pickerAtom), ...patch });

const stopEvent = (event: Event, preventDefault = true) => {
  if (preventDefault) event.preventDefault();
  event.stopImmediatePropagation();
};

const removeModalShieldEntry = (dialog: Element, entry: ModalShieldEntry) => {
  if (entry.host.matches(":popover-open")) entry.host.hidePopover();
  entry.host.style.display = "none";
  entry.shadow.replaceChildren();
  entry.host.remove();
  modalShieldHosts.delete(dialog);
};

const clearModalShields = () => {
  for (const [dialog, entry] of Array.from(modalShieldHosts.entries())) {
    removeModalShieldEntry(dialog, entry);
  }
};

const getOrCreateModalShieldEntry = (dialog: Element): ModalShieldEntry => {
  const existing = modalShieldHosts.get(dialog);
  if (existing) return existing;
  const entryHost = document.createElement("ui-annotator-shields");
  entryHost.popover = "manual";
  entryHost.style.cssText = HOST_STYLE;
  const entryShadow = entryHost.attachShadow({ mode: "closed" });
  const entry = { host: entryHost, shadow: entryShadow };
  modalShieldHosts.set(dialog, entry);
  return entry;
};

const syncModalShields = (shields: ReadonlyArray<FrameShield>, hasOpenModal: boolean) => {
  if (!hasOpenModal) {
    clearModalShields();
    return;
  }
  const byDialog = new Map<Element, Array<Rect>>();
  for (const { rect, modalDialog } of shields) {
    if (!modalDialog) continue;
    let group = byDialog.get(modalDialog);
    if (!group) {
      group = [];
      byDialog.set(modalDialog, group);
    }
    group.push(rect);
  }
  for (const [dialog, entry] of Array.from(modalShieldHosts.entries())) {
    if (!byDialog.has(dialog)) removeModalShieldEntry(dialog, entry);
  }
  for (const [dialog, rects] of byDialog) {
    const entry = getOrCreateModalShieldEntry(dialog);
    entry.shadow.replaceChildren(
      ...rects.map((rect) => {
        const shield = document.createElement("div");
        shield.setAttribute("data-frame-shield", "");
        shield.style.cssText = `position:fixed;left:${rect.x}px;top:${rect.y}px;width:${rect.width}px;height:${rect.height}px;cursor:crosshair;pointer-events:auto;`;
        return shield;
      }),
    );
    if (entry.host.parentElement !== dialog) {
      if (entry.host.matches(":popover-open")) entry.host.hidePopover();
      dialog.append(entry.host);
    }
    entry.host.style.display = "block";
    if (!entry.host.matches(":popover-open")) entry.host.showPopover();
  }
};

const resolveSafeHostParent = (mountParent: HTMLElement, allowShadowParent: boolean): HTMLElement => {
  if (allowShadowParent) {
    return mountParent === document.documentElement || shadowOf(mountParent) === null
      ? mountParent
      : document.documentElement;
  }
  return isDocumentMountable(mountParent) ? mountParent : document.documentElement;
};

const promoteHost = (mountParent: HTMLElement = document.documentElement, allowShadowParent = false) => {
  const safeParent = resolveSafeHostParent(mountParent, allowShadowParent);
  if (host.matches(":popover-open")) host.hidePopover();
  if (host.parentElement !== safeParent) safeParent.append(host);
  // Keep host as popover="manual" so opening it never light-dismisses auto popovers whose
  // programmatic showPopover({ source }) stack order cannot be proven from the DOM.
  host.popover = "manual";
  host.style.display = "block";
  host.showPopover();
};

const ensureHostPromoted = (mountParent: HTMLElement = document.documentElement, allowShadowParent = false) => {
  const safeParent = resolveSafeHostParent(mountParent, allowShadowParent);
  if (host.parentElement !== safeParent || !host.matches(":popover-open") || host.popover !== "manual") {
    promoteHost(safeParent, allowShadowParent);
  }
};

const demoteHost = () => {
  if (host.matches(":popover-open")) host.hidePopover();
  host.popover = "manual";
  host.style.display = "none";
  if (host.parentElement !== document.documentElement) document.documentElement.append(host);
};

const shouldShowOutlines = () =>
  syncedShowOutlines && syncedAnnotations.length > 0 && !registry.get(pickerAtom).active;

const sameOutlines = (a: ReadonlyArray<Outline>, b: ReadonlyArray<Outline>) => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.id !== right.id ||
      left.rect.x !== right.rect.x ||
      left.rect.y !== right.rect.y ||
      left.rect.width !== right.rect.width ||
      left.rect.height !== right.rect.height ||
      left.buttonPos.x !== right.buttonPos.x ||
      left.buttonPos.y !== right.buttonPos.y
    ) {
      return false;
    }
  }
  return true;
};

const cancelOutlineRaf = () => {
  if (outlineRafId !== undefined) {
    cancelAnimationFrame(outlineRafId);
    outlineRafId = undefined;
  }
};

const syncResizeTargets = (elements: ReadonlyArray<Element>) => {
  if (!outlineResizeObserver) return;
  const next = new Set<Element>(elements);
  if (document.documentElement) next.add(document.documentElement);
  for (const el of Array.from(observedResizeElements)) {
    if (!next.has(el)) {
      outlineResizeObserver.unobserve(el);
      observedResizeElements.delete(el);
    }
  }
  for (const el of next) {
    if (!observedResizeElements.has(el)) {
      outlineResizeObserver.observe(el);
      observedResizeElements.add(el);
    }
  }
};

const isOwnHostMutation = (record: MutationRecord) => {
  if (record.target === host || modalShieldHosts.has(record.target as Element)) return true;
  if (record.type === "childList") {
    const touched = [...Array.from(record.addedNodes), ...Array.from(record.removedNodes)];
    if (touched.length > 0 && touched.every((node) => node === host)) return true;
  }
  return false;
};

const onOutlineMutations = (records: ReadonlyArray<MutationRecord>) => {
  let sawMutation = false;
  for (const record of records) {
    if (isOwnHostMutation(record)) continue;
    sawMutation = true;
    if (
      record.type === "attributes" &&
      record.attributeName === "open" &&
      (record.target as Element).localName === "dialog"
    ) {
      outlineNeedsRepromote = true;
    }
  }
  if (sawMutation) {
    scheduleOutlineRefresh(true);
  }
};

const observeOutlineDocument = (doc: Document) => {
  if (outlineMutationObservers.has(doc) || !doc.documentElement) return;
  const observer = new MutationObserver(onOutlineMutations);
  observer.observe(doc.documentElement, OUTLINE_OBSERVER_OPTIONS);
  outlineMutationObservers.set(doc, observer);
};

const syncOutlineShadowObservers = (
  targets: ReadonlyArray<Element>,
  extraRoots: Iterable<ShadowRoot> = [],
) => {
  if (!outlineObserversAttached) return;
  const activeRoots = new Set<ShadowRoot>();
  for (const element of targets) {
    if (!element.isConnected) continue;
    for (const root of enclosingShadowRoots(element)) activeRoots.add(root);
  }
  for (const root of extraRoots) {
    if (root.host.isConnected) activeRoots.add(root);
  }
  for (const [root, observer] of Array.from(outlineShadowObservers.entries())) {
    if (!activeRoots.has(root) || !root.host.isConnected) {
      observer.disconnect();
      outlineShadowObservers.delete(root);
    }
  }
  for (const root of activeRoots) {
    if (outlineShadowObservers.has(root)) continue;
    const observer = new MutationObserver(onOutlineMutations);
    observer.observe(root, OUTLINE_OBSERVER_OPTIONS);
    outlineShadowObservers.set(root, observer);
  }
};

const detachOutlineFrameWindow = (win: Window) => {
  const entry = outlineFrameWindows.get(win);
  if (!entry) return;
  outlineFrameWindows.delete(win);
  try {
    win.removeEventListener("scroll", entry.onScroll, { capture: true });
    win.removeEventListener("resize", entry.onResize);
  } catch {
    // Frame may already be detached or navigated cross-origin.
  }
};

const onOutlineScroll = () => scheduleOutlineRefresh(false);
const onOutlineResize = () => scheduleOutlineRefresh(false);

const onOutlineFrameLoad = () => {
  if (!outlineObserversAttached) return;
  syncOutlineFrameObservers();
  scheduleOutlineRefresh(true);
};

const syncOutlineFrameObservers = () => {
  if (!outlineObserversAttached) return;
  const activeFrames = new Set(allFrameElements(document, host));
  for (const frame of Array.from(outlineFrameLoadElements)) {
    if (!activeFrames.has(frame)) {
      frame.removeEventListener("load", onOutlineFrameLoad);
      outlineFrameLoadElements.delete(frame);
    }
  }
  for (const frame of activeFrames) {
    if (!outlineFrameLoadElements.has(frame)) {
      frame.addEventListener("load", onOutlineFrameLoad);
      outlineFrameLoadElements.add(frame);
    }
  }

  const activeDocs = new Set<Document>([document]);
  const activeWindows = new Set<Window>();
  for (const doc of accessibleFrameDocuments(document, host)) {
    activeDocs.add(doc);
    observeOutlineDocument(doc);
    const win = doc.defaultView;
    if (!win || win === window) continue;
    activeWindows.add(win);
    const existing = outlineFrameWindows.get(win);
    if (existing && existing.doc === doc) continue;
    if (existing) detachOutlineFrameWindow(win);
    try {
      win.addEventListener("scroll", onOutlineScroll, { capture: true, passive: true });
      win.addEventListener("resize", onOutlineResize, { passive: true });
      outlineFrameWindows.set(win, { doc, onScroll: onOutlineScroll, onResize: onOutlineResize });
    } catch {
      // Cross-origin or closed frame.
    }
  }

  for (const [doc, observer] of Array.from(outlineMutationObservers.entries())) {
    if (!activeDocs.has(doc)) {
      observer.disconnect();
      outlineMutationObservers.delete(doc);
    }
  }
  for (const win of Array.from(outlineFrameWindows.keys())) {
    if (!activeWindows.has(win)) detachOutlineFrameWindow(win);
  }
};

const attachOutlineObservers = () => {
  if (outlineObserversAttached) {
    syncOutlineFrameObservers();
    return;
  }
  outlineObserversAttached = true;
  window.addEventListener("scroll", onOutlineScroll, { capture: true, passive: true });
  window.addEventListener("resize", onOutlineResize, { passive: true });
  if (typeof ResizeObserver === "function") {
    outlineResizeObserver = new ResizeObserver(() => scheduleOutlineRefresh(false));
  }
  observeOutlineDocument(document);
  syncOutlineFrameObservers();
};

const detachOutlineObservers = () => {
  cancelOutlineRaf();
  outlineNeedsResolve = false;
  outlineNeedsRepromote = false;
  if (!outlineObserversAttached) return;
  outlineObserversAttached = false;
  window.removeEventListener("scroll", onOutlineScroll, { capture: true });
  window.removeEventListener("resize", onOutlineResize);
  for (const frame of Array.from(outlineFrameLoadElements)) {
    frame.removeEventListener("load", onOutlineFrameLoad);
  }
  outlineFrameLoadElements.clear();
  for (const win of Array.from(outlineFrameWindows.keys())) detachOutlineFrameWindow(win);
  for (const observer of outlineMutationObservers.values()) observer.disconnect();
  outlineMutationObservers.clear();
  for (const observer of outlineShadowObservers.values()) observer.disconnect();
  outlineShadowObservers.clear();
  outlineResizeObserver?.disconnect();
  outlineResizeObserver = undefined;
  observedResizeElements.clear();
};

const refreshOutlines = (forceResolve = false) => {
  const resolve = forceResolve || outlineNeedsResolve;
  const repromote = outlineNeedsRepromote;
  outlineNeedsResolve = false;
  outlineNeedsRepromote = false;
  if (!shouldShowOutlines()) {
    detachOutlineObservers();
    if (registry.get(outlinesAtom).length > 0) registry.set(outlinesAtom, []);
    if (!registry.get(pickerAtom).active && !registry.get(toastAtom)) demoteHost();
    return;
  }
  attachOutlineObservers();
  const activeModal = findOpenModalDialog(host);
  const resolvedTargets: Array<Element> = [];
  const reachableShadowRoots = new Set<ShadowRoot>();
  if (activeModal) resolvedTargets.push(activeModal);
  const candidateOutlines: Array<{ readonly id: string; readonly rect: Rect }> = [];
  const renderedElements: Array<Element> = [];
  for (const annotation of syncedAnnotations) {
    let element = resolvedElements.get(annotation.id);
    if (resolve || !element || !element.isConnected) {
      const resolved = resolveLocatorWithRoots(annotation.locator, document);
      element = resolved.element;
      resolvedElements.set(annotation.id, element);
      resolvedShadowRoots.set(annotation.id, resolved.shadowRoots);
    }
    for (const root of resolvedShadowRoots.get(annotation.id) ?? []) {
      if (root.host.isConnected) reachableShadowRoots.add(root);
    }
    if (!element) continue;
    resolvedTargets.push(element);
    if (activeModal && enclosingModalDialog(element, host) !== activeModal) continue;
    if (!isElementRendered(element)) continue;
    const rect = geometry(element);
    if (rect.width < 1 || rect.height < 1) continue;
    renderedElements.push(element);
    candidateOutlines.push({ id: annotation.id, rect });
  }
  syncOutlineShadowObservers(resolvedTargets, reachableShadowRoots);
  syncResizeTargets(renderedElements);
  const buttonPositions = resolveEditButtonPositions(
    candidateOutlines.map((outline) => outline.rect),
    { width: window.innerWidth, height: window.innerHeight },
  );
  const next: Array<Outline> = candidateOutlines.map((outline, index) => ({
    id: outline.id,
    rect: outline.rect,
    buttonPos: buttonPositions[index]!,
  }));
  if (!sameOutlines(registry.get(outlinesAtom), next)) {
    registry.set(outlinesAtom, next);
  }
  if (next.length > 0 || registry.get(toastAtom)) {
    const mountParent = activeModal instanceof HTMLElement ? activeModal : document.documentElement;
    if (repromote) promoteHost(mountParent, activeModal !== null);
    else ensureHostPromoted(mountParent, activeModal !== null);
  } else if (!registry.get(pickerAtom).active) {
    demoteHost();
  }
};

const scheduleOutlineRefresh = (resolve: boolean) => {
  outlineNeedsResolve = outlineNeedsResolve || resolve;
  if (outlineRafId !== undefined || !shouldShowOutlines()) return;
  outlineRafId = requestAnimationFrame(() => {
    outlineRafId = undefined;
    refreshOutlines(false);
  });
};

const applySyncAnnotations = (showOutlines: boolean, annotations: ReadonlyArray<PageAnnotation>) => {
  syncedShowOutlines = showOutlines;
  syncedAnnotations = annotations;
  annotationsById.clear();
  resolvedElements.clear();
  resolvedShadowRoots.clear();
  for (const annotation of annotations) {
    annotationsById.set(annotation.id, annotation);
  }
  if (registry.get(pickerAtom).active) return;
  refreshOutlines(true);
};

const probeGrabs = (annotations: ReadonlyArray<Pick<PageAnnotation, "id" | "locator">>): Array<string> =>
  annotations.flatMap((annotation) => {
    const element = resolveLocator(annotation.locator, document);
    return element && isElementRendered(element) ? [annotation.id] : [];
  });

const closeModalDialog = () => {
  if (modalDialogEl?.open) modalDialogEl.close();
  modalDialogEl = null;
};

const setPickerCursor = (enabled: boolean) => {
  const style = document.documentElement.style;
  if (enabled) {
    if (!savedCursor) {
      savedCursor = {
        value: style.getPropertyValue("cursor"),
        priority: style.getPropertyPriority("cursor"),
      };
    }
    style.setProperty("cursor", "crosshair", "important");
    return;
  }
  if (!savedCursor) return;
  if (savedCursor.value) style.setProperty("cursor", savedCursor.value, savedCursor.priority);
  else style.removeProperty("cursor");
  savedCursor = undefined;
};

const clearEscapeKeyUpGuard = () => {
  if (escapeKeyUpTimer !== undefined) {
    clearTimeout(escapeKeyUpTimer);
    escapeKeyUpTimer = undefined;
  }
  window.removeEventListener("keyup", swallowNextEscapeKeyUp, { capture: true });
};

const swallowNextEscapeKeyUp = (event: Event) => {
  if ((event as KeyboardEvent).key !== "Escape") return;
  stopEvent(event);
  clearEscapeKeyUpGuard();
};

const armEscapeKeyUpGuard = () => {
  clearEscapeKeyUpGuard();
  window.addEventListener("keyup", swallowNextEscapeKeyUp, { capture: true });
  escapeKeyUpTimer = setTimeout(clearEscapeKeyUpGuard, 1000);
};

const preserveAutoPopover = (event: PointerEvent): boolean => {
  const openAutos = findOpenAutoPopovers(host);
  if (openAutos.length === 0) return false;
  const targetNode = event.target instanceof Element ? event.target : null;
  const insideAuto = targetNode !== null && isInsideOpenAutoPopover(targetNode, host);
  // A single open auto popover cannot dismiss any submenu above it, so leave native events intact.
  if (openAutos.length === 1 && insideAuto) return false;
  // Popover light-dismiss closes popovers above the common ancestor of pointerdown and pointerup.
  // Capturing on the opposite side of the stack keeps all open auto popovers open regardless of
  // unknown programmatic showPopover({ source }) order.
  const autoPopover =
    activeAutoPopover && openAutos.includes(activeAutoPopover)
      ? activeAutoPopover
      : openAutos[openAutos.length - 1]!;
  const captureTarget = insideAuto ? document.documentElement : autoPopover;
  try {
    captureTarget.setPointerCapture(event.pointerId);
    return true;
  } catch {
    // Ignore synthetic or non-capturable pointer events.
    return false;
  }
};

// Runs on every pointer move, so it avoids `summarize` and its innerText layout cost.
const target = (element: Element): Target => {
  const visible = geometry(element);
  const name = `${element.localName}${element.id ? `#${element.id}` : ""}${element.classList[0] ? `.${element.classList[0]}` : ""}`;
  const size = `${Math.round(visible.width)} × ${Math.round(visible.height)}`;
  return { element, visible, box: boxModel(element), name, size, label: `${name} · ${size}` };
};

const hitTest = (x: number, y: number) => {
  const shields = [
    ...Array.from(shadow.querySelectorAll<HTMLElement>("[data-frame-shield]")),
    ...Array.from(modalShieldHosts.values()).flatMap((entry) =>
      Array.from(entry.shadow.querySelectorAll<HTMLElement>("[data-frame-shield]")),
    ),
  ];
  const previous = shields.map((shield) => shield.style.pointerEvents);
  for (const shield of shields) shield.style.pointerEvents = "none";
  try {
    const element = deepestAt(x, y);
    if (!element || element === host) return undefined;
    for (const entry of modalShieldHosts.values()) {
      if (element === entry.host) return undefined;
    }
    return element;
  } finally {
    shields.forEach((shield, i) => {
      shield.style.pointerEvents = previous[i] ?? "";
    });
  }
};

// Boxes follow the page after the overlay forwards a scroll.
const isConnectedToPage = (element: Element): boolean => {
  for (
    let current: Element | null = element;
    current;
    current = current.ownerDocument?.defaultView?.frameElement ?? null
  ) {
    if (!current.isConnected) return false;
  }
  return true;
};

const recordShadowFocus = () => {
  if (!registry.get(pickerAtom).selected) return;
  const active = shadow.activeElement;
  if (!(active instanceof HTMLElement) || !active.isConnected) return;
  if (active instanceof HTMLTextAreaElement) {
    lastShadowFocus = {
      element: active,
      selectionStart: active.selectionStart,
      selectionEnd: active.selectionEnd,
      selectionDirection: active.selectionDirection,
    };
    return;
  }
  lastShadowFocus = { element: active };
};

const restoreShadowFocus = () => {
  const saved = lastShadowFocus;
  const savedEnabled = saved && !(saved.element as { disabled?: boolean }).disabled && saved.element.isConnected;
  const targetEl = savedEnabled
    ? saved.element
    : shadow.querySelector<HTMLElement>("textarea:not([disabled])");
  if (!targetEl) return;
  targetEl.focus({ preventScroll: true });
  if (
    saved &&
    targetEl === saved.element &&
    targetEl instanceof HTMLTextAreaElement &&
    typeof saved.selectionStart === "number" &&
    typeof saved.selectionEnd === "number"
  ) {
    targetEl.setSelectionRange(
      saved.selectionStart,
      saved.selectionEnd,
      saved.selectionDirection ?? undefined,
    );
  }
};

const collectMountAncestors = (mountParent: HTMLElement): Array<HTMLElement> => {
  const chain: Array<HTMLElement> = [];
  for (let current: Element | null = mountParent; current; current = current.parentElement) {
    if (current === document.body || current === document.documentElement) break;
    if (current instanceof HTMLElement && current !== host) chain.push(current);
  }
  return chain;
};

const findFallbackMountParent = (): HTMLElement => {
  for (const ancestor of mountAncestors) {
    if (!ancestor.isConnected) continue;
    const safe = findOverlayMountBoundary(ancestor, host);
    if (safe) return safe;
  }
  return document.documentElement;
};

const detachHostDetachmentObserver = () => {
  hostDetachmentObserver?.disconnect();
  hostDetachmentObserver = null;
};

const repromoteDetachedHost = () => {
  const state = registry.get(pickerAtom);
  if (!state.active || !state.selected || host.isConnected) return;
  if (activeAutoPopover && !isConnectedToPage(activeAutoPopover)) {
    activeAutoPopover = null;
  }
  const fallbackParent = findFallbackMountParent();
  mountAncestors = collectMountAncestors(fallbackParent);
  promoteHost(fallbackParent);
  if (state.useModalDialog && modalDialogEl && modalDialogEl.isConnected && !modalDialogEl.open) {
    modalDialogEl.showModal();
  }
  restoreShadowFocus();
};

const attachHostDetachmentObserver = () => {
  detachHostDetachmentObserver();
  if (typeof MutationObserver !== "function" || !document.documentElement) return;
  hostDetachmentObserver = new MutationObserver(() => {
    if (!host.isConnected) repromoteDetachedHost();
  });
  hostDetachmentObserver.observe(document.documentElement, { childList: true, subtree: true });
};

const refresh = () => {
  const { active, hovered, selected } = registry.get(pickerAtom);
  if (!active) return;
  // Picking is paused while the note panel is open, so only the selection follows.
  if (selected) {
    clearModalShields();
    if (!host.isConnected) repromoteDetachedHost();
    // Keep the last measured rect when an ephemeral element unmounts while typing.
    if (!isConnectedToPage(selected.element)) return;
    const next = target(selected.element);
    return set({ selected: selected.snapshot ? { ...next, snapshot: selected.snapshot } : next });
  }
  const hasOpenModal = findOpenModalDialog(host) !== null;
  const shields = inaccessibleFrameShields(document, host);
  syncModalShields(shields, hasOpenModal);
  const under = pointer && hitTest(pointer.x, pointer.y);
  set({
    hovered: under ? target(under) : hovered && target(hovered.element),
    frameShields: hasOpenModal ? [] : shields.map((shield) => shield.rect),
  });
};

const focusNoteTextarea = (moveCaretToEnd = false) => {
  requestAnimationFrame(() => {
    const textarea = shadow.querySelector("textarea");
    if (!textarea) return;
    textarea.focus();
    if (moveCaretToEnd) {
      const len = textarea.value.length;
      textarea.setSelectionRange(len, len);
    }
  });
};

const openTarget = (element: Element | undefined, editing?: EditingState): { ok: boolean; message?: string } => {
  if (!element) return { ok: false, message: "No element selected." };
  const base = target(element);
  if (base.visible.width < 1 || base.visible.height < 1) {
    const message = editing
      ? "That element has no visible area."
      : "That element has no visible area. Pick another one.";
    registry.set(toastAtom, message);
    return { ok: false, message };
  }
  const candidate: Target = editing ? base : { ...base, snapshot: snapshotElement(element) };
  const wasActive = registry.get(pickerAtom).active;
  if (!wasActive) returnFocus = document.activeElement;
  detachOutlineObservers();
  if (registry.get(outlinesAtom).length > 0) registry.set(outlinesAtom, []);
  const useModalDialog = findOpenModalDialog(host, element) !== null;
  const openAutos = useModalDialog ? [] : findOpenAutoPopovers(host);
  activeAutoPopover = useModalDialog ? null : findOpenAutoPopover(host, element);
  let mountParent: HTMLElement = document.documentElement;
  if (!useModalDialog) {
    const boundary = findOverlayMountBoundary(element, host);
    if (openAutos.length === 1) {
      const sole = openAutos[0]!;
      if (isDocumentMountable(sole)) {
        mountParent = boundary && sole.contains(boundary) ? boundary : sole;
      } else if (boundary) {
        mountParent = boundary;
      }
    } else if (openAutos.length === 0 && boundary) {
      mountParent = boundary;
    }
  }
  clearModalShields();
  setPickerCursor(false);
  ensureAnimationsFrozen();
  attachListeners();
  detachHostDetachmentObserver();
  lastShadowFocus = null;
  mountAncestors = collectMountAncestors(mountParent);
  promoteHost(mountParent);
  registry.set(pickerAtom, {
    ...off,
    active: true,
    selected: candidate,
    editing,
    useModalDialog,
  });
  attachHostDetachmentObserver();
  focusNoteTextarea(editing !== undefined);
  return { ok: true };
};

const select = (element: Element | undefined) => {
  openTarget(element);
};

const editAnnotation = (id: string) => {
  const annotation = annotationsById.get(id);
  if (!annotation) return;
  let element = resolvedElements.get(id);
  if (!element || !element.isConnected) {
    element = resolveLocator(annotation.locator, document);
    resolvedElements.set(id, element);
  }
  if (!element || !isElementRendered(element)) {
    refreshOutlines(true);
    return;
  }
  openTarget(element, { id: annotation.id, note: annotation.note });
};

const openGrabEditor = (annotation: PageAnnotation): { ok: boolean; message?: string } => {
  const current = registry.get(pickerAtom);
  if (current.saving || current.deleting) {
    return { ok: false, message: "Finish the current change first." };
  }
  const element = resolveLocator(annotation.locator, document);
  if (!element || !isElementRendered(element)) {
    return { ok: false, message: "Could not find this element on the page." };
  }
  scrollElementIntoView(element);
  return openTarget(element, { id: annotation.id, note: annotation.note });
};

const addCaptureListeners = (win: Window, handler: (event: Event) => void) => {
  for (const type of CAPTURE_EVENTS) {
    win.addEventListener(type, handler, type === "wheel" ? { capture: true, passive: false } : { capture: true });
  }
};

const removeCaptureListeners = (win: Window, handler: (event: Event) => void) => {
  for (const type of CAPTURE_EVENTS) {
    win.removeEventListener(type, handler, { capture: true });
  }
};

const detachFrameWindow = (win: Window) => {
  const entry = frameListeners.get(win);
  if (!entry) return;
  frameListeners.delete(win);
  try {
    removeCaptureListeners(win, entry.handler);
  } catch {
    // Frame may already be detached or navigated cross-origin.
  }
};

const makeFrameCaptureHandler = (win: Window) => (event: Event) => {
  let offset: { x: number; y: number };
  try {
    offset = frameViewportOffset(win.document);
  } catch {
    detachFrameWindow(win);
    return;
  }
  handleCaptureEvent(event, offset);
};

const onFrameLoad = () => {
  if (!listenersAttached) return;
  syncFrameListeners();
  animationFreeze?.refresh();
  refresh();
};

const syncFrameListeners = () => {
  if (!listenersAttached) return;
  const activeFrames = new Set(allFrameElements(document, host));
  for (const frame of Array.from(frameLoadElements)) {
    if (!activeFrames.has(frame)) {
      frame.removeEventListener("load", onFrameLoad);
      frameLoadElements.delete(frame);
    }
  }
  for (const frame of activeFrames) {
    if (!frameLoadElements.has(frame)) {
      frame.addEventListener("load", onFrameLoad);
      frameLoadElements.add(frame);
    }
  }
  const activeWindows = new Set<Window>();
  for (const doc of accessibleFrameDocuments(document, host)) {
    const win = doc.defaultView;
    if (!win || win === window) continue;
    activeWindows.add(win);
    const existing = frameListeners.get(win);
    // WindowProxy identity survives same-origin reloads, so compare the attached Document too.
    if (existing && existing.doc === doc) continue;
    if (existing) detachFrameWindow(win);
    const handler = makeFrameCaptureHandler(win);
    try {
      addCaptureListeners(win, handler);
      frameListeners.set(win, { doc, handler });
    } catch {
      // Cross-origin or closed frame.
    }
  }
  for (const win of Array.from(frameListeners.keys())) {
    if (!activeWindows.has(win)) detachFrameWindow(win);
  }
};

const onWindowCapture = (event: Event) => handleCaptureEvent(event, { x: 0, y: 0 });

const attachListeners = () => {
  if (listenersAttached) return;
  listenersAttached = true;
  addCaptureListeners(window, onWindowCapture);
  syncFrameListeners();
};

const detachListeners = () => {
  if (!listenersAttached) return;
  listenersAttached = false;
  removeCaptureListeners(window, onWindowCapture);
  for (const frame of Array.from(frameLoadElements)) {
    frame.removeEventListener("load", onFrameLoad);
  }
  frameLoadElements.clear();
  for (const win of Array.from(frameListeners.keys())) detachFrameWindow(win);
};

const ensureAnimationsFrozen = () => {
  if (!animationFreeze) animationFreeze = freezeAnimations(host);
};

const resumeAnimations = () => {
  if (!animationFreeze) return;
  const freeze = animationFreeze;
  animationFreeze = null;
  freeze.resume();
};

const start = () => {
  detachOutlineObservers();
  if (registry.get(outlinesAtom).length > 0) registry.set(outlinesAtom, []);
  returnFocus = document.activeElement;
  const hasOpenModal = findOpenModalDialog(host) !== null;
  activeAutoPopover = hasOpenModal ? null : findOpenAutoPopover(host);
  const shields = inaccessibleFrameShields(document, host);
  syncModalShields(shields, hasOpenModal);
  promoteHost();
  setPickerCursor(true);
  ensureAnimationsFrozen();
  attachListeners();
  registry.set(pickerAtom, {
    ...off,
    active: true,
    frameShields: hasOpenModal ? [] : shields.map((shield) => shield.rect),
  });
};

const stop = () => {
  detachHostDetachmentObserver();
  mountAncestors = [];
  lastShadowFocus = null;
  closeModalDialog();
  clearModalShields();
  capturedNotePointer = null;
  if (returnFocus instanceof HTMLElement && returnFocus.isConnected && document.activeElement !== returnFocus) {
    returnFocus.focus({ preventScroll: true });
  }
  returnFocus = null;
  pointer = undefined;
  activeAutoPopover = null;
  setPickerCursor(false);
  resumeAnimations();
  registry.set(pickerAtom, off);
  detachListeners();
  if (shouldShowOutlines()) {
    refreshOutlines(true);
  } else if (registry.get(toastAtom)) {
    const activeModal = findOpenModalDialog(host);
    ensureHostPromoted(activeModal instanceof HTMLElement ? activeModal : document.documentElement, activeModal !== null);
  } else {
    demoteHost();
  }
};

// A save or delete in flight keeps the draft, so a failure can still offer the note for retry.
const cancel = () => {
  const { saving, deleting } = registry.get(pickerAtom);
  if (!saving && !deleting) stop();
};

const updateLocalNote = (id: string, note: string) => {
  const existing = annotationsById.get(id);
  if (!existing) return;
  const updated: PageAnnotation = { ...existing, note };
  annotationsById.set(id, updated);
  syncedAnnotations = syncedAnnotations.map((item) => (item.id === id ? updated : item));
};

const removeLocalAnnotation = (id: string) => {
  annotationsById.delete(id);
  resolvedElements.delete(id);
  resolvedShadowRoots.delete(id);
  syncedAnnotations = syncedAnnotations.filter((item) => item.id !== id);
};

const save = async (note: string) => {
  const { selected, editing, saving, deleting } = registry.get(pickerAtom);
  if (!selected || saving || deleting) return;
  if (editing) {
    const trimmed = note.trim();
    set({ saving: true, error: undefined });
    try {
      const response: { ok?: boolean; message?: string } | undefined = await chrome.runtime.sendMessage({
        type: "update-grab-note",
        request: { id: editing.id, note: trimmed },
      });
      if (!response?.ok) throw new Error(response?.message ?? "The extension did not answer.");
      updateLocalNote(editing.id, trimmed);
      stop();
      registry.set(toastAtom, "Note updated.");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set({ saving: false, error: `Not saved: ${message}` });
      focusNoteTextarea();
    }
    return;
  }
  const snapshot = selected.snapshot ?? snapshotElement(selected.element);
  await saveGrab(snapshot, note, {
    onStart: () => set({ saving: true, error: undefined }),
    onSaved: () => {
      stop();
      registry.set(toastAtom, "Grab saved. Open UI Annotator to copy it.");
    },
    onError: (error) => {
      // Restore the panel with the note as typed, ready to retry.
      set({ saving: false, error });
      focusNoteTextarea();
    },
  });
};

const remove = async () => {
  const { editing, saving, deleting } = registry.get(pickerAtom);
  if (!editing || saving || deleting) return;
  set({ deleting: true, error: undefined });
  try {
    const response: { ok?: boolean; message?: string } | undefined = await chrome.runtime.sendMessage({
      type: "delete-grab",
      request: { id: editing.id },
    });
    if (!response?.ok) throw new Error(response?.message ?? "The extension did not answer.");
    removeLocalAnnotation(editing.id);
    stop();
    registry.set(toastAtom, "Grab deleted.");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    set({ deleting: false, error: `Not deleted: ${message}` });
    focusNoteTextarea();
  }
};

// Stable identity so React calls it only on mount and unmount.
const bindModalDialog = (dialog: HTMLDialogElement | null) => {
  modalDialogEl = dialog;
  if (!dialog) return;
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    cancel();
  });
  if (!dialog.open) dialog.showModal();
};

const noteTabStops = () =>
  Array.from(shadow.querySelectorAll<HTMLElement>("textarea:not([disabled]), button:not([disabled])"));

const cycleNoteFocus = (backwards: boolean) => {
  const stops = noteTabStops();
  if (stops.length === 0) return;
  const current = shadow.activeElement instanceof HTMLElement ? stops.indexOf(shadow.activeElement) : -1;
  const nextIndex =
    current === -1
      ? backwards
        ? stops.length - 1
        : 0
      : (current + (backwards ? -1 : 1) + stops.length) % stops.length;
  stops[nextIndex]?.focus();
};

const activateShadowButton = (button: HTMLButtonElement) => {
  if (button.disabled || !button.isConnected) return;
  if (button.type === "submit" && button.form) {
    button.form.requestSubmit(button);
    return;
  }
  button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, composed: false }));
};

const noteButtonFromEvent = (mouseEvent: MouseEvent): HTMLButtonElement | null => {
  const targetNode =
    mouseEvent.detail === 0
      ? shadow.activeElement
      : shadow.elementFromPoint(mouseEvent.clientX, mouseEvent.clientY);
  return targetNode?.closest<HTMLButtonElement>("button:not([disabled])") ?? null;
};

const handleCaptureEvent = (event: Event, offset: { x: number; y: number }) => {
  const state = registry.get(pickerAtom);
  if (!state.active) return;

  // Stop focus traps (document capture/bubble, window bubble) and dismiss-on-blur handlers.
  if (event.type === "focusin" || event.type === "focusout" || event.type === "blur") {
    stopEvent(event, false);
    return;
  }

  // While saving or deleting, keep underlying overlays open and preserve the draft on Escape.
  if (state.saving || state.deleting) {
    stopEvent(event, event.target !== host);
    return;
  }

  if (state.selected) {
    if (event.type === "keydown") {
      const keyEvent = event as KeyboardEvent;
      if (keyEvent.key === "Escape") {
        stopEvent(event);
        armEscapeKeyUpGuard();
        cancel();
        return;
      }
      if (keyEvent.key === "Tab") {
        stopEvent(event);
        cycleNoteFocus(keyEvent.shiftKey);
        return;
      }
      if (event.target === host) {
        if (keyEvent.key === "Enter" && !keyEvent.shiftKey && shadow.activeElement?.localName === "textarea") {
          stopEvent(event);
          shadow.querySelector("form")?.requestSubmit();
          return;
        }
        // Let native typing and button activation work while blocking page capture-phase shortcuts.
        stopEvent(event, false);
        return;
      }
      stopEvent(event);
      return;
    }
    if (event.type === "pointercancel") {
      if (capturedNotePointer?.pointerId === (event as PointerEvent).pointerId) {
        capturedNotePointer = null;
      }
      stopEvent(event, event.target !== host);
      return;
    }
    if (event.type === "pointerup" && capturedNotePointer?.pointerId === (event as PointerEvent).pointerId) {
      const pointerEvent = event as PointerEvent;
      const button = capturedNotePointer.button;
      capturedNotePointer = null;
      stopEvent(event);
      if (button && !button.disabled && button.isConnected) {
        const under = shadow.elementFromPoint(pointerEvent.clientX, pointerEvent.clientY);
        if (under && button.contains(under)) activateShadowButton(button);
      }
      return;
    }
    if (event.target === host) {
      if (event.type === "pointerdown") {
        const pointerEvent = event as PointerEvent;
        if (preserveAutoPopover(pointerEvent)) {
          const under =
            pointerEvent.button === 0 ? shadow.elementFromPoint(pointerEvent.clientX, pointerEvent.clientY) : null;
          capturedNotePointer = {
            pointerId: pointerEvent.pointerId,
            button: under?.closest<HTMLButtonElement>("button:not([disabled])") ?? null,
          };
        }
      } else if (event.type === "click") {
        const button = noteButtonFromEvent(event as MouseEvent);
        if (button && button.type === "button") {
          // stopImmediatePropagation in window capture halts dispatch before entering the closed
          // shadow root; re-dispatch non-composed so React onClick runs without reaching the page.
          stopEvent(event);
          activateShadowButton(button);
          return;
        }
      }
      // Let native NotePanel controls run while blocking document capture-phase outside-click handlers.
      stopEvent(event, false);
      return;
    }
    if (event.type === "pointerdown") preserveAutoPopover(event as PointerEvent);
    stopEvent(event);
    return;
  }

  switch (event.type) {
    case "pointermove": {
      const pointerEvent = event as PointerEvent;
      stopEvent(event);
      syncFrameListeners();
      pointer = { x: pointerEvent.clientX + offset.x, y: pointerEvent.clientY + offset.y };
      const element = hitTest(pointer.x, pointer.y);
      set({ hovered: element && target(element) });
      return;
    }
    case "pointerdown":
      preserveAutoPopover(event as PointerEvent);
      stopEvent(event);
      return;
    case "click": {
      const mouseEvent = event as MouseEvent;
      stopEvent(event);
      select(hitTest(mouseEvent.clientX + offset.x, mouseEvent.clientY + offset.y));
      return;
    }
    case "wheel": {
      const wheelEvent = event as WheelEvent;
      stopEvent(event);
      scrollFrom(state.hovered?.element ?? findOpenModalDialog(host) ?? undefined, wheelEvent);
      requestAnimationFrame(refresh);
      return;
    }
    case "keydown": {
      const keyEvent = event as KeyboardEvent;
      stopEvent(event);
      if (keyEvent.key === "Escape") {
        armEscapeKeyUpGuard();
        cancel();
        return;
      }
      if ((keyEvent.key === "Enter" || keyEvent.key === " ") && state.hovered) {
        select(state.hovered.element);
        return;
      }
      const from = state.hovered?.element ?? findOpenModalDialog(host) ?? document.body;
      const next = state.hovered ? step(from, keyEvent.key, host) : from;
      if (!next || !keyEvent.key.startsWith("Arrow")) return;
      pointer = undefined;
      next.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      set({ hovered: target(next) });
      return;
    }
    default:
      stopEvent(event);
  }
};

const Overlay = () => {
  const { active, hovered, selected, editing, saving, deleting, error, useModalDialog, frameShields } =
    useAtomValue(pickerAtom);
  const outlines = useAtomValue(outlinesAtom);
  const toast = useAtomValue(toastAtom);
  const busy = saving || deleting;
  const noteOverlay = selected && (
    <>
      {!busy && <Selection rect={selected.visible} />}
      <NotePanel
        key={editing ? `edit:${editing.id}` : "create"}
        name={selected.name}
        size={selected.size}
        mode={editing ? "edit" : "create"}
        initialNote={editing?.note}
        saving={saving}
        deleting={deleting}
        error={error}
        onSave={(note) => void save(note)}
        onDelete={editing ? () => void remove() : undefined}
        onCancel={cancel}
      />
    </>
  );
  return (
    <>
      {!active &&
        outlines.map((outline) => (
          <AnnotationOutline
            key={outline.id}
            id={outline.id}
            rect={outline.rect}
            buttonPos={outline.buttonPos}
            onEdit={editAnnotation}
          />
        ))}
      {active &&
        !selected &&
        !busy &&
        frameShields.map((rect, index) => (
          <div key={index} data-frame-shield {...stylex.props(overlayStyles.frameShield(rect))} />
        ))}
      {active && !selected && <PickerHint />}
      {active && hovered && <Inspect rect={hovered.visible} box={hovered.box} name={hovered.name} size={hovered.size} />}
      {noteOverlay &&
        (useModalDialog ? (
          <dialog ref={bindModalDialog} {...stylex.props(overlayStyles.dialog)}>
            {noteOverlay}
          </dialog>
        ) : (
          noteOverlay
        ))}
      <div role="status" {...stylex.props(overlayStyles.srOnly)}>
        {active && !selected ? (hovered ? hovered.label : activationAnnouncement) : ""}
      </div>
      {toast && !busy && <Toast message={toast} />}
    </>
  );
};

const handleCommand = (
  message: unknown,
  _sender: chrome.runtime.MessageSender,
  respond: (response?: unknown) => void,
): boolean => {
  if (!message || typeof message !== "object" || !("type" in message)) return false;
  const command = message as ContentCommand;
  switch (command.type) {
    case "toggle-picker":
      if (registry.get(pickerAtom).active) cancel();
      else start();
      respond({ ok: true });
      return false;
    case "sync-annotations":
      if (pageUrlKey(location.href) !== command.pageKey) {
        respond({ ok: false, message: "Page changed." });
        return false;
      }
      applySyncAnnotations(command.showOutlines, command.annotations);
      respond({ ok: true });
      return false;
    case "probe-grabs":
      if (pageUrlKey(location.href) !== command.pageKey) {
        respond({ ok: false, message: "Page changed." });
        return false;
      }
      respond({ ok: true, ids: probeGrabs(command.annotations) });
      return false;
    case "open-grab-editor":
      if (pageUrlKey(location.href) !== command.pageKey) {
        respond({ ok: false, message: "Page changed." });
        return false;
      }
      respond(openGrabEditor(command.annotation));
      return false;
    default:
      return false;
  }
};

if (!globalThis.uiAnnotatorInitialized) {
  globalThis.uiAnnotatorInitialized = true;
  const style = document.createElement("style");
  style.textContent = `:host { all: initial; } ${css}`;
  const container = document.createElement("div");
  shadow.append(style, container);
  for (const type of ["focusin", "input", "keyup", "mouseup", "select"] as const) {
    shadow.addEventListener(type, recordShadowFocus);
  }
  document.documentElement.append(host);
  createRoot(container).render(
    <RegistryContext.Provider value={registry}>
      <Overlay />
    </RegistryContext.Provider>,
  );
  registry.subscribe(toastAtom, (message) => {
    if (message) {
      if (!registry.get(pickerAtom).active) {
        const activeModal = findOpenModalDialog(host);
        ensureHostPromoted(
          activeModal instanceof HTMLElement ? activeModal : document.documentElement,
          activeModal !== null,
        );
      }
      setTimeout(() => {
        if (registry.get(toastAtom) === message) registry.set(toastAtom, undefined);
      }, 3000);
    } else if (!registry.get(pickerAtom).active && registry.get(outlinesAtom).length === 0) {
      demoteHost();
    }
  });
  chrome.runtime.onMessage.addListener(handleCommand);
}
