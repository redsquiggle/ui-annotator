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
  });
});

test("settings sync preserves invalid and newer unsaved template drafts across external emissions and delayed echoes", () => {
  const initial: Settings = {
    wrapperTemplate: "Wrap:\n{{grabs}}",
    itemTemplate: "- {{text}}",
    archiveOnCopy: true,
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
  expect(editT1.save).toEqual({ ...t1, archiveOnCopy: false });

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
