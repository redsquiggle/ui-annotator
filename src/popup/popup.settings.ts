import { Effect } from "effect";

import type { Grab } from "../grab/grab.models.ts";
import { buildGrabView } from "../grab/grab.prompt.ts";
import { renderMustache } from "../settings/settings.models.ts";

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
