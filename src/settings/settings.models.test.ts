import { expect, test } from "bun:test";
import { Effect, Schema } from "effect";

import { DEFAULT_SETTINGS, decodeSettings, renderMustache, Settings, validateTemplate } from "./settings.models.ts";

test("decodeSettings falls back to defaults for missing, null, or malformed data", () => {
  expect(decodeSettings(undefined)).toEqual(DEFAULT_SETTINGS);
  expect(decodeSettings(null)).toEqual(DEFAULT_SETTINGS);
  expect(decodeSettings("invalid")).toEqual(DEFAULT_SETTINGS);
  expect(decodeSettings({ wrapperTemplate: 123 })).toEqual(DEFAULT_SETTINGS);
  expect(decodeSettings({ wrapperTemplate: "a", itemTemplate: "b", archiveOnCopy: "yes" })).toEqual(DEFAULT_SETTINGS);
  expect(decodeSettings({ wrapperTemplate: "{{grabs}}", itemTemplate: "{{#note}}", archiveOnCopy: false })).toEqual(
    DEFAULT_SETTINGS,
  );
  expect(decodeSettings({ wrapperTemplate: "{{#grabs}}", itemTemplate: "{{note}}", archiveOnCopy: false })).toEqual(
    DEFAULT_SETTINGS,
  );
  expect(
    decodeSettings({ wrapperTemplate: "a", itemTemplate: "b", archiveOnCopy: false, showOutlines: "yes" }),
  ).toEqual(DEFAULT_SETTINGS);
  expect(
    decodeSettings({ wrapperTemplate: "a", itemTemplate: "b", archiveOnCopy: false, showOutlines: null }),
  ).toEqual(DEFAULT_SETTINGS);
});

test("decodeSettings returns valid stored settings and defaults missing showOutlines to true", () => {
  const custom = {
    wrapperTemplate: "Count: {{count}}\n\n{{grabs}}",
    itemTemplate: "{{index}}. {{note}}",
    archiveOnCopy: false,
    showOutlines: false,
  };
  expect(decodeSettings(custom)).toEqual(custom);
  expect(Schema.encodeSync(Settings)(custom)).toEqual(custom);
  expect(Schema.encodeSync(Settings)(DEFAULT_SETTINGS)).toEqual(DEFAULT_SETTINGS);

  const legacy = {
    wrapperTemplate: "Legacy:\n{{grabs}}",
    itemTemplate: "- {{note}}",
    archiveOnCopy: false,
  };
  expect(decodeSettings(legacy)).toEqual({ ...legacy, showOutlines: true });
  expect(decodeSettings({ ...legacy, showOutlines: undefined })).toEqual({ ...legacy, showOutlines: true });
});

test("validateTemplate rejects malformed Mustache syntax and accepts valid templates", () => {
  expect(validateTemplate("{{#note}}Note: {{note}}")).toContain("Unclosed section");
  expect(validateTemplate("{{#react}}{{/note}}")).toContain("Unclosed section");
  expect(validateTemplate("Hello {{/note}}")).toContain("Unopened section");
  expect(validateTemplate("{{note")).toContain("Unclosed tag");
  expect(validateTemplate(DEFAULT_SETTINGS.wrapperTemplate)).toBeUndefined();
  expect(validateTemplate(DEFAULT_SETTINGS.itemTemplate)).toBeUndefined();
});

test("renderMustache preserves plain text without HTML escaping or re-parsing", () => {
  const rendered = Effect.runSync(
    renderMustache("{{note}} {{count}}", { note: '<button class="a">& {{raw}}</button>', count: 2 }),
  );
  expect(rendered).toBe('<button class="a">& {{raw}}</button> 2');
});
