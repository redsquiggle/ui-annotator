import * as stylex from "@stylexjs/stylex";
import type { SubmitEvent, KeyboardEvent } from "react";

import "./overlay.css";

import type { Rect } from "../grab/grab.models.ts";
import type { BoxModel, Edges } from "./content.dom.ts";

const verdigris = "oklch(48% 0.07 188)";
const verdigrisHover = "oklch(41% 0.08 188)";
const verdigrisOutline = "oklch(48% 0.07 188 / 0.78)";
const danger = "#b91c1c";
const dangerBorder = "#fca5a5";
const dangerHover = "#fef2f2";
const accent = "#2563eb";
const editButtonSize = 24;
const editEdgeMargin = 4;
const editButtonGap = 4;
const editButtonStep = editButtonSize + editButtonGap;

export type EditButtonPosition = { readonly x: number; readonly y: number };

const clamp = (value: number, min: number, max: number) =>
  Math.min(Math.max(value, min), Math.max(min, max));

export const editButtonPosition = (
  rect: Rect,
  viewport: { readonly width: number; readonly height: number },
): EditButtonPosition => ({
  x: clamp(
    rect.x + rect.width + 3 - editButtonSize / 2,
    editEdgeMargin,
    viewport.width - editButtonSize - editEdgeMargin,
  ),
  y: clamp(
    rect.y - 3 - editButtonSize / 2,
    editEdgeMargin,
    viewport.height - editButtonSize - editEdgeMargin,
  ),
});

const buttonsCollide = (a: EditButtonPosition, b: EditButtonPosition) =>
  Math.abs(a.x - b.x) < editButtonSize + 2 && Math.abs(a.y - b.y) < editButtonSize + 2;

/** Places each outline's edit button near its top-right corner, offsetting colliding buttons inside the viewport. */
export const resolveEditButtonPositions = (
  rects: ReadonlyArray<Rect>,
  viewport: { readonly width: number; readonly height: number },
): Array<EditButtonPosition> => {
  const placed: Array<EditButtonPosition> = [];
  const maxX = Math.max(editEdgeMargin, viewport.width - editButtonSize - editEdgeMargin);
  const maxY = Math.max(editEdgeMargin, viewport.height - editButtonSize - editEdgeMargin);

  for (const rect of rects) {
    const ideal = editButtonPosition(rect, viewport);
    let chosen: EditButtonPosition | undefined;
    if (!placed.some((other) => buttonsCollide(ideal, other))) {
      chosen = ideal;
    } else {
      for (let row = 0; row < 20 && !chosen; row += 1) {
        const y = clamp(ideal.y + row * editButtonStep, editEdgeMargin, maxY);
        const startX = row === 0 ? ideal.x - editButtonStep : maxX;
        for (let x = startX; x >= editEdgeMargin; x -= editButtonStep) {
          const candidate = { x: clamp(x, editEdgeMargin, maxX), y };
          if (!placed.some((other) => buttonsCollide(candidate, other))) {
            chosen = candidate;
            break;
          }
        }
        if (!chosen && row === 0) {
          for (let x = ideal.x + editButtonStep; x <= maxX; x += editButtonStep) {
            const candidate = { x, y };
            if (!placed.some((other) => buttonsCollide(candidate, other))) {
              chosen = candidate;
              break;
            }
          }
        }
      }
      chosen ??= ideal;
    }
    placed.push(chosen);
  }
  return placed;
};
const font = 'system-ui, -apple-system, "Segoe UI", sans-serif';
// The tooltip and note panel follow these boxes with CSS anchor positioning. Each tries below or
// above, then the other side, and finally pins itself inside the viewport (overlay.css).
const hoveredAnchor = "--ui-annotator-hovered";
const selectedAnchor = "--ui-annotator-selected";
const fallbacks = "flip-block, flip-inline, flip-block flip-inline, --ui-annotator-inside";

// Chrome DevTools' inspect colours, as in ddd-hex-effect's Storybook picker.
const inspect = {
  content: "rgb(111 168 220 / 0.66)",
  padding: "rgb(147 196 125 / 0.55)",
  border: "rgb(255 229 153 / 0.66)",
  margin: "rgb(246 178 107 / 0.66)",
  name: "#881280",
  size: "#777",
};
const px = (edges: Edges) => edges.map((width) => `${width}px`).join(" ");

/** Shared with the content script's cross-origin frame shields, modal dialog wrapper, and live region. */
export const overlayStyles = stylex.create({
  frameShield: (rect: Rect) => ({
    position: "fixed",
    left: rect.x,
    top: rect.y,
    width: rect.width,
    height: rect.height,
    cursor: "crosshair",
    pointerEvents: "auto",
  }),
  dialog: {
    position: "fixed",
    inset: 0,
    width: "100vw",
    height: "100vh",
    maxWidth: "none",
    maxHeight: "none",
    margin: 0,
    padding: 0,
    border: 0,
    backgroundColor: "transparent",
    overflow: "visible",
    pointerEvents: "none",
  },
  srOnly: { position: "absolute", width: 1, height: 1, overflow: "hidden", clipPath: "inset(50%)" },
});

const styles = stylex.create({
  // The margin box; it holds the border ring, which holds the padding ring around the content.
  inspect: (outer: Rect, widths: string) => ({
    position: "fixed",
    left: outer.x,
    top: outer.y,
    width: outer.width,
    height: outer.height,
    pointerEvents: "none",
    boxSizing: "border-box",
    borderStyle: "solid",
    borderColor: inspect.margin,
    borderWidth: widths,
    anchorName: hoveredAnchor,
  }),
  ring: (color: string, widths: string) => ({
    height: "100%",
    boxSizing: "border-box",
    borderStyle: "solid",
    borderColor: color,
    borderWidth: widths,
  }),
  content: { backgroundColor: inspect.content },
  // A quiet verdigris outline with a halo, as in ddd-hex-effect.
  selection: (rect: Rect) => ({
    position: "fixed",
    left: rect.x - 4,
    top: rect.y - 4,
    width: rect.width + 8,
    height: rect.height + 8,
    pointerEvents: "none",
    boxSizing: "border-box",
    borderWidth: 2,
    borderStyle: "solid",
    borderColor: verdigris,
    borderRadius: 8,
    boxShadow: "0 0 0 4px oklch(80% 0.05 188 / 0.35)",
    anchorName: selectedAnchor,
  }),
  // Quieter persistent outline for saved grabs while browsing the page.
  annotationOutline: (rect: Rect) => ({
    position: "fixed",
    left: rect.x - 3,
    top: rect.y - 3,
    width: rect.width + 6,
    height: rect.height + 6,
    pointerEvents: "none",
    boxSizing: "border-box",
    borderWidth: 2,
    borderStyle: "solid",
    borderColor: verdigrisOutline,
    borderRadius: 6,
    boxShadow: "0 0 0 1px oklch(100% 0 0 / 0.75)",
  }),
  annotationEditButton: (rect: Rect, buttonPos?: EditButtonPosition) => ({
    position: "fixed",
    left: buttonPos
      ? `${buttonPos.x}px`
      : `clamp(${editEdgeMargin}px, ${rect.x + rect.width + 3 - editButtonSize / 2}px, calc(100vw - ${editButtonSize + editEdgeMargin}px))`,
    top: buttonPos
      ? `${buttonPos.y}px`
      : `clamp(${editEdgeMargin}px, ${rect.y - 3 - editButtonSize / 2}px, calc(100vh - ${editButtonSize + editEdgeMargin}px))`,
    width: editButtonSize,
    height: editButtonSize,
    padding: 0,
    display: "grid",
    placeItems: "center",
    pointerEvents: "auto",
    boxSizing: "border-box",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "oklch(100% 0 0 / 0.85)",
    borderRadius: 999,
    backgroundColor: { default: verdigris, ":hover": verdigrisHover },
    color: "white",
    boxShadow: "0 1px 4px rgb(0 0 0 / 0.28)",
    cursor: "pointer",
    outline: { default: "none", ":focus-visible": `2px solid ${accent}` },
    outlineOffset: 2,
  }),
  tooltip: {
    position: "fixed",
    positionAnchor: hoveredAnchor,
    positionArea: "block-start span-inline-end",
    positionTryFallbacks: fallbacks,
    marginBlock: 6,
    maxWidth: 316,
    pointerEvents: "none",
    padding: "5px 8px",
    borderRadius: 3,
    backgroundColor: "#fff",
    boxShadow: "0 1px 4px rgb(0 0 0 / 0.3)",
    font: `12px/16px ${font}`,
    display: "flex",
    whiteSpace: "nowrap",
  },
  tooltipName: { color: inspect.name, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis" },
  tooltipSize: { color: inspect.size, marginLeft: 12, flexShrink: 0 },
  hint: {
    position: "fixed",
    whiteSpace: "nowrap",
    maxWidth: "calc(100vw - 16px)",
    boxSizing: "border-box",
    overflow: "hidden",
    textOverflow: "ellipsis",
    top: 12,
    left: "50%",
    transform: "translateX(-50%)",
    pointerEvents: "none",
    padding: "6px 12px",
    borderRadius: 999,
    backgroundColor: "rgba(17, 24, 39, 0.92)",
    color: "white",
    font: `13px/18px ${font}`,
  },
  panel: {
    position: "fixed",
    positionAnchor: selectedAnchor,
    positionArea: "block-end span-inline-end",
    positionTryFallbacks: fallbacks,
    margin: 8,
    width: "min(320px, 100vw - 16px)",
    // Short or zoomed windows, or a textarea dragged taller, scroll inside the panel instead.
    maxHeight: "calc(100vh - 16px)",
    overflowY: "auto",
    boxSizing: "border-box",
    padding: 12,
    display: "grid",
    gap: 8,
    pointerEvents: "auto",
    borderRadius: 8,
    backgroundColor: "white",
    color: "#111827",
    boxShadow: "0 10px 30px rgba(0, 0, 0, 0.25)",
    font: `13px/18px ${font}`,
  },
  hidden: { display: "none" },
  heading: { display: "flex", minWidth: 0, margin: 0, font: `600 13px/18px ${font}`, whiteSpace: "nowrap" },
  // The name gives way first; the size always shows.
  headingName: { overflow: "hidden", textOverflow: "ellipsis" },
  headingSize: { flexShrink: 0 },
  textarea: {
    boxSizing: "border-box",
    width: "100%",
    minHeight: 64,
    resize: "vertical",
    padding: 8,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "#9ca3af",
    borderRadius: 6,
    font: `13px/18px ${font}`,
    color: "inherit",
    backgroundColor: "white",
    outline: { default: "none", ":focus-visible": `2px solid ${accent}` },
    outlineOffset: 1,
  },
  error: { margin: 0, color: "#b91c1c" },
  actions: { display: "flex", alignItems: "center", gap: 8, justifyContent: "flex-end" },
  button: {
    padding: "6px 12px",
    borderRadius: 6,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "#9ca3af",
    backgroundColor: "white",
    color: "#111827",
    font: `500 13px/18px ${font}`,
    cursor: "pointer",
    outline: { default: "none", ":focus-visible": `2px solid ${accent}` },
    outlineOffset: 2,
  },
  primary: { backgroundColor: accent, borderColor: accent, color: "white" },
  danger: {
    marginRight: "auto",
    color: danger,
    borderColor: dangerBorder,
    backgroundColor: { default: "white", ":hover": dangerHover },
    outline: { default: "none", ":focus-visible": `2px solid ${danger}` },
  },
  toast: {
    position: "fixed",
    bottom: 16,
    right: 16,
    padding: "8px 12px",
    borderRadius: 8,
    backgroundColor: "rgba(17, 24, 39, 0.92)",
    color: "white",
    font: `13px/18px ${font}`,
  },
});

/** Hover mirrors DevTools' box model and tooltip. */
export const Inspect = ({ rect, box, name, size }: { rect: Rect; box: BoxModel; name: string; size: string }) => {
  const outer = {
    x: rect.x - box.margin[3],
    y: rect.y - box.margin[0],
    width: rect.width + box.margin[1] + box.margin[3],
    height: rect.height + box.margin[0] + box.margin[2],
  };
  return (
    <>
      <div {...stylex.props(styles.inspect(outer, px(box.margin)))}>
        <div {...stylex.props(styles.ring(inspect.border, px(box.border)))}>
          <div {...stylex.props(styles.ring(inspect.padding, px(box.padding)), styles.content)} />
        </div>
      </div>
      <div {...stylex.props(styles.tooltip)}>
        <span {...stylex.props(styles.tooltipName)}>{name}</span>
        <span {...stylex.props(styles.tooltipSize)}>{size}</span>
      </div>
    </>
  );
};

export const Selection = ({ rect }: { rect: Rect }) => <div {...stylex.props(styles.selection(rect))} />;

export const AnnotationOutline = ({
  id,
  rect,
  buttonPos,
  onEdit,
}: {
  readonly id: string;
  readonly rect: Rect;
  readonly buttonPos?: EditButtonPosition | undefined;
  readonly onEdit: (id: string) => void;
}) => (
  <>
    <div data-annotation-outline={id} {...stylex.props(styles.annotationOutline(rect))} />
    <button
      type="button"
      data-annotation-edit={id}
      aria-label="Edit annotation"
      title="Edit annotation"
      {...stylex.props(styles.annotationEditButton(rect, buttonPos))}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        onEdit(id);
      }}
    >
      <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M11.6 2.1a1.5 1.5 0 0 1 2.1 2.1l-8.1 8.1-3 .7.7-3 8.3-7.9Z"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    </button>
  </>
);

export const PickerHint = () => (
  <div {...stylex.props(styles.hint)}>Click an element, or use arrow keys and Enter. Esc exits.</div>
);

export const Toast = ({ message }: { message: string }) => (
  <div role="status" {...stylex.props(message ? styles.toast : overlayStyles.srOnly)}>{message}</div>
);

export type NotePanelProps = {
  readonly name: string;
  readonly size: string;
  /** Keep the form mounted but hidden during saving or deleting, so a failure preserves the draft. */
  readonly saving: boolean;
  readonly deleting?: boolean | undefined;
  readonly error?: string | undefined;
  readonly mode?: "create" | "edit" | undefined;
  readonly initialNote?: string | undefined;
  readonly onSave: (note: string) => void;
  readonly onDelete?: (() => void) | undefined;
  readonly onCancel: () => void;
};

export const NotePanel = ({
  name,
  size,
  saving,
  deleting = false,
  error,
  mode = "create",
  initialNote,
  onSave,
  onDelete,
  onCancel,
}: NotePanelProps) => {
  const isEdit = mode === "edit";
  const busy = saving || deleting;
  const submit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!busy) onSave(String(new FormData(event.currentTarget).get("note") ?? ""));
  };
  const keys = (event: KeyboardEvent<HTMLFormElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      onCancel();
    }
    if (event.key === "Enter" && !event.shiftKey && event.target instanceof HTMLTextAreaElement) {
      event.preventDefault();
      event.currentTarget.requestSubmit();
    }
  };

  return (
    <>
      <form
        {...stylex.props(styles.panel, busy && styles.hidden)}
        aria-label={isEdit ? "Edit this grab's note" : "Add a note to this grab"}
        aria-busy={busy}
        onSubmit={submit}
        onKeyDown={keys}
      >
        <p {...stylex.props(styles.heading)} title={`${name} · ${size}`}>
          <span {...stylex.props(styles.headingName)}>{name}</span>
          <span {...stylex.props(styles.headingSize)}>&nbsp;· {size}</span>
        </p>
        <textarea
          {...stylex.props(styles.textarea)}
          name="note"
          aria-label="Note (optional)"
          placeholder="Optional note, e.g. “make this button smaller”"
          defaultValue={initialNote ?? ""}
          maxLength={2000}
          // The note was sent with the save; edits now would be silently dropped.
          readOnly={busy}
          // oxlint-disable-next-line jsx-a11y/no-autofocus -- the panel opens from an explicit selection; typing is the next step.
          autoFocus
        />
        {error && (
          <p role="alert" {...stylex.props(styles.error)}>
            {error}
          </p>
        )}
        <div {...stylex.props(styles.actions)}>
          {isEdit && onDelete && (
            <button
              type="button"
              {...stylex.props(styles.button, styles.danger)}
              disabled={busy}
              onClick={onDelete}
            >
              Delete
            </button>
          )}
          <button type="submit" {...stylex.props(styles.button, styles.primary)} disabled={busy}>
            Save
          </button>
        </div>
      </form>
      {/* Keep the live region mounted outside the hidden form to announce progress. */}
      <Toast message={deleting ? "Deleting grab…" : saving ? "Saving grab…" : ""} />
    </>
  );
};
