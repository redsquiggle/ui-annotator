import { expect, test } from "bun:test";
import { Schema } from "effect";

import { sampleGrabs } from "../popup/collection.stub.layer.ts";
import { Grab } from "./grab.models.ts";
import { grabPrompt } from "./grab.prompt.ts";

test("pairs each grab's note, identity, and boundaries in plain text", () => {
  const [button, icon] = sampleGrabs;
  const prompt = grabPrompt([button!, icon!]);
  expect(prompt).not.toMatch(/screenshot|data:image|clipped|webp|png/i);

  expect(prompt).toContain(
    [
      "## Grab 1",
      "Note: Make this button match the secondary style",
      "Page: Checkout · Acme <http://localhost:5173/checkout>",
      'Element: <button class="btn btn-primary"> "Place order"',
      "React components (innermost first): Button (http://localhost:5173/src/ui/Button.tsx:14:3) → CheckoutForm",
      "DOM locator: /html[1]/body[1]/main[1]/form[1]/button[2]",
    ].join("\n"),
  );
  expect(prompt).toContain(
    [
      "## Grab 2",
      "Note: (none)",
      "Page: Button – Primary ⋅ Storybook <http://localhost:6006/?path=/story/button--primary>",
      'Element: <span role="img" aria-label="Close">',
      "DOM locator: /html[1]/body[1]/div[1]/iframe[1] » frame /html[1]/body[1]/my-dialog[1] » shadow-root /div[1]/span[1]",
    ].join("\n"),
  );
});

test("older grabs decode without screenshot fields", () => {
  const grab = sampleGrabs[0]!;
  const stored = { ...grab, image: "data:image/webp;base64,AAAA", size: { width: 10, height: 20 }, clipped: true };
  expect(Schema.decodeUnknownSync(Grab)(stored)).toEqual(grab);
});
