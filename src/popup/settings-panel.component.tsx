import { useAtom, useAtomValue } from "@effect/atom-react";
import * as stylex from "@stylexjs/stylex";
import { Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { type CSSProperties, type RefObject, useEffect, useRef, useState } from "react";

import type { Grab } from "../grab/grab.models.ts";
import {
  DEFAULT_ITEM_TEMPLATE,
  DEFAULT_SETTINGS,
  DEFAULT_WRAPPER_TEMPLATE,
  ITEM_VARIABLES,
  type Settings,
  SHORTCUT_URL,
  type ShortcutCommand,
  validateTemplate,
  WRAPPER_VARIABLES,
} from "../settings/settings.models.ts";
import { openShortcutsAtom, saveSettingsAtom, settingsAtom, shortcutsAtom } from "./popup.atoms.ts";
import { fallbackPreviewGrab, renderTemplatePreview, splitShortcut } from "./popup.settings.ts";

const accent = "#2563eb";
const font = 'system-ui, -apple-system, "Segoe UI", sans-serif';
const mono = 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace';
const focusRing = { default: "none", ":focus-visible": `2px solid ${accent}` };

const fieldSizingStyle = { fieldSizing: "content" } as CSSProperties;

const styles = stylex.create({
  scroll: {
    gridRow: "3 / 4",
    minHeight: 0,
    overflowY: "auto",
    overflowX: "hidden",
  },
  section: {
    display: "grid",
    gap: 10,
    padding: "14px 12px",
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: "#e5e7eb",
  },
  lastSection: {
    borderBottomWidth: 0,
  },
  sectionHeader: {
    display: "flex",
    alignItems: "baseline",
    justifyContent: "space-between",
    gap: 8,
  },
  sectionHeadingGroup: {
    display: "grid",
    gap: 2,
  },
  sectionTitle: {
    margin: 0,
    font: `600 14px/20px ${font}`,
    color: "#111827",
  },
  status: {
    margin: 0,
    font: `400 12px/16px ${font}`,
    color: "#4b5563",
  },
  linkButton: {
    flexShrink: 0,
    padding: "2px 4px",
    margin: "-2px -4px",
    borderWidth: 0,
    borderRadius: 4,
    backgroundColor: "transparent",
    color: { default: accent, ":hover": "#1d4ed8" },
    font: `500 12px/16px ${font}`,
    cursor: "pointer",
    outline: focusRing,
    outlineOffset: 2,
    whiteSpace: "nowrap",
  },
  field: {
    display: "grid",
    gap: 6,
    minWidth: 0,
  },
  fieldHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  label: {
    font: `600 13px/18px ${font}`,
    color: "#111827",
  },
  variablesPanel: {
    display: "grid",
    gap: 6,
    paddingBottom: 2,
  },
  helper: {
    margin: 0,
    font: `400 12px/16px ${font}`,
    color: "#4b5563",
  },
  tokenList: {
    display: "flex",
    flexWrap: "wrap",
    gap: 6,
  },
  token: {
    padding: "3px 8px",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "#bfdbfe",
    borderRadius: 5,
    backgroundColor: { default: "#eff6ff", ":hover": "#dbeafe" },
    color: "#1d4ed8",
    font: `500 12px/16px ${mono}`,
    cursor: "pointer",
    outline: focusRing,
    outlineOffset: 1,
  },
  textarea: {
    width: "100%",
    boxSizing: "border-box",
    minHeight: 68,
    maxHeight: 340,
    resize: "vertical",
    padding: "8px 10px",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "#d1d5db",
    borderRadius: 6,
    backgroundColor: "white",
    color: "#111827",
    font: `400 12px/17px ${mono}`,
    outline: focusRing,
    outlineOffset: 1,
  },
  textareaInvalid: {
    borderColor: "#dc2626",
  },
  error: {
    margin: 0,
    font: `400 12px/16px ${font}`,
    color: "#b91c1c",
    overflowWrap: "anywhere",
  },
  previewMeta: {
    font: `400 12px/16px ${font}`,
    color: "#4b5563",
    whiteSpace: "nowrap",
  },
  preview: {
    margin: 0,
    padding: "10px",
    borderRadius: 6,
    backgroundColor: "#f3f4f6",
    color: "#111827",
    font: `400 12px/17px ${mono}`,
    whiteSpace: "pre-wrap",
    overflowWrap: "anywhere",
  },
  previewMuted: {
    color: "#4b5563",
  },
  switchRow: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  switchText: {
    display: "grid",
    gap: 2,
    minWidth: 0,
  },
  switchLabel: {
    font: `500 13px/18px ${font}`,
    color: "#111827",
    cursor: "pointer",
  },
  switch: {
    position: "relative",
    flexShrink: 0,
    width: 38,
    height: 22,
    padding: 2,
    borderWidth: 0,
    borderRadius: 999,
    backgroundColor: "#6b7280",
    cursor: "pointer",
    outline: focusRing,
    outlineOffset: 2,
    transition: "background-color 120ms ease",
  },
  switchChecked: {
    backgroundColor: accent,
  },
  switchThumb: {
    display: "block",
    width: 18,
    height: 18,
    borderRadius: "50%",
    backgroundColor: "white",
    boxShadow: "0 1px 2px rgb(0 0 0 / 0.2)",
    transform: "translateX(0)",
    transition: "transform 120ms ease",
  },
  switchThumbChecked: {
    transform: "translateX(16px)",
  },
  shortcutHelp: {
    margin: 0,
    font: `400 12px/16px ${font}`,
    color: "#4b5563",
    overflowWrap: "anywhere",
  },
  inlineCode: {
    fontFamily: mono,
    fontSize: 12,
    color: "#111827",
  },
  shortcutList: {
    display: "grid",
    gap: 8,
    margin: 0,
    padding: 0,
    listStyle: "none",
  },
  shortcutRow: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    minHeight: 24,
  },
  shortcutLabel: {
    font: `400 13px/18px ${font}`,
    color: "#111827",
  },
  keycap: {
    display: "inline-flex",
    alignItems: "center",
    gap: 4,
    padding: "2px 6px",
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: "#d1d5db",
    borderRadius: 5,
    backgroundColor: "#f9fafb",
    boxShadow: "0 1px 0 #e5e7eb",
    color: "#111827",
    font: `500 12px/16px ${mono}`,
    whiteSpace: "nowrap",
  },
  unassigned: {
    font: `400 12px/16px ${font}`,
    color: "#6b7280",
    whiteSpace: "nowrap",
  },
});

const shortcutLabels: Record<ShortcutCommand["name"], string> = {
  "toggle-selection": "Select element",
  "copy-all": "Copy all",
};

const defaultShortcutRows: ReadonlyArray<ShortcutCommand> = [
  { name: "toggle-selection", description: "Select an element to grab", shortcut: undefined },
  { name: "copy-all", description: "Copy a prompt for this site's saved grabs", shortcut: undefined },
];

const insertVariableAtCursor = (
  textarea: HTMLTextAreaElement | null,
  token: string,
  currentValue: string,
  onChange: (nextValue: string) => void,
) => {
  const snippet = `{{${token}}}`;
  if (!textarea) {
    onChange(`${currentValue}${snippet}`);
    return;
  }
  const start = textarea.selectionStart ?? currentValue.length;
  const end = textarea.selectionEnd ?? start;
  textarea.focus();
  textarea.setRangeText(snippet, start, end, "end");
  const nextValue = textarea.value;
  const caret = start + snippet.length;
  onChange(nextValue);
  queueMicrotask(() => {
    textarea.setSelectionRange(caret, caret);
  });
};

const failureMessage = <A, E extends { readonly message: string }>(result: AsyncResult.AsyncResult<A, E>) =>
  AsyncResult.isFailure(result)
    ? Option.match(AsyncResult.error(result), {
        onNone: () => "Something went wrong. Try again.",
        onSome: ({ message }) => message,
      })
    : undefined;

const ShortcutHelpText = ({ message }: { message: string }) => {
  const index = message.indexOf(SHORTCUT_URL);
  if (index === -1) return <p {...stylex.props(styles.shortcutHelp)}>{message}</p>;
  const before = message.slice(0, index);
  const after = message.slice(index + SHORTCUT_URL.length);
  return (
    <p {...stylex.props(styles.shortcutHelp)}>
      {before}
      <code {...stylex.props(styles.inlineCode)}>{SHORTCUT_URL}</code>
      {after}
    </p>
  );
};

type TemplateFieldProps = {
  id: string;
  label: string;
  value: string;
  error: string | undefined;
  variables: ReadonlyArray<string>;
  variablesHelp: string;
  variablesOpen: boolean;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  onToggleVariables: () => void;
  onChange: (nextValue: string) => void;
};

const TemplateField = ({
  id,
  label,
  value,
  error,
  variables,
  variablesHelp,
  variablesOpen,
  textareaRef,
  onToggleVariables,
  onChange,
}: TemplateFieldProps) => {
  const errorId = `${id}-error`;
  const variablesId = `${id}-variables`;
  return (
    <div {...stylex.props(styles.field)}>
      <div {...stylex.props(styles.fieldHeader)}>
        <label htmlFor={id} {...stylex.props(styles.label)}>
          {label}
        </label>
        <button
          type="button"
          aria-expanded={variablesOpen}
          aria-controls={variablesId}
          {...stylex.props(styles.linkButton)}
          onClick={onToggleVariables}
        >
          Variables {variablesOpen ? "▴" : "▾"}
        </button>
      </div>
      {variablesOpen && (
        <div id={variablesId} {...stylex.props(styles.variablesPanel)}>
          <p {...stylex.props(styles.helper)}>{variablesHelp}</p>
          <div {...stylex.props(styles.tokenList)}>
            {variables.map((token) => (
              <button
                key={token}
                type="button"
                {...stylex.props(styles.token)}
                onClick={() => insertVariableAtCursor(textareaRef.current, token, value, onChange)}
              >
                {`{{${token}}}`}
              </button>
            ))}
          </div>
        </div>
      )}
      <textarea
        ref={textareaRef}
        id={id}
        value={value}
        spellCheck={false}
        style={fieldSizingStyle}
        aria-invalid={error !== undefined ? true : undefined}
        aria-describedby={error !== undefined ? errorId : undefined}
        {...stylex.props(styles.textarea, error !== undefined && styles.textareaInvalid)}
        onChange={(event) => onChange(event.currentTarget.value)}
      />
      {error !== undefined && (
        <p id={errorId} role="alert" {...stylex.props(styles.error)}>
          {error}. Auto-save paused. Copy uses the last saved templates.
        </p>
      )}
    </div>
  );
};

export const SettingsPanel = ({
  active,
  grabs,
}: {
  active: boolean;
  grabs: ReadonlyArray<Grab>;
}) => {
  const settingsResult = useAtomValue(settingsAtom);
  const shortcutsResult = useAtomValue(shortcutsAtom);
  const [saveResult, saveSettings] = useAtom(saveSettingsAtom);
  const [openShortcutsResult, openShortcuts] = useAtom(openShortcutsAtom);

  const loaded = AsyncResult.isSuccess(settingsResult) ? settingsResult.value : undefined;
  const shortcuts = AsyncResult.isSuccess(shortcutsResult) ? shortcutsResult.value : defaultShortcutRows;

  const [hydrated, setHydrated] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [lastValid, setLastValid] = useState<Settings>(DEFAULT_SETTINGS);
  const [draft, setDraft] = useState({
    wrapperTemplate: DEFAULT_SETTINGS.wrapperTemplate,
    itemTemplate: DEFAULT_SETTINGS.itemTemplate,
  });
  const [archiveOnCopy, setArchiveOnCopy] = useState(DEFAULT_SETTINGS.archiveOnCopy);
  const [openVariables, setOpenVariables] = useState<{ wrapper: boolean; item: boolean }>({
    wrapper: false,
    item: false,
  });

  const wrapperRef = useRef<HTMLTextAreaElement | null>(null);
  const itemRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    if (!loaded || dirty) return;
    setHydrated(true);
    setLastValid(loaded);
    setDraft({
      wrapperTemplate: loaded.wrapperTemplate,
      itemTemplate: loaded.itemTemplate,
    });
    setArchiveOnCopy(loaded.archiveOnCopy);
  }, [loaded, dirty]);

  const wrapperError = validateTemplate(draft.wrapperTemplate);
  const itemError = validateTemplate(draft.itemTemplate);
  const hasInvalidTemplate = wrapperError !== undefined || itemError !== undefined;

  const updateTemplates = (nextDraft: { wrapperTemplate: string; itemTemplate: string }) => {
    setDirty(true);
    setDraft(nextDraft);
    const nextWrapperError = validateTemplate(nextDraft.wrapperTemplate);
    const nextItemError = validateTemplate(nextDraft.itemTemplate);
    if (nextWrapperError === undefined && nextItemError === undefined) {
      const nextSettings: Settings = {
        ...lastValid,
        wrapperTemplate: nextDraft.wrapperTemplate,
        itemTemplate: nextDraft.itemTemplate,
      };
      setLastValid(nextSettings);
      saveSettings(nextSettings);
    }
  };

  const resetTemplates = () => {
    const nextTemplates = {
      wrapperTemplate: DEFAULT_WRAPPER_TEMPLATE,
      itemTemplate: DEFAULT_ITEM_TEMPLATE,
    };
    const nextSettings: Settings = {
      ...lastValid,
      ...nextTemplates,
    };
    setDirty(true);
    setDraft(nextTemplates);
    setLastValid(nextSettings);
    saveSettings(nextSettings);
  };

  const toggleArchiveOnCopy = () => {
    const nextArchive = !archiveOnCopy;
    const nextSettings: Settings = {
      ...lastValid,
      archiveOnCopy: nextArchive,
    };
    setArchiveOnCopy(nextArchive);
    setLastValid(nextSettings);
    saveSettings(nextSettings);
  };

  const previewGrab = grabs.find(({ archivedAt }) => archivedAt === undefined) ?? grabs[0] ?? fallbackPreviewGrab;
  const preview = renderTemplatePreview(
    previewGrab,
    draft.wrapperTemplate,
    draft.itemTemplate,
    hasInvalidTemplate,
  );
  const saveError = failureMessage(saveResult);
  const shortcutError = failureMessage(openShortcutsResult);
  const autoSaveStatus = hasInvalidTemplate
    ? "Plain-text Mustache · Auto-save paused"
    : hydrated || !AsyncResult.isInitial(settingsResult)
      ? "Plain-text Mustache · Auto-saved locally"
      : "Plain-text Mustache · Loading…";

  return (
    <div hidden={!active} style={active ? { display: "contents" } : undefined}>
      <div {...stylex.props(styles.scroll)} aria-label="Settings">
        <section {...stylex.props(styles.section)} aria-labelledby="copy-template-heading">
          <div {...stylex.props(styles.sectionHeadingGroup)}>
            <div {...stylex.props(styles.sectionHeader)}>
              <h2 id="copy-template-heading" {...stylex.props(styles.sectionTitle)}>
                Copy template
              </h2>
              <button type="button" {...stylex.props(styles.linkButton)} onClick={resetTemplates}>
                Reset to defaults
              </button>
            </div>
            <p role="status" {...stylex.props(styles.status)}>
              {autoSaveStatus}
            </p>
          </div>

          {saveError && (
            <p role="alert" {...stylex.props(styles.error)}>
              {saveError}
            </p>
          )}

          <TemplateField
            id="wrapper-template"
            label="Wrapper template"
            value={draft.wrapperTemplate}
            error={wrapperError}
            variables={WRAPPER_VARIABLES}
            variablesHelp="Insert the grab count or all items separated by blank lines."
            variablesOpen={openVariables.wrapper}
            textareaRef={wrapperRef}
            onToggleVariables={() => setOpenVariables((prev) => ({ ...prev, wrapper: !prev.wrapper }))}
            onChange={(wrapperTemplate) => updateTemplates({ ...draft, wrapperTemplate })}
          />

          <TemplateField
            id="item-template"
            label="Item template"
            value={draft.itemTemplate}
            error={itemError}
            variables={ITEM_VARIABLES}
            variablesHelp="Insert a variable for each grab at the cursor."
            variablesOpen={openVariables.item}
            textareaRef={itemRef}
            onToggleVariables={() => setOpenVariables((prev) => ({ ...prev, item: !prev.item }))}
            onChange={(itemTemplate) => updateTemplates({ ...draft, itemTemplate })}
          />

          <div {...stylex.props(styles.field)}>
            <div {...stylex.props(styles.fieldHeader)}>
              <span {...stylex.props(styles.label)}>Live preview</span>
              <span {...stylex.props(styles.previewMeta)}>1 grab</span>
            </div>
            <pre
              {...stylex.props(
                styles.preview,
                preview.kind !== "valid" && styles.previewMuted,
              )}
            >
              {preview.text}
            </pre>
          </div>
        </section>

        <section {...stylex.props(styles.section)} aria-labelledby="copy-behavior-heading">
          <h2 id="copy-behavior-heading" {...stylex.props(styles.sectionTitle)}>
            Copy behavior
          </h2>
          <div {...stylex.props(styles.switchRow)}>
            <div {...stylex.props(styles.switchText)}>
              <label htmlFor="archive-on-copy" {...stylex.props(styles.switchLabel)}>
                Archive grabs after copying
              </label>
              <p id="archive-on-copy-help" {...stylex.props(styles.helper)}>
                {archiveOnCopy ? "Copied grabs move to Archived." : "Copied grabs stay in Saved."}
              </p>
            </div>
            <button
              id="archive-on-copy"
              type="button"
              role="switch"
              aria-checked={archiveOnCopy}
              aria-describedby="archive-on-copy-help"
              {...stylex.props(styles.switch, archiveOnCopy && styles.switchChecked)}
              onClick={toggleArchiveOnCopy}
            >
              <span {...stylex.props(styles.switchThumb, archiveOnCopy && styles.switchThumbChecked)} />
            </button>
          </div>
        </section>

        <section {...stylex.props(styles.section, styles.lastSection)} aria-labelledby="shortcuts-heading">
          <div {...stylex.props(styles.sectionHeader)}>
            <h2 id="shortcuts-heading" {...stylex.props(styles.sectionTitle)}>
              Keyboard shortcuts
            </h2>
            <button
              type="button"
              {...stylex.props(styles.linkButton)}
              onClick={() => openShortcuts()}
            >
              Change shortcuts ↗
            </button>
          </div>
          {shortcutError && <ShortcutHelpText message={shortcutError} />}
          <ul {...stylex.props(styles.shortcutList)}>
            {shortcuts.map((command) => (
              <li key={command.name} {...stylex.props(styles.shortcutRow)}>
                <span {...stylex.props(styles.shortcutLabel)}>{shortcutLabels[command.name]}</span>
                {command.shortcut ? (
                  <kbd {...stylex.props(styles.keycap)}>
                    {splitShortcut(command.shortcut).map((part, index) => (
                      <span key={`${part}-${index}`}>{part}</span>
                    ))}
                  </kbd>
                ) : (
                  <span {...stylex.props(styles.unassigned)}>Not assigned</span>
                )}
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
};
