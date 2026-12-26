import * as stylex from "@stylexjs/stylex";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Atom, AtomRegistry } from "effect/reactivity";
import { createRoot } from "react-dom/client";

import type { Rect } from "../grab/grab.models.ts";
import {
  accessibleFrameDocuments,
  allFrameElements,
  type BoxModel,
  boxModel,
  deepestAt,
  findOpenAutoPopover,
  findOpenAutoPopovers,
  findOpenModalDialog,
  findOverlayMountBoundary,
  type FrameShield,
  frameViewportOffset,
  geometry,
  inaccessibleFrameShields,
  isDocumentMountable,
  isInsideOpenAutoPopover,
  saveGrab,
  scrollFrom,
  step,
} from "./content.dom.ts";
import { Inspect, NotePanel, overlayStyles, PickerHint, Selection, Toast } from "./overlay.component.tsx";

/*
 * Injected on demand into the top frame by the shortcut or popup. Running the file again in
 * the same page toggles the picker instead of mounting a second one.
 */

type Target = {
  readonly element: Element;
  readonly visible: Rect;
  readonly box: BoxModel;
  readonly name: string;
  readonly size: string;
  readonly label: string;
};
type Picker = {
  readonly active: boolean;
  readonly hovered?: Target | undefined;
  readonly selected?: Target | undefined;
  readonly saving: boolean;
  readonly error?: string | undefined;
  readonly useModalDialog: boolean;
  readonly frameShields: ReadonlyArray<Rect>;
};

declare global {
  // oxlint-disable-next-line no-var -- an isolated-world global marks an existing injection.
  var uiAnnotatorToggle: (() => void) | undefined;
}

// Replaced with the compiled StyleX CSS at build time (vite.content.config.ts).
const css = "__UI_ANNOTATOR_CSS__";

const CAPTURE_EVENTS = [
  "pointermove",
  "pointerdown",
  "pointerup",
  "pointercancel",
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

const off: Picker = { active: false, saving: false, useModalDialog: false, frameShields: [] };
// Kept alive: the controller writes them before React mounts and subscribes.
const pickerAtom = Atom.make<Picker>(off).pipe(Atom.keepAlive);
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
type CapturedNotePointer = { readonly pointerId: number; readonly button: HTMLButtonElement | null };

let pointer: { x: number; y: number } | undefined;
let returnFocus: Element | null = null;
let activeAutoPopover: HTMLElement | null = null;
let modalDialogEl: HTMLDialogElement | null = null;
let capturedNotePointer: CapturedNotePointer | null = null;
let listenersAttached = false;
const frameListeners = new Map<Window, FrameEntry>();
const frameLoadElements = new Set<HTMLIFrameElement | HTMLFrameElement>();
let escapeKeyUpTimer: ReturnType<typeof setTimeout> | undefined;
let savedCursor: { value: string; priority: string } | undefined;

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

const promoteHost = (mountParent: HTMLElement = document.documentElement) => {
  const safeParent = isDocumentMountable(mountParent) ? mountParent : document.documentElement;
  if (host.matches(":popover-open")) host.hidePopover();
  if (host.parentElement !== safeParent) safeParent.append(host);
  // Keep host as popover="manual" so opening it never light-dismisses auto popovers whose
  // programmatic showPopover({ source }) stack order cannot be proven from the DOM.
  host.popover = "manual";
  host.style.display = "block";
  host.showPopover();
};

const demoteHost = () => {
  if (host.matches(":popover-open")) host.hidePopover();
  host.popover = "manual";
  host.style.display = "none";
  if (host.parentElement !== document.documentElement) document.documentElement.append(host);
};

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
const refresh = () => {
  const { active, hovered, selected } = registry.get(pickerAtom);
  if (!active) return;
  // Picking is paused while the note panel is open, so only the selection follows.
  if (selected) {
    clearModalShields();
    return set({ selected: target(selected.element) });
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

const select = (element: Element | undefined) => {
  if (!element) return;
  const candidate = target(element);
  if (candidate.visible.width < 1 || candidate.visible.height < 1) {
    registry.set(toastAtom, "That element has no visible area. Pick another one.");
    return;
  }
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
  promoteHost(mountParent);
  set({ selected: candidate, hovered: undefined, error: undefined, useModalDialog, frameShields: [] });
  requestAnimationFrame(() => shadow.querySelector("textarea")?.focus());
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

const start = () => {
  returnFocus = document.activeElement;
  const hasOpenModal = findOpenModalDialog(host) !== null;
  activeAutoPopover = hasOpenModal ? null : findOpenAutoPopover(host);
  const shields = inaccessibleFrameShields(document, host);
  syncModalShields(shields, hasOpenModal);
  promoteHost();
  setPickerCursor(true);
  attachListeners();
  registry.set(pickerAtom, {
    ...off,
    active: true,
    frameShields: hasOpenModal ? [] : shields.map((shield) => shield.rect),
  });
};

const stop = () => {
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
  registry.set(pickerAtom, off);
  detachListeners();
  if (registry.get(toastAtom)) promoteHost();
  else demoteHost();
};

// A save in flight keeps the draft, so a failure can still offer the note for retry.
const cancel = () => {
  if (!registry.get(pickerAtom).saving) stop();
};

const save = async (note: string) => {
  const { selected, saving } = registry.get(pickerAtom);
  if (!selected || saving) return;
  await saveGrab(selected.element, note, {
    onStart: () => set({ saving: true, error: undefined }),
    onSaved: () => {
      stop();
      registry.set(toastAtom, "Grab saved. Open UI Annotator to copy it.");
    },
    onError: (error) => {
      // Restore the panel with the note as typed, ready to retry.
      set({ saving: false, error });
      requestAnimationFrame(() => shadow.querySelector("textarea")?.focus());
    },
  });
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

const handleCaptureEvent = (event: Event, offset: { x: number; y: number }) => {
  const state = registry.get(pickerAtom);
  if (!state.active) return;

  // Stop focus traps (document capture/bubble, window bubble) and dismiss-on-blur handlers.
  if (event.type === "focusin" || event.type === "focusout" || event.type === "blur") {
    stopEvent(event, false);
    return;
  }

  // While saving, keep underlying overlays open and preserve the draft on Escape.
  if (state.saving) {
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
        if (under && button.contains(under)) button.click();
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
  const { active, hovered, selected, saving, error, useModalDialog, frameShields } = useAtomValue(pickerAtom);
  const toast = useAtomValue(toastAtom);
  const noteOverlay = selected && (
    <>
      {!saving && <Selection rect={selected.visible} />}
      <NotePanel
        name={selected.name}
        size={selected.size}
        saving={saving}
        error={error}
        onSave={(note) => void save(note)}
        onCancel={cancel}
      />
    </>
  );
  return (
    <>
      {active &&
        !selected &&
        !saving &&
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
      {toast && !saving && <Toast message={toast} />}
    </>
  );
};

if (globalThis.uiAnnotatorToggle) globalThis.uiAnnotatorToggle();
else {
  const style = document.createElement("style");
  style.textContent = `:host { all: initial; } ${css}`;
  const container = document.createElement("div");
  shadow.append(style, container);
  document.documentElement.append(host);
  createRoot(container).render(
    <RegistryContext.Provider value={registry}>
      <Overlay />
    </RegistryContext.Provider>,
  );
  registry.subscribe(toastAtom, (message) => {
    if (message) {
      if (!registry.get(pickerAtom).active && (!host.matches(":popover-open") || host.popover !== "manual")) {
        promoteHost();
      }
      setTimeout(() => registry.get(toastAtom) === message && registry.set(toastAtom, undefined), 3000);
    } else if (!registry.get(pickerAtom).active) {
      demoteHost();
    }
  });
  globalThis.uiAnnotatorToggle = () => (registry.get(pickerAtom).active ? cancel() : start());
  start();
}
