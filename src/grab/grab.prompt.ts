import { Effect } from "effect";

import { DEFAULT_SETTINGS, renderMustache, type Settings } from "../settings/settings.models.ts";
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

export const buildGrabView = (grab: Grab, index: number) => ({
  ...grab.element,
  classes: grab.element.classes.join(" "),
  index: index + 1,
  note: grab.note.trim(),
  page: grab.page,
  element: describeElement(grab.element),
  react: grab.react.map(({ name, source }) => (source ? `${name} (${source})` : name)).join(" → "),
  locator: describeLocator(grab.locator),
});

/** Plain-text context for a coding agent, ordered by capture time (oldest first). */
export const grabPrompt = (grabs: ReadonlyArray<Grab>, settings: Settings = DEFAULT_SETTINGS) => {
  const ordered = grabs.toSorted((a, b) => a.createdAt - b.createdAt);
  const renderOrFallback = (template: string, view: object, fallback: string) =>
    renderMustache(template, view).pipe(
      Effect.catch(() => renderMustache(fallback, view)),
      Effect.orDie,
      Effect.runSync,
    );
  const items = ordered.map((grab, index) =>
    renderOrFallback(settings.itemTemplate, buildGrabView(grab, index), DEFAULT_SETTINGS.itemTemplate),
  );
  return renderOrFallback(
    settings.wrapperTemplate,
    { grabs: items.join("\n\n"), count: ordered.length },
    DEFAULT_SETTINGS.wrapperTemplate,
  );
};
