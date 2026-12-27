import { useAtom, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import * as stylex from "@stylexjs/stylex";
import { Option } from "effect";
import { Atom, AsyncResult } from "effect/reactivity";
import { useEffect, useState } from "react";

import { type Grab, pageUrlKey } from "../grab/grab.models.ts";
import { describeElement } from "../grab/grab.prompt.ts";
import { DEFAULT_SETTINGS } from "../settings/settings.models.ts";
import {
  activePageUrlAtom,
  copyAtom,
  grabsAtom,
  openGrabOnPageAtom,
  originFilterAtom,
  pendingDeleteAtom,
  type PopupView,
  removeAtom,
  renderedGrabIdsAtom,
  selectedAtom,
  setShowOutlinesAtom,
  settingsAtom,
  shortcutsAtom,
  startAtom,
  viewAtom,
} from "./popup.atoms.ts";
import { formatCopyStatus } from "./popup.settings.ts";
import { allSites, originOf, siteLabel, sites } from "./popup.sites.ts";
import { SettingsPanel } from "./settings-panel.component.tsx";

const accent = "#2563eb";
const font = 'system-ui, -apple-system, "Segoe UI", sans-serif';
const focusRing = { default: "none", ":focus-visible": `2px solid ${accent}` };

const styles = stylex.create({
  popup: {
    width: "100%",
    minWidth: 0,
    gridTemplateColumns: "minmax(0, 1fr)",
    height: "100vh",
    display: "grid",
    gridTemplateRows: "auto auto auto minmax(0, 1fr) auto",
    font: `13px/18px ${font}`,
    color: "#111827",
    backgroundColor: "white",
  },
  popupSettings: {
    gridTemplateRows: "auto auto minmax(0, 1fr)",
  },
  header: { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "12px 12px 8px" },
  title: { margin: 0, font: `600 15px/20px ${font}` },
  muted: { margin: 0, color: "#4b5563", fontSize: 12 },
  filter: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, padding: "0 12px 8px" },
  filterSettings: {
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: "#e5e7eb",
  },
  site: { display: "flex", gap: 8, alignItems: "center", flex: "1 1 100%", minWidth: 0 },
  tabs: { display: "flex", flex: "1 1 auto", minWidth: 0, gap: 2, padding: 2, borderRadius: 8, backgroundColor: "#f3f4f6" },
  tab: {
    flexGrow: 1,
    padding: "3px 7px",
    borderRadius: 6,
    borderWidth: 0,
    backgroundColor: "transparent",
    color: "#4b5563",
    font: `500 13px/18px ${font}`,
    cursor: "pointer",
    outline: focusRing,
    outlineOffset: 2,
    whiteSpace: "nowrap",
  },
  activeTab: { backgroundColor: "white", color: "#111827", boxShadow: "0 1px 2px rgb(0 0 0 / 0.1)" },
  outlinesControl: { display: "flex", alignItems: "center", gap: 6, flexShrink: 0 },
  outlinesLabel: { font: `500 12px/16px ${font}`, color: "#374151", cursor: "pointer", whiteSpace: "nowrap" },
  switch: {
    position: "relative",
    flexShrink: 0,
    width: 32,
    height: 18,
    padding: 2,
    borderWidth: 0,
    borderRadius: 999,
    backgroundColor: "#6b7280",
    cursor: "pointer",
    outline: focusRing,
    outlineOffset: 2,
    transition: "background-color 120ms ease",
  },
  switchChecked: { backgroundColor: accent },
  switchThumb: {
    display: "block",
    width: 14,
    height: 14,
    borderRadius: "50%",
    backgroundColor: "white",
    boxShadow: "0 1px 2px rgb(0 0 0 / 0.2)",
    transform: "translateX(0)",
    transition: "transform 120ms ease",
  },
  switchThumbChecked: { transform: "translateX(14px)" },
  select: {
    minWidth: 0,
    flex: "1 1 0",
    padding: "4px 6px",
    borderRadius: 6,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "#d1d5db",
    backgroundColor: "white",
    color: "inherit",
    font: `13px/18px ${font}`,
    outline: focusRing,
    outlineOffset: 2,
  },
  toolbar: {
    flexWrap: "wrap",
    display: "flex",
    alignItems: "center",
    gap: 8,
    padding: "8px 12px",
    borderBlockWidth: 1,
    borderBlockStyle: "solid",
    borderBlockColor: "#e5e7eb",
  },
  selection: { flex: "1 1 44px" },
  list: { margin: 0, padding: 0, listStyle: "none", overflowY: "auto" },
  item: {
    display: "grid",
    gridTemplateColumns: "auto minmax(0, 1fr) auto",
    alignItems: "start",
    gap: 10,
    padding: "10px 12px",
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: "#f3f4f6",
  },
  text: { minWidth: 0, display: "grid", gap: 2 },
  line: { margin: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  strong: { fontWeight: 600 },
  note: { margin: 0, overflowWrap: "anywhere" },
  noNote: { color: "#6b7280", fontStyle: "italic" },
  checkbox: { marginTop: 3, width: 16, height: 16, accentColor: accent, outline: focusRing, outlineOffset: 2 },
  button: {
    padding: "5px 10px",
    borderRadius: 6,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "#d1d5db",
    backgroundColor: { default: "white", ":hover": "#f9fafb" },
    color: "inherit",
    font: `500 13px/18px ${font}`,
    cursor: { default: "pointer", ":disabled": "default" },
    opacity: { default: 1, ":disabled": 0.5 },
    outline: focusRing,
    outlineOffset: 2,
    whiteSpace: "nowrap",
  },
  rowActions: { display: "grid", gap: 4, alignContent: "start" },
  rowButton: { padding: "3px 8px", font: `500 12px/16px ${font}` },
  primary: { backgroundColor: { default: accent, ":hover": "#1d4ed8" }, borderColor: accent, color: "white" },
  footer: { overflowWrap: "anywhere", padding: "8px 12px", minHeight: 18 },
  error: { margin: 0, color: "#b91c1c" },
  empty: { overflowY: "auto", margin: 0, padding: 24, textAlign: "center", color: "#4b5563" },
  paragraph: { margin: 0 },
  actions: { display: "flex", gap: 8, justifyContent: "flex-end" },
  dialog: {
    maxWidth: "min(320px, 100% - 56px)",
    padding: 12,
    borderWidth: 0,
    borderRadius: 8,
    boxShadow: "0 10px 30px rgb(0 0 0 / 0.25)",
    font: `13px/18px ${font}`,
    color: "#111827",
    "::backdrop": { backgroundColor: "rgb(17 24 39 / 0.4)" },
  },
  dialogForm: { display: "grid", gap: 8 },
  dialogTitle: { margin: 0, font: `600 14px/20px ${font}` },
});

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? "" : "s"}`;

const failureMessage = <A, E extends { readonly message: string }>(result: AsyncResult.AsyncResult<A, E>) =>
  AsyncResult.isFailure(result)
    ? Option.match(AsyncResult.error(result), {
        onNone: () => "Something went wrong. Try again.",
        onSome: ({ message }) => message,
      })
    : undefined;

const GrabRow = ({
  grab,
  index,
  selected,
  deleting,
  canOpenOnPage,
  onToggle,
  onOpenOnPage,
  onRemove,
}: {
  grab: Grab;
  index: number;
  selected: boolean;
  deleting: boolean;
  canOpenOnPage: boolean;
  onToggle: () => void;
  onOpenOnPage: () => void;
  onRemove: () => void;
}) => {
  const checkboxId = `grab-${grab.id}`;
  const component = grab.react[0]?.name;
  return (
    <li {...stylex.props(styles.item)}>
      <input
        id={checkboxId}
        type="checkbox"
        {...stylex.props(styles.checkbox)}
        checked={selected}
        onChange={onToggle}
      />
      <div {...stylex.props(styles.text)}>
        <label htmlFor={checkboxId} {...stylex.props(styles.line, styles.strong)}>
          {component ? `${component} · ` : ""}
          {describeElement({ ...grab.element, text: undefined })}
        </label>
        <p {...stylex.props(styles.note, !grab.note && styles.noNote)}>{grab.note || "No note"}</p>
        <p {...stylex.props(styles.line, styles.muted)} title={grab.page.url}>
          {grab.page.title || grab.page.url}
        </p>
      </div>
      <div {...stylex.props(styles.rowActions)}>
        {canOpenOnPage && (
          <button
            type="button"
            {...stylex.props(styles.button, styles.rowButton)}
            aria-label={`Edit grab ${index + 1} on page`}
            title="Scroll to element and edit note"
            disabled={deleting}
            onClick={onOpenOnPage}
          >
            Edit
          </button>
        )}
        <button
          type="button"
          {...stylex.props(styles.button, styles.rowButton)}
          aria-label={`Delete grab ${index + 1}`}
          disabled={deleting}
          onClick={onRemove}
        >
          Delete
        </button>
      </div>
    </li>
  );
};

/** A native modal: it traps focus, closes on Esc, and returns focus to the button that opened it. */
const DeleteDialog = ({ count, onConfirm, onClose }: { count: number; onConfirm: () => void; onClose: () => void }) => (
  <dialog
    ref={(dialog) => {
      if (dialog && !dialog.open) dialog.showModal();
    }}
    {...stylex.props(styles.dialog)}
    aria-labelledby="delete-title"
    aria-describedby="delete-help"
    onClose={onClose}
  >
    <form method="dialog" {...stylex.props(styles.dialogForm)}>
      <h2 id="delete-title" {...stylex.props(styles.dialogTitle)}>
        Delete {plural(count, "grab")}?
      </h2>
      <p id="delete-help" {...stylex.props(styles.paragraph)}>
        This permanently removes {count === 1 ? "this grab" : "these grabs"} from this device.
      </p>
      <div {...stylex.props(styles.actions)}>
        {/* oxlint-disable-next-line jsx-a11y/no-autofocus -- deleting can't be undone, so Cancel is the safe default. */}
        <button type="submit" value="cancel" autoFocus {...stylex.props(styles.button)}>
          Cancel
        </button>
        <button type="submit" value="delete" {...stylex.props(styles.button, styles.primary)} onClick={onConfirm}>
          Delete
        </button>
      </div>
    </form>
  </dialog>
);

export const Popup = () => {
  const grabsResult = useAtomValue(grabsAtom);
  const settingsResult = useAtomValue(settingsAtom);
  const renderedGrabIdsResult = useAtomValue(renderedGrabIdsAtom);
  const shortcutsResult = useAtomValue(shortcutsAtom);
  const refreshShortcuts = useAtomRefresh(shortcutsAtom);
  const activeUrl = AsyncResult.getOrElse(useAtomValue(activePageUrlAtom), () => undefined);
  const [originFilter, setOriginFilter] = useAtom(originFilterAtom);
  const [view, setView] = useAtom(viewAtom);
  const [chosen, setChosen] = useAtom(selectedAtom);
  const [copyResult, copy] = useAtom(copyAtom);
  const [copiedFromArchived, setCopiedFromArchived] = useState(false);
  const [removeResult, remove] = useAtom(removeAtom);
  const [pendingDelete, setPendingDelete] = useAtom(pendingDeleteAtom);
  const [startResult, start] = useAtom(startAtom);
  const [setShowOutlinesResult, setShowOutlines] = useAtom(setShowOutlinesAtom);
  const [openGrabResult, openGrab] = useAtom(openGrabOnPageAtom);
  const archivedView = view === "archived";
  const settingsView = view === "settings";
  const showOutlines = AsyncResult.getOrElse(settingsResult, () => DEFAULT_SETTINGS).showOutlines;
  const renderedGrabIds = AsyncResult.getOrElse(
    renderedGrabIdsResult,
    (): ReadonlySet<string> => new Set(),
  );

  useEffect(() => {
    const refreshIfVisible = () => {
      if (document.visibilityState === "visible") refreshShortcuts();
    };
    window.addEventListener("focus", refreshShortcuts);
    document.addEventListener("visibilitychange", refreshIfVisible);
    return () => {
      window.removeEventListener("focus", refreshShortcuts);
      document.removeEventListener("visibilitychange", refreshIfVisible);
    };
  }, [refreshShortcuts]);

  useEffect(() => {
    if (settingsView) refreshShortcuts();
  }, [settingsView, refreshShortcuts]);
  const toggleShortcut = AsyncResult.isSuccess(shortcutsResult)
    ? shortcutsResult.value.find(({ name }) => name === "toggle-selection")?.shortcut
    : undefined;
  // Keep the last good list on screen while the stream updates.
  const grabs = AsyncResult.getOrElse(grabsResult, () => [] as ReadonlyArray<Grab>);
  const activeOrigin = activeUrl ? originOf(activeUrl) : undefined;
  const activeKey = activeUrl !== undefined ? pageUrlKey(activeUrl) : undefined;
  const filter = originFilter ?? activeOrigin ?? allSites;
  const inView = grabs.filter(({ archivedAt }) => (archivedAt !== undefined) === archivedView);
  const savedCount = grabs.filter(({ archivedAt }) => archivedAt === undefined).length;
  const { options, visible } = sites(inView, filter, activeOrigin);
  const activeCount = activeOrigin ? options.find(({ origin }) => origin === activeOrigin)?.count : inView.length;
  const selected = visible.filter(({ id }) => chosen.has(id));
  const allSelected = visible.length > 0 && selected.length === visible.length;
  const copying = copyResult.waiting;
  const deleting = removeResult.waiting;
  const opening = openGrabResult.waiting;
  // Starting one resets another's atom, so these actions never overlap.
  const busy = copying || deleting || opening;
  const copyError = failureMessage(copyResult);
  // A retry clears the last failure while it runs.
  const removeError = deleting ? undefined : failureMessage(removeResult);
  const openGrabError = opening ? undefined : failureMessage(openGrabResult);
  const outlinesError = setShowOutlinesResult.waiting ? undefined : failureMessage(setShowOutlinesResult);
  const error = copyError
    ? `${copyError}. Nothing was copied; your grabs and selection are kept, so you can try again.`
    : removeError
      ? `${removeError}. Try again.`
      : (openGrabError ?? outlinesError ?? failureMessage(startResult) ?? failureMessage(grabsResult));
  const status = deleting
    ? "Deleting…"
    : opening
      ? "Opening grab…"
      : AsyncResult.isSuccess(removeResult)
        ? `Deleted ${plural(removeResult.value, "grab")} from this device.`
        : AsyncResult.isSuccess(copyResult) && !copying
          ? formatCopyStatus(copyResult.value.count, copyResult.value.archived, copiedFromArchived)
          : AsyncResult.isSuccess(openGrabResult)
            ? "Opened grab on page."
            : "";
  // Only one outcome shows at a time; starting an action clears the other's.
  const copyNow = (grabs: ReadonlyArray<Grab>) => {
    setCopiedFromArchived(archivedView || (grabs.length > 0 && grabs.every(({ archivedAt }) => archivedAt !== undefined)));
    start(Atom.Reset);
    remove(Atom.Reset);
    openGrab(Atom.Reset);
    copy(grabs);
  };
  const deleteNow = (ids: ReadonlyArray<string>) => {
    start(Atom.Reset);
    copy(Atom.Reset);
    openGrab(Atom.Reset);
    remove(ids);
  };
  const openGrabNow = (grab: Grab) => {
    start(Atom.Reset);
    copy(Atom.Reset);
    remove(Atom.Reset);
    openGrab(grab);
  };

  const toggle = (id: string) =>
    setChosen((current) => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const selectView = (next: PopupView) => {
    setView(next);
    if (next !== "settings") {
      setChosen(new Set());
    }
  };

  return (
    <main {...stylex.props(styles.popup, settingsView && styles.popupSettings)} aria-busy={busy}>
      <header {...stylex.props(styles.header)}>
        <div>
          <h1 {...stylex.props(styles.title)}>UI Annotator</h1>
          <p {...stylex.props(styles.muted)}>
            {savedCount} saved
            {AsyncResult.isInitial(shortcutsResult)
              ? ""
              : toggleShortcut
                ? ` · ${toggleShortcut} to select`
                : " · No shortcut"}
          </p>
        </div>
        <div {...stylex.props(styles.actions)}>
          <button
            type="button"
            {...stylex.props(styles.button, styles.primary)}
            onClick={() => {
              copy(Atom.Reset);
              remove(Atom.Reset);
              openGrab(Atom.Reset);
              start();
            }}
            disabled={busy || startResult.waiting}
          >
            Select element
          </button>
        </div>
      </header>

      <div {...stylex.props(styles.filter, settingsView && styles.filterSettings)}>
        <div {...stylex.props(styles.tabs)} role="group" aria-label="View">
          {(
            [
              { label: "Saved", value: "saved" },
              { label: "Archived", value: "archived" },
              { label: "Settings", value: "settings" },
            ] as const
          ).map(({ label, value }) => (
            <button
              key={value}
              type="button"
              aria-pressed={view === value}
              {...stylex.props(styles.tab, view === value && styles.activeTab)}
              onClick={() => selectView(value)}
            >
              {label}
            </button>
          ))}
        </div>
        <div {...stylex.props(styles.outlinesControl)}>
          <label htmlFor="show-outlines" {...stylex.props(styles.outlinesLabel)}>
            Outlines
          </label>
          <button
            id="show-outlines"
            type="button"
            role="switch"
            aria-checked={showOutlines}
            {...stylex.props(styles.switch, showOutlines && styles.switchChecked)}
            onClick={() => setShowOutlines(!showOutlines)}
          >
            <span {...stylex.props(styles.switchThumb, showOutlines && styles.switchThumbChecked)} />
          </button>
        </div>
        {!settingsView && (
          <label {...stylex.props(styles.site)}>
            Site
            <select
              id="origin-filter"
              {...stylex.props(styles.select)}
              value={originFilter ?? ""}
              onChange={(event) => setOriginFilter(event.target.value || undefined)}
            >
              <option value="">Follow tab{activeOrigin ? ` · ${siteLabel(activeOrigin)}` : " · All sites"} · {activeCount}</option>
              {options.map(({ origin, count }) => (
                <option key={origin} value={origin}>
                  {siteLabel(origin)} · {count}
                </option>
              ))}
              <option value={allSites}>All sites · {inView.length}</option>
            </select>
          </label>
        )}
      </div>

      {!settingsView && (
        <>
          <div {...stylex.props(styles.toolbar)} role="toolbar" aria-label="Selected grabs">
            <input
              id="select-all"
              type="checkbox"
              {...stylex.props(styles.checkbox)}
              checked={allSelected}
              disabled={visible.length === 0}
              onChange={() => setChosen(new Set(allSelected ? [] : visible.map(({ id }) => id)))}
            />
            <label {...stylex.props(styles.selection)} htmlFor="select-all">{selected.length > 0 ? `${selected.length} selected` : "Select all"}</label>
            <button
              type="button"
              {...stylex.props(styles.button, styles.primary)}
              disabled={selected.length === 0 || busy}
              onClick={() => copyNow(selected)}
            >
              {copying ? "Copying…" : "Copy prompt"}
            </button>
            <button
              type="button"
              {...stylex.props(styles.button)}
              disabled={selected.length === 0 || busy}
              onClick={() => setPendingDelete(selected.map(({ id }) => id))}
            >
              {deleting ? "Deleting…" : "Delete"}
            </button>
          </div>

          {visible.length === 0 ? (
            <p {...stylex.props(styles.empty)}>
              {AsyncResult.isInitial(grabsResult)
                ? "Loading…"
                : inView.length > 0
                  ? "No grabs on this site yet."
                  : archivedView
                    ? "Nothing archived yet. Grabs move here once you copy them."
                    : "No grabs to copy. Select an element on a page to save one here."}
            </p>
          ) : (
            <ul {...stylex.props(styles.list)} aria-label={archivedView ? "Archived grabs" : "Saved grabs"}>
              {visible.map((grab, index) => (
                <GrabRow
                  key={grab.id}
                  grab={grab}
                  index={index}
                  selected={chosen.has(grab.id)}
                  deleting={busy}
                  canOpenOnPage={
                    !archivedView &&
                    grab.archivedAt === undefined &&
                    activeKey !== undefined &&
                    pageUrlKey(grab.page.url) === activeKey &&
                    renderedGrabIds.has(grab.id)
                  }
                  onToggle={() => toggle(grab.id)}
                  onOpenOnPage={() => openGrabNow(grab)}
                  onRemove={() => setPendingDelete([grab.id])}
                />
              ))}
            </ul>
          )}

          <footer {...stylex.props(styles.footer)}>
            {error && <p role="alert" {...stylex.props(styles.error)}>{error}</p>}
            <p role="status" {...stylex.props(styles.muted)}>
              {status}
            </p>
          </footer>
        </>
      )}

      <SettingsPanel active={settingsView} grabs={grabs} />

      {pendingDelete && (
        <DeleteDialog
          count={pendingDelete.length}
          onConfirm={() => deleteNow(pendingDelete)}
          onClose={() => setPendingDelete(undefined)}
        />
      )}
    </main>
  );
};
