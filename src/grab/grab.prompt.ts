import type { ElementSummary, Grab, LocatorHop } from "./grab.models.ts";

export const describeElement = ({ tag, id, classes, role, label, text }: ElementSummary) => {
  const attributes = [
    id && `id="${id}"`,
    classes.length > 0 && `class="${classes.join(" ")}"`,
    role && `role="${role}"`,
    label && `aria-label="${label}"`,
  ].filter(Boolean);
  const opening = `<${[tag, ...attributes].join(" ")}>`;

  return text ? `${opening} "${text}"` : opening;
};

export const describeLocator = (hops: ReadonlyArray<LocatorHop>) =>
  hops.map(({ root, xpath }) => (root === "document" ? xpath : `${root} ${xpath}`)).join(" » ");

/** Plain-text context for a coding agent. */
export const grabPrompt = (grabs: ReadonlyArray<Grab>) =>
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
