import { expect, test } from "bun:test";

import { DEFAULT_ITEM_TEMPLATE, DEFAULT_WRAPPER_TEMPLATE } from "../settings/settings.models.ts";
import { sampleGrabs } from "./collection.stub.layer.ts";
import { renderTemplatePreview, splitShortcut } from "./popup.settings.ts";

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
