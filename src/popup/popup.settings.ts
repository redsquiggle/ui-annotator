import { Effect } from "effect";

import type { Grab } from "../grab/grab.models.ts";
import { buildGrabView } from "../grab/grab.prompt.ts";
import {
  DEFAULT_ITEM_TEMPLATE,
  DEFAULT_SETTINGS,
  DEFAULT_WRAPPER_TEMPLATE,
  renderMustache,
  type Settings,
  validateTemplate,
} from "../settings/settings.models.ts";

export type TemplateDraft = {
  readonly wrapperTemplate: string;
  readonly itemTemplate: string;
};

export type SettingsSaveToken = {
  readonly templates?: number;
  readonly archiveOnCopy?: number;
};

export type SettingsSyncState = {
  readonly hydrated: boolean;
  readonly lastValid: Settings;
  readonly draft: TemplateDraft;
  readonly archiveOnCopy: boolean;
  readonly pendingTemplates: TemplateDraft | undefined;
  readonly pendingArchiveOnCopy: boolean | undefined;
  readonly templateRevision: number;
  readonly archiveRevision: number;
};

export const initialSettingsSyncState: SettingsSyncState = {
  hydrated: false,
  lastValid: DEFAULT_SETTINGS,
  draft: {
    wrapperTemplate: DEFAULT_SETTINGS.wrapperTemplate,
    itemTemplate: DEFAULT_SETTINGS.itemTemplate,
  },
  archiveOnCopy: DEFAULT_SETTINGS.archiveOnCopy,
  pendingTemplates: undefined,
  pendingArchiveOnCopy: undefined,
  templateRevision: 0,
  archiveRevision: 0,
};

const sameTemplates = (a: TemplateDraft, b: TemplateDraft) =>
  a.wrapperTemplate === b.wrapperTemplate && a.itemTemplate === b.itemTemplate;

const hasTemplateSyntaxError = (draft: TemplateDraft) =>
  validateTemplate(draft.wrapperTemplate) !== undefined ||
  validateTemplate(draft.itemTemplate) !== undefined;

export const reconcileLoadedSettings = (
  state: SettingsSyncState,
  loaded: Settings,
): SettingsSyncState => {
  const templatesConfirmed =
    state.pendingTemplates !== undefined && sameTemplates(loaded, state.pendingTemplates);
  const pendingTemplates = templatesConfirmed ? undefined : state.pendingTemplates;

  const archiveConfirmed =
    state.pendingArchiveOnCopy !== undefined && loaded.archiveOnCopy === state.pendingArchiveOnCopy;
  const pendingArchiveOnCopy = archiveConfirmed ? undefined : state.pendingArchiveOnCopy;

  const keepLocalTemplates = pendingTemplates !== undefined;
  const keepLocalArchive = pendingArchiveOnCopy !== undefined;
  const keepDraft = keepLocalTemplates || hasTemplateSyntaxError(state.draft);

  return {
    hydrated: true,
    draft: keepDraft
      ? state.draft
      : { wrapperTemplate: loaded.wrapperTemplate, itemTemplate: loaded.itemTemplate },
    archiveOnCopy: keepLocalArchive ? state.archiveOnCopy : loaded.archiveOnCopy,
    lastValid: {
      wrapperTemplate: keepLocalTemplates ? state.lastValid.wrapperTemplate : loaded.wrapperTemplate,
      itemTemplate: keepLocalTemplates ? state.lastValid.itemTemplate : loaded.itemTemplate,
      archiveOnCopy: keepLocalArchive ? state.lastValid.archiveOnCopy : loaded.archiveOnCopy,
      showOutlines: loaded.showOutlines,
    },
    pendingTemplates,
    pendingArchiveOnCopy,
    templateRevision: state.templateRevision,
    archiveRevision: state.archiveRevision,
  };
};

export const applyTemplateEdit = (
  state: SettingsSyncState,
  loaded: Settings | undefined,
  nextDraft: TemplateDraft,
): {
  readonly state: SettingsSyncState;
  readonly save: Settings | undefined;
  readonly token: SettingsSaveToken | undefined;
} => {
  if (hasTemplateSyntaxError(nextDraft)) {
    return {
      state: { ...state, draft: nextDraft },
      save: undefined,
      token: undefined,
    };
  }
  const save: Settings = {
    ...state.lastValid,
    wrapperTemplate: nextDraft.wrapperTemplate,
    itemTemplate: nextDraft.itemTemplate,
  };
  const pendingTemplates =
    !loaded || !sameTemplates(loaded, nextDraft) || state.pendingTemplates !== undefined
      ? nextDraft
      : undefined;
  const templateRevision = state.templateRevision + 1;
  const token: SettingsSaveToken = {
    templates: templateRevision,
    ...(state.pendingArchiveOnCopy !== undefined ? { archiveOnCopy: state.archiveRevision } : {}),
  };
  return {
    state: {
      ...state,
      draft: nextDraft,
      lastValid: save,
      pendingTemplates,
      templateRevision,
    },
    save,
    token,
  };
};

export const applyTemplateReset = (
  state: SettingsSyncState,
  loaded: Settings | undefined,
): { readonly state: SettingsSyncState; readonly save: Settings; readonly token: SettingsSaveToken } => {
  const nextTemplates: TemplateDraft = {
    wrapperTemplate: DEFAULT_WRAPPER_TEMPLATE,
    itemTemplate: DEFAULT_ITEM_TEMPLATE,
  };
  const save: Settings = {
    ...state.lastValid,
    ...nextTemplates,
  };
  const pendingTemplates =
    !loaded || !sameTemplates(loaded, nextTemplates) || state.pendingTemplates !== undefined
      ? nextTemplates
      : undefined;
  const templateRevision = state.templateRevision + 1;
  const token: SettingsSaveToken = {
    templates: templateRevision,
    ...(state.pendingArchiveOnCopy !== undefined ? { archiveOnCopy: state.archiveRevision } : {}),
  };
  return {
    state: {
      ...state,
      draft: nextTemplates,
      lastValid: save,
      pendingTemplates,
      templateRevision,
    },
    save,
    token,
  };
};

export const applyArchiveToggle = (
  state: SettingsSyncState,
  loaded: Settings | undefined,
): { readonly state: SettingsSyncState; readonly save: Settings; readonly token: SettingsSaveToken } => {
  const nextArchive = !state.archiveOnCopy;
  const save: Settings = {
    ...state.lastValid,
    archiveOnCopy: nextArchive,
  };
  const pendingArchiveOnCopy =
    !loaded || loaded.archiveOnCopy !== nextArchive || state.pendingArchiveOnCopy !== undefined
      ? nextArchive
      : undefined;
  const archiveRevision = state.archiveRevision + 1;
  const token: SettingsSaveToken = {
    archiveOnCopy: archiveRevision,
    ...(state.pendingTemplates !== undefined ? { templates: state.templateRevision } : {}),
  };
  return {
    state: {
      ...state,
      archiveOnCopy: nextArchive,
      lastValid: save,
      pendingArchiveOnCopy,
      archiveRevision,
    },
    save,
    token,
  };
};

export const settleSaveFailure = (
  state: SettingsSyncState,
  loaded: Settings | undefined,
  token: SettingsSaveToken,
): SettingsSyncState => {
  const rollbackTemplates =
    token.templates !== undefined &&
    state.pendingTemplates !== undefined &&
    token.templates === state.templateRevision;
  const rollbackArchive =
    token.archiveOnCopy !== undefined &&
    state.pendingArchiveOnCopy !== undefined &&
    token.archiveOnCopy === state.archiveRevision;

  if (!rollbackTemplates && !rollbackArchive) return state;

  const fallback = loaded ?? DEFAULT_SETTINGS;
  return {
    ...state,
    archiveOnCopy: rollbackArchive ? fallback.archiveOnCopy : state.archiveOnCopy,
    lastValid: {
      wrapperTemplate: rollbackTemplates ? fallback.wrapperTemplate : state.lastValid.wrapperTemplate,
      itemTemplate: rollbackTemplates ? fallback.itemTemplate : state.lastValid.itemTemplate,
      archiveOnCopy: rollbackArchive ? fallback.archiveOnCopy : state.lastValid.archiveOnCopy,
      showOutlines: state.lastValid.showOutlines,
    },
    pendingTemplates: rollbackTemplates ? undefined : state.pendingTemplates,
    pendingArchiveOnCopy: rollbackArchive ? undefined : state.pendingArchiveOnCopy,
  };
};

export const formatCopyStatus = (count: number, archived: boolean, fromArchived: boolean): string => {
  const grabs = `${count} grab${count === 1 ? "" : "s"}`;
  if (archived) return `Copied a prompt for ${grabs} and archived ${count === 1 ? "it" : "them"}.`;
  return `Copied a prompt for ${grabs} (${fromArchived ? "kept in Archived" : "kept in Saved"}).`;
};

export const fallbackPreviewGrab: Grab = {
  id: "preview-grab",
  createdAt: Date.UTC(2026, 9, 27, 10, 5),
  note: "Make this button match the secondary style",
  page: { title: "Checkout · Acme", url: "http://localhost:5173/checkout" },
  element: { tag: "button", classes: ["btn", "btn-primary"], text: "Place order" },
  locator: [{ root: "document", xpath: "/html[1]/body[1]/main[1]/form[1]/button[2]" }],
  react: [
    { name: "Button", source: "http://localhost:5173/src/ui/Button.tsx:14:3" },
    { name: "CheckoutForm" },
  ],
};

export const splitShortcut = (shortcut: string): ReadonlyArray<string> => {
  if (shortcut.includes("+")) return shortcut.split("+").filter(Boolean);
  const parts = shortcut.match(/[⌘⌥⇧⌃]|[^⌘⌥⇧⌃]+/g);
  return parts && parts.length > 0 ? parts : [shortcut];
};

export const renderTemplatePreview = (
  grab: Grab,
  wrapperTemplate: string,
  itemTemplate: string,
  hasSyntaxError: boolean,
): { readonly kind: "valid" | "empty" | "invalid"; readonly text: string } => {
  if (hasSyntaxError) {
    return { kind: "invalid", text: "Fix the template to resume preview." };
  }
  return renderMustache(itemTemplate, buildGrabView(grab, 0)).pipe(
    Effect.andThen((item) => renderMustache(wrapperTemplate, { grabs: item, count: 1 })),
    Effect.match({
      onFailure: () => ({ kind: "invalid" as const, text: "Fix the template to resume preview." }),
      onSuccess: (text) =>
        text.trim() === ""
          ? { kind: "empty" as const, text: "Empty prompt" }
          : { kind: "valid" as const, text },
    }),
    Effect.runSync,
  );
};
