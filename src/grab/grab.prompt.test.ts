import { expect, test } from "bun:test";
import { Schema } from "effect";

import { sampleGrabs } from "../popup/collection.stub.layer.ts";
import { DEFAULT_SETTINGS } from "../settings/settings.models.ts";
import { Grab } from "./grab.models.ts";
import { describeElement, describeLocator, grabPrompt } from "./grab.prompt.ts";

const baselineGrabPrompt = (grabs: ReadonlyArray<Grab>) =>
  [
    "I selected these UI elements in Chrome.",
    ...grabs.map((grab, index) =>
      [
        `## Grab ${index + 1}`,
        `Note: ${grab.note.trim() || "(none)"}`,
        `Page: ${grab.page.title || "(untitled)"} <${grab.page.url}>`,
        `Element: ${describeElement(grab.element)}`,
        grab.react.length > 0 &&
          `React components (innermost first): ${grab.react
            .map(({ name, source }) => (source ? `${name} (${source})` : name))
            .join(" → ")}`,
        `DOM locator: ${describeLocator(grab.locator)}`,
      ]
        .filter(Boolean)
        .join("\n"),
    ),
  ].join("\n\n");

test("pairs each grab's note, identity, and boundaries in plain text", () => {
  const [button, icon] = sampleGrabs;
  const prompt = grabPrompt([button!, icon!]);
  expect(prompt).not.toMatch(/screenshot|data:image|clipped|webp|png/i);

  expect(prompt).toContain(
    [
      "## Grab 1",
      "Note: (none)",
      "Page: Button – Primary ⋅ Storybook <http://localhost:6006/?path=/story/button--primary>",
      'Element: <span role="img" aria-label="Close">',
      "DOM locator: /html[1]/body[1]/div[1]/iframe[1] » frame /html[1]/body[1]/my-dialog[1] » shadow-root /div[1]/span[1]",
    ].join("\n"),
  );
  expect(prompt).toContain(
    [
      "## Grab 2",
      "Note: Make this button match the secondary style",
      "Page: Checkout · Acme <http://localhost:5173/checkout>",
      'Element: <button class="btn btn-primary"> "Place order"',
      "React components (innermost first): Button (http://localhost:5173/src/ui/Button.tsx:14:3) → CheckoutForm",
      "DOM locator: /html[1]/body[1]/main[1]/form[1]/button[2]",
    ].join("\n"),
  );
});

test("matches the baseline prompt byte-for-byte with default settings", () => {
  const [button, icon, priceRow] = sampleGrabs;
  const expected = baselineGrabPrompt([priceRow!, icon!, button!]);
  expect(grabPrompt(sampleGrabs)).toBe(expected);
  expect(grabPrompt(sampleGrabs, DEFAULT_SETTINGS)).toBe(expected);
});

test("orders grabs by capture time (oldest first) without mutating input", () => {
  const input = Object.freeze([sampleGrabs[0]!, sampleGrabs[1]!, sampleGrabs[2]!]);
  const snapshot = [...input];
  const prompt = grabPrompt(input);

  expect(prompt.indexOf("PriceRow")).toBeLessThan(prompt.indexOf("Close"));
  expect(prompt.indexOf("Close")).toBeLessThan(prompt.indexOf("Place order"));
  expect(input).toEqual(snapshot);
});

test("preserves input order when capture timestamps match", () => {
  const createdAt = Date.UTC(2026, 9, 27, 10, 0);
  const first: Grab = { ...sampleGrabs[0]!, createdAt, note: "First captured" };
  const second: Grab = { ...sampleGrabs[1]!, createdAt, note: "Second captured" };
  const customSettings = {
    wrapperTemplate: "{{grabs}}",
    itemTemplate: "{{index}}: {{note}}",
    archiveOnCopy: false,
    showOutlines: true,
  };

  const defaultPrompt = grabPrompt([first, second]);
  expect(defaultPrompt.indexOf("First captured")).toBeLessThan(defaultPrompt.indexOf("Second captured"));
  expect(grabPrompt([first, second], customSettings)).toBe("1: First captured\n\n2: Second captured");
});

test("trims whitespace-only notes and falls back for untitled pages", () => {
  const grab: Grab = {
    ...sampleGrabs[0]!,
    note: "   \n\t  ",
    page: { title: "", url: "http://localhost:5173/empty" },
    react: [],
  };
  expect(grabPrompt([grab])).toBe(baselineGrabPrompt([grab]));
  expect(grabPrompt([grab])).toContain("Note: (none)\nPage: (untitled) <http://localhost:5173/empty>");
});

test("keeps HTML markup and literal mustache braces unescaped without re-parsing", () => {
  const grab: Grab = {
    ...sampleGrabs[0]!,
    note: 'Fix <button> & "quotes" with {{raw}}',
    element: {
      ...sampleGrabs[0]!.element,
      text: '<button> "Save" & {{index}}',
    },
  };
  const prompt = grabPrompt([grab]);
  expect(prompt).toContain('Note: Fix <button> & "quotes" with {{raw}}');
  expect(prompt).toContain('Element: <button class="btn btn-primary"> "<button> "Save" & {{index}}"');
});

test("renders custom templates and falls back to defaults on invalid syntax", () => {
  const [button, icon] = sampleGrabs;
  const custom = grabPrompt([button!, icon!], {
    wrapperTemplate: "{{count}} grabs:\n{{grabs}}",
    itemTemplate: "{{index}}: <{{tag}}> {{classes}} ({{label}})",
    archiveOnCopy: false,
    showOutlines: true,
  });
  expect(custom).toBe("2 grabs:\n1: <span>  (Close)\n\n2: <button> btn btn-primary ()");

  const fallback = grabPrompt([button!, icon!], {
    wrapperTemplate: "{{#grabs}}",
    itemTemplate: "{{#note}}",
    archiveOnCopy: true,
    showOutlines: true,
  });
  expect(fallback).toBe(baselineGrabPrompt([icon!, button!]));
});

test("older grabs decode without screenshot fields", () => {
  const grab = sampleGrabs[0]!;
  const stored = { ...grab, image: "data:image/webp;base64,AAAA", size: { width: 10, height: 20 }, clipped: true };
  expect(Schema.decodeUnknownSync(Grab)(stored)).toEqual(grab);
});
