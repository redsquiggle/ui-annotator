import { expect, test } from "bun:test";

import {
  DEFAULT_ITEM_TEMPLATE,
  DEFAULT_SETTINGS,
  DEFAULT_WRAPPER_TEMPLATE,
  type Settings,
} from "../settings/settings.models.ts";
import { sampleGrabs } from "./collection.stub.layer.ts";
import {
  applyArchiveToggle,
  applyTemplateEdit,
  applyTemplateReset,
  formatCopyStatus,
  initialSettingsSyncState,
  reconcileLoadedSettings,
  renderTemplatePreview,
  settleSaveFailure,
  splitShortcut,
} from "./popup.settings.ts";

test("splitShortcut splits plus-delimited and macOS glyph shortcuts", () => {
  expect(splitShortcut("Alt+Shift+C")).toEqual(["Alt", "Shift", "C"]);
  expect(splitShortcut("⌥⇧C")).toEqual(["⌥", "⇧", "C"]);
  expect(splitShortcut("⌘⇧Space")).toEqual(["⌘", "⇧", "Space"]);
  expect(splitShortcut("F8")).toEqual(["F8"]);
});

test("renderTemplatePreview preserves literal markup, detects empty output, and pauses on syntax errors", () => {
  const grab = sampleGrabs[0]!;

  const rendered = renderTemplatePreview(grab, DEFAULT_WRAPPER_TEMPLATE, DEFAULT_ITEM_TEMPLATE, false);
  expect(rendered.kind).toBe("valid");
  expect(rendered.text).toContain('<button class="btn btn-primary"> "Place order"');
  expect(rendered.text).toContain("<http://localhost:5173/checkout>");

  const empty = renderTemplatePreview(grab, "   \n  ", DEFAULT_ITEM_TEMPLATE, false);
  expect(empty).toEqual({ kind: "empty", text: "Empty prompt" });

  const invalid = renderTemplatePreview(grab, DEFAULT_WRAPPER_TEMPLATE, "{{#note}}Note", true);
  expect(invalid).toEqual({ kind: "invalid", text: "Fix the template to resume preview." });
});

test("formatCopyStatus reports where grabs stayed when archiveOnCopy is disabled", () => {
  expect(formatCopyStatus(1, true, false)).toBe("Copied a prompt for 1 grab and archived it.");
  expect(formatCopyStatus(2, true, false)).toBe("Copied a prompt for 2 grabs and archived them.");
  expect(formatCopyStatus(1, false, false)).toBe("Copied a prompt for 1 grab (kept in Saved).");
  expect(formatCopyStatus(1, false, true)).toBe("Copied a prompt for 1 grab (kept in Archived).");
  expect(formatCopyStatus(2, false, true)).toBe("Copied a prompt for 2 grabs (kept in Archived).");
});

test("settings sync clears confirmed template pending state so external archiveOnCopy changes survive reset", () => {
  let loaded: Settings = DEFAULT_SETTINGS;
  let state = reconcileLoadedSettings(initialSettingsSyncState, loaded);

  const edited = applyTemplateEdit(state, loaded, {
    wrapperTemplate: "Custom ({{count}})\n{{grabs}}",
    itemTemplate: "- {{note}}",
  });
  expect(edited.save).toEqual({
    wrapperTemplate: "Custom ({{count}})\n{{grabs}}",
    itemTemplate: "- {{note}}",
    archiveOnCopy: true,
    showOutlines: true,
  });

  // Panel A's save is confirmed by storage echo.
  loaded = edited.save!;
  state = reconcileLoadedSettings(edited.state, loaded);
  expect(state.pendingTemplates).toBeUndefined();

  // Panel B disables archiveOnCopy; Panel A must absorb it.
  loaded = { ...loaded, archiveOnCopy: false };
  state = reconcileLoadedSettings(state, loaded);
  expect(state.archiveOnCopy).toBe(false);
  expect(state.lastValid.archiveOnCopy).toBe(false);

  // Panel A resets templates; persisted payload and UI preserve archiveOnCopy: false.
  const reset = applyTemplateReset(state, loaded);
  expect(reset.state.archiveOnCopy).toBe(false);
  expect(reset.save).toEqual({
    wrapperTemplate: DEFAULT_WRAPPER_TEMPLATE,
    itemTemplate: DEFAULT_ITEM_TEMPLATE,
    archiveOnCopy: false,
    showOutlines: true,
  });
});

test("settings sync preserves invalid and newer unsaved template drafts across external emissions and delayed echoes", () => {
  const initial: Settings = {
    wrapperTemplate: "Wrap:\n{{grabs}}",
    itemTemplate: "- {{text}}",
    archiveOnCopy: true,
    showOutlines: true,
  };
  let state = reconcileLoadedSettings(initialSettingsSyncState, initial);

  // External archiveOnCopy update arrives while draft is invalid.
  const invalidDraft = { wrapperTemplate: initial.wrapperTemplate, itemTemplate: "{{#note}}" };
  const invalidEdit = applyTemplateEdit(state, initial, invalidDraft);
  expect(invalidEdit.save).toBeUndefined();

  const externalOff: Settings = { ...initial, archiveOnCopy: false };
  state = reconcileLoadedSettings(invalidEdit.state, externalOff);
  expect(state.draft).toEqual(invalidDraft);
  expect(state.archiveOnCopy).toBe(false);
  expect(state.lastValid).toEqual(externalOff);

  // Valid edit T1 followed immediately by invalid draft; delayed echo of T1 must not overwrite draft.
  const t1 = { wrapperTemplate: "T1:\n{{grabs}}", itemTemplate: "* {{note}}" };
  const editT1 = applyTemplateEdit(state, externalOff, t1);
  expect(editT1.save).toEqual({ ...t1, archiveOnCopy: false, showOutlines: true });

  const invalidAfterT1 = { wrapperTemplate: t1.wrapperTemplate, itemTemplate: "{{#react}}" };
  const editInvalid = applyTemplateEdit(editT1.state, externalOff, invalidAfterT1);
  expect(editInvalid.save).toBeUndefined();

  state = reconcileLoadedSettings(editInvalid.state, editT1.save!);
  expect(state.draft).toEqual(invalidAfterT1);
  expect(state.pendingTemplates).toBeUndefined();
  expect(state.lastValid).toEqual(editT1.save!);

  // Overlapping valid edits T2 then T3: delayed echo of T2 must not overwrite T3 or clear pending.
  const t2 = { wrapperTemplate: "T2:\n{{grabs}}", itemTemplate: "* {{text}}" };
  const editT2 = applyTemplateEdit(state, editT1.save!, t2);
  const t3 = { wrapperTemplate: "T3:\n{{grabs}}", itemTemplate: "* {{tag}}" };
  const editT3 = applyTemplateEdit(editT2.state, editT1.save!, t3);

  state = reconcileLoadedSettings(editT3.state, editT2.save!);
  expect(state.draft).toEqual(t3);
  expect(state.pendingTemplates).toEqual(t3);
  expect(state.lastValid).toEqual(editT3.save!);

  state = reconcileLoadedSettings(state, editT3.save!);
  expect(state.pendingTemplates).toBeUndefined();

  // In-flight local archive toggle ignores stale storage echo until confirmed.
  const toggled = applyArchiveToggle(state, editT3.save!);
  expect(toggled.save.archiveOnCopy).toBe(true);
  state = reconcileLoadedSettings(toggled.state, { ...editT3.save!, archiveOnCopy: false });
  expect(state.archiveOnCopy).toBe(true);
  state = reconcileLoadedSettings(state, toggled.save);
  expect(state.pendingArchiveOnCopy).toBeUndefined();
});

test("rejected archive toggle rolls back so external updates and template-only reset keep archiveOnCopy false", () => {
  let loaded: Settings = { ...DEFAULT_SETTINGS, archiveOnCopy: false };
  let state = reconcileLoadedSettings(initialSettingsSyncState, loaded);

  const toggled = applyArchiveToggle(state, loaded);
  expect(toggled.state.archiveOnCopy).toBe(true);
  expect(toggled.state.pendingArchiveOnCopy).toBe(true);

  state = settleSaveFailure(toggled.state, loaded, toggled.token);
  expect(state.pendingArchiveOnCopy).toBeUndefined();
  expect(state.archiveOnCopy).toBe(false);
  expect(state.lastValid.archiveOnCopy).toBe(false);

  loaded = {
    wrapperTemplate: "External ({{count}})\n{{grabs}}",
    itemTemplate: "- {{text}}",
    archiveOnCopy: false,
    showOutlines: true,
  };
  state = reconcileLoadedSettings(state, loaded);
  expect(state.archiveOnCopy).toBe(false);
  expect(state.lastValid).toEqual(loaded);

  const reset = applyTemplateReset(state, loaded);
  expect(reset.state.archiveOnCopy).toBe(false);
  expect(reset.save).toEqual({
    wrapperTemplate: DEFAULT_WRAPPER_TEMPLATE,
    itemTemplate: DEFAULT_ITEM_TEMPLATE,
    archiveOnCopy: false,
    showOutlines: true,
  });
});

test("rejected archive toggle preserves invalid template draft while rolling back archiveOnCopy", () => {
  const loaded: Settings = { ...DEFAULT_SETTINGS, archiveOnCopy: false };
  let state = reconcileLoadedSettings(initialSettingsSyncState, loaded);

  const invalidDraft = { wrapperTemplate: loaded.wrapperTemplate, itemTemplate: "{{#note}}unclosed" };
  const invalidEdit = applyTemplateEdit(state, loaded, invalidDraft);
  expect(invalidEdit.save).toBeUndefined();

  const toggled = applyArchiveToggle(invalidEdit.state, loaded);
  expect(toggled.state.archiveOnCopy).toBe(true);
  expect(toggled.state.draft).toEqual(invalidDraft);

  state = settleSaveFailure(toggled.state, loaded, toggled.token);
  expect(state.pendingArchiveOnCopy).toBeUndefined();
  expect(state.archiveOnCopy).toBe(false);
  expect(state.lastValid.archiveOnCopy).toBe(false);
  expect(state.draft).toEqual(invalidDraft);
});

test("rejected template edit clears pendingTemplates so external template updates apply to subsequent archive toggles", () => {
  let loaded: Settings = { ...DEFAULT_SETTINGS, archiveOnCopy: false };
  let state = reconcileLoadedSettings(initialSettingsSyncState, loaded);

  const edited = applyTemplateEdit(state, loaded, {
    wrapperTemplate: "Failed ({{count}})\n{{grabs}}",
    itemTemplate: "* {{note}}",
  });
  expect(edited.token).toBeDefined();

  // Even if an invalid draft is typed afterward, failure settlement keeps it while reverting lastValid.
  const invalidAfter = { wrapperTemplate: "Failed ({{count}})\n{{grabs}}", itemTemplate: "{{#react}}" };
  const typedInvalid = applyTemplateEdit(edited.state, loaded, invalidAfter);
  state = settleSaveFailure(typedInvalid.state, loaded, edited.token!);
  expect(state.pendingTemplates).toBeUndefined();
  expect(state.lastValid).toEqual(loaded);
  expect(state.draft).toEqual(invalidAfter);

  // When a valid draft matches the failed edit and an external update arrives, the external template wins.
  const validEdited = applyTemplateEdit(reconcileLoadedSettings(initialSettingsSyncState, loaded), loaded, {
    wrapperTemplate: "Failed2 ({{count}})\n{{grabs}}",
    itemTemplate: "* {{text}}",
  });
  state = settleSaveFailure(validEdited.state, loaded, validEdited.token!);
  expect(state.pendingTemplates).toBeUndefined();
  expect(state.lastValid).toEqual(loaded);

  loaded = {
    wrapperTemplate: "External ({{count}})\n{{grabs}}",
    itemTemplate: "→ {{text}}",
    archiveOnCopy: false,
    showOutlines: true,
  };
  state = reconcileLoadedSettings(state, loaded);
  expect(state.lastValid).toEqual(loaded);

  const toggled = applyArchiveToggle(state, loaded);
  expect(toggled.save).toEqual({
    wrapperTemplate: loaded.wrapperTemplate,
    itemTemplate: loaded.itemTemplate,
    archiveOnCopy: true,
    showOutlines: true,
  });
});

test("older failed write does not clear pending state for a newer overlapping write and unhydrated failure falls back to defaults", () => {
  const loaded: Settings = { ...DEFAULT_SETTINGS, archiveOnCopy: false };
  const hydrated = reconcileLoadedSettings(initialSettingsSyncState, loaded);

  const toggle1 = applyArchiveToggle(hydrated, loaded);
  const toggle2 = applyArchiveToggle(toggle1.state, loaded);
  const afterStaleToggleFailure = settleSaveFailure(toggle2.state, loaded, toggle1.token);
  expect(afterStaleToggleFailure.pendingArchiveOnCopy).toBe(false);
  expect(afterStaleToggleFailure.archiveOnCopy).toBe(false);

  const edit1 = applyTemplateEdit(hydrated, loaded, {
    wrapperTemplate: "One\n{{grabs}}",
    itemTemplate: "- {{text}}",
  });
  const edit2 = applyTemplateEdit(edit1.state, loaded, {
    wrapperTemplate: "Two\n{{grabs}}",
    itemTemplate: "* {{text}}",
  });
  const afterStaleTemplateFailure = settleSaveFailure(edit2.state, loaded, edit1.token!);
  expect(afterStaleTemplateFailure.pendingTemplates).toEqual({
    wrapperTemplate: "Two\n{{grabs}}",
    itemTemplate: "* {{text}}",
  });
  expect(afterStaleTemplateFailure.lastValid.wrapperTemplate).toBe("Two\n{{grabs}}");

  // Unhydrated failure falls back to DEFAULT_SETTINGS.
  const unhydratedToggle = applyArchiveToggle(initialSettingsSyncState, undefined);
  expect(unhydratedToggle.state.archiveOnCopy).toBe(false);
  const unhydratedSettled = settleSaveFailure(unhydratedToggle.state, undefined, unhydratedToggle.token);
  expect(unhydratedSettled.pendingArchiveOnCopy).toBeUndefined();
  expect(unhydratedSettled.archiveOnCopy).toBe(DEFAULT_SETTINGS.archiveOnCopy);
  expect(unhydratedSettled.lastValid.archiveOnCopy).toBe(DEFAULT_SETTINGS.archiveOnCopy);
});

test("settings sync preserves showOutlines across edits, resets, archive toggles, reconciliation, and rollbacks", () => {
  const initial: Settings = { ...DEFAULT_SETTINGS, showOutlines: false };
  let state = reconcileLoadedSettings(initialSettingsSyncState, initial);
  expect(state.lastValid.showOutlines).toBe(false);

  const edited = applyTemplateEdit(state, initial, {
    wrapperTemplate: "Custom ({{count}})\n{{grabs}}",
    itemTemplate: "- {{note}}",
  });
  expect(edited.save?.showOutlines).toBe(false);
  expect(edited.state.lastValid.showOutlines).toBe(false);

  // External showOutlines update reconciles even while a template edit is pending.
  const externalOutlinesOn: Settings = { ...initial, showOutlines: true };
  state = reconcileLoadedSettings(edited.state, externalOutlinesOn);
  expect(state.pendingTemplates).toBeDefined();
  expect(state.lastValid.showOutlines).toBe(true);

  // Failed template rollback preserves state.lastValid.showOutlines.
  state = settleSaveFailure(state, initial, edited.token!);
  expect(state.lastValid.showOutlines).toBe(true);
  expect(state.lastValid.wrapperTemplate).toBe(initial.wrapperTemplate);

  // Re-load showOutlines: false, then reset templates and toggle archiveOnCopy.
  state = reconcileLoadedSettings(state, initial);
  const reset = applyTemplateReset(state, initial);
  expect(reset.save.showOutlines).toBe(false);

  const toggled = applyArchiveToggle(reset.state, initial);
  expect(toggled.save.showOutlines).toBe(false);

  const rolledBack = settleSaveFailure(toggled.state, initial, toggled.token);
  expect(rolledBack.lastValid.showOutlines).toBe(false);
  expect(rolledBack.archiveOnCopy).toBe(initial.archiveOnCopy);
});
