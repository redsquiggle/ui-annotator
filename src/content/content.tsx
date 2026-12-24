import * as stylex from "@stylexjs/stylex";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { Atom, AtomRegistry } from "effect/reactivity";
import type { KeyboardEvent, MouseEvent, PointerEvent, WheelEvent } from "react";
import { createRoot } from "react-dom/client";

import type { Rect } from "../grab/grab.models.ts";
import { type BoxModel, boxModel, deepestAt, geometry, saveGrab, scrollFrom, step } from "./content.dom.ts";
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
};

declare global {
  // oxlint-disable-next-line no-var -- an isolated-world global marks an existing injection.
  var uiAnnotatorToggle: (() => void) | undefined;
}

// Replaced with the compiled StyleX CSS at build time (vite.content.config.ts).
const css = "__UI_ANNOTATOR_CSS__";

const off: Picker = { active: false, saving: false };
// Kept alive: the controller writes them before React mounts and subscribes.
const pickerAtom = Atom.make<Picker>(off).pipe(Atom.keepAlive);
const toastAtom = Atom.make<string | undefined>(undefined).pipe(Atom.keepAlive);
const registry = AtomRegistry.make();

const host = document.createElement("ui-annotator");
host.style.cssText = "all: initial; position: fixed; inset: 0 auto auto 0; z-index: 2147483647;";
const shadow = host.attachShadow({ mode: "closed" });
// Keep the page's bubbling listeners (shortcuts, click-outside handlers) from reacting to the overlay.
for (const type of ["keydown", "keyup", "keypress", "click", "pointerdown", "pointerup", "mousedown", "mouseup", "wheel", "input"])
  host.addEventListener(type, (event) => event.stopPropagation());

let pointer: { x: number; y: number } | undefined;
let returnFocus: Element | null = null;

const set = (patch: Partial<Picker>) => registry.set(pickerAtom, { ...registry.get(pickerAtom), ...patch });

// Runs on every pointer move, so it avoids `summarize` and its innerText layout cost.
const target = (element: Element): Target => {
  const visible = geometry(element);
  const name = `${element.localName}${element.id ? `#${element.id}` : ""}${element.classList[0] ? `.${element.classList[0]}` : ""}`;
  const size = `${Math.round(visible.width)} × ${Math.round(visible.height)}`;
  return { element, visible, box: boxModel(element), name, size, label: `${name} · ${size}` };
};

const hitTest = (x: number, y: number) => {
  host.style.pointerEvents = "none";
  const element = deepestAt(x, y);
  host.style.pointerEvents = "";
  return element && element !== host ? element : undefined;
};

// Boxes follow the page after the overlay forwards a scroll.
const refresh = () => {
  const { hovered, selected } = registry.get(pickerAtom);
  // Picking is paused while the note panel is open, so only the selection follows.
  if (selected) return set({ selected: target(selected.element) });
  const under = pointer && hitTest(pointer.x, pointer.y);
  set({ hovered: under ? target(under) : hovered && target(hovered.element) });
};

const select = (element: Element | undefined) => {
  if (!element) return;
  const candidate = target(element);
  if (candidate.visible.width < 1 || candidate.visible.height < 1) {
    registry.set(toastAtom, "That element has no visible area. Pick another one.");
    return;
  }
  set({ selected: candidate, hovered: undefined, error: undefined });
  // autoFocus loses to the layer when selection comes from its own key handler.
  requestAnimationFrame(() => shadow.querySelector("textarea")?.focus());
};

// Stable identity, so React calls it on mount only rather than on every render.
const focusOnMount = (layer: HTMLElement | null) => layer?.focus();
const start = () => {
  returnFocus = document.activeElement;
  registry.set(pickerAtom, { ...off, active: true });
};

const stop = () => {
  registry.set(pickerAtom, off);
  pointer = undefined;
  if (returnFocus instanceof HTMLElement && returnFocus.isConnected) returnFocus.focus();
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

const handlers = {
  pointerMove: (event: PointerEvent) => {
    if (registry.get(pickerAtom).selected) return;
    pointer = { x: event.clientX, y: event.clientY };
    const element = hitTest(event.clientX, event.clientY);
    set({ hovered: element && target(element) });
  },
  // Focus and text selection would otherwise move to the page.
  pointerDown: (event: PointerEvent) => event.preventDefault(),
  click: (event: MouseEvent) => {
    if (!registry.get(pickerAtom).selected) select(hitTest(event.clientX, event.clientY));
  },
  wheel: (event: WheelEvent) => {
    scrollFrom(registry.get(pickerAtom).hovered?.element, event.nativeEvent);
    requestAnimationFrame(refresh);
  },
  keyDown: (event: KeyboardEvent) => {
    const { hovered, selected } = registry.get(pickerAtom);
    // Esc exits from anywhere, including the layer when focus leaves the note panel.
    if (event.key === "Escape") return cancel();
    if (selected) return;
    if ((event.key === "Enter" || event.key === " ") && hovered) {
      event.preventDefault();
      return select(hovered.element);
    }
    const from = hovered?.element ?? document.body;
    const next = hovered ? step(from, event.key, host) : from;
    if (!next || !event.key.startsWith("Arrow")) return;
    event.preventDefault();
    pointer = undefined;
    next.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    set({ hovered: target(next) });
  },
};

const Overlay = () => {
  const { active, hovered, selected, saving, error } = useAtomValue(pickerAtom);
  const toast = useAtomValue(toastAtom);
  return (
    <>
      {active && !saving && (
        <div
          data-layer
          ref={focusOnMount}
          tabIndex={0}
          role="application"
          aria-label="Element picker. Arrow keys move, Enter selects, Escape exits."
          {...stylex.props(overlayStyles.layer, selected && overlayStyles.idle)}
          onPointerMove={handlers.pointerMove}
          onPointerDown={handlers.pointerDown}
          onClick={handlers.click}
          onWheel={handlers.wheel}
          onKeyDown={handlers.keyDown}
        />
      )}
      {active && !selected && <PickerHint />}
      {active && hovered && <Inspect rect={hovered.visible} box={hovered.box} name={hovered.name} size={hovered.size} />}
      {selected && !saving && <Selection rect={selected.visible} />}
      {selected && (
        <NotePanel
          name={selected.name}
          size={selected.size}
          saving={saving}
          error={error}
          onSave={(note) => void save(note)}
          onCancel={cancel}
        />
      )}
      <div role="status" {...stylex.props(overlayStyles.srOnly)}>
        {active && hovered && !selected ? hovered.label : ""}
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
    if (message) setTimeout(() => registry.get(toastAtom) === message && registry.set(toastAtom, undefined), 3000);
  });
  globalThis.uiAnnotatorToggle = () => (registry.get(pickerAtom).active ? cancel() : start());
  start();
}
