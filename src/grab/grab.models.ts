import { Schema } from "effect";

const Text = (max: number) => Schema.String.check(Schema.isMaxLength(max));

/** Viewport rectangle in the top document's CSS pixels. */
export const Rect = Schema.Struct({
  x: Schema.Finite,
  y: Schema.Finite,
  width: Schema.Finite,
  height: Schema.Finite,
});
export type Rect = typeof Rect.Type;

/**
 * One hop of a DOM locator. An XPath cannot cross iframe or shadow-root boundaries, so each
 * hop is the path inside one document or shadow root, ending at the host of the next hop.
 */
export const LocatorHop = Schema.Struct({
  root: Schema.Literals(["document", "frame", "shadow-root"]),
  xpath: Text(2000),
});
export type LocatorHop = typeof LocatorHop.Type;

/** Page-provided React metadata: untrusted, so bounded on decode. */
export const ReactComponent = Schema.Struct({
  name: Text(120),
  source: Schema.optional(Text(400)),
});
export const ReactComponents = Schema.Array(ReactComponent).check(Schema.isMaxLength(12));
export type ReactComponent = typeof ReactComponent.Type;
export type ReactComponents = typeof ReactComponents.Type;

export const ProbeAttribute = Schema.String.check(Schema.isPattern(/^data-ui-grab-[a-z0-9]+$/));

/** Sent on selection so React fiber metadata is captured while the element is connected. */
export const ProbeRequest = Schema.Struct({
  probeAttribute: ProbeAttribute,
});
export type ProbeRequest = typeof ProbeRequest.Type;

export const ElementSummary = Schema.Struct({
  tag: Text(100),
  id: Schema.optional(Text(200)),
  classes: Schema.Array(Text(200)),
  role: Schema.optional(Text(100)),
  label: Schema.optional(Text(200)),
  text: Schema.optional(Text(200)),
});
export type ElementSummary = typeof ElementSummary.Type;

/** What the content script sends when the user saves a selection. */
export const GrabRequest = Schema.Struct({
  note: Text(2000),
  page: Schema.Struct({ title: Text(500), url: Text(4000) }),
  element: ElementSummary,
  locator: Schema.Array(LocatorHop),
  /** Probed at selection time while the element was still connected; untrusted, bounded on decode. */
  react: ReactComponents,
});
export type GrabRequest = typeof GrabRequest.Type;

export const Grab = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.Finite,
  note: GrabRequest.fields.note,
  page: GrabRequest.fields.page,
  element: ElementSummary,
  locator: GrabRequest.fields.locator,
  react: ReactComponents,
  /** Set when the grab is first copied; archived grabs show under the popup's Archived tab. */
  archivedAt: Schema.optional(Schema.Finite),
});
export type Grab = typeof Grab.Type;

export const PageAnnotation = Schema.Struct({
  id: Schema.String,
  note: Text(2000),
  locator: Schema.Array(LocatorHop),
});
export type PageAnnotation = typeof PageAnnotation.Type;

export const UpdateGrabNoteRequest = Schema.Struct({
  id: Schema.String,
  note: Text(2000),
});
export type UpdateGrabNoteRequest = typeof UpdateGrabNoteRequest.Type;

export const DeleteGrabRequest = Schema.Struct({ id: Schema.String });
export type DeleteGrabRequest = typeof DeleteGrabRequest.Type;

export const pageUrlKey = (url: string): string => {
  const parsed = URL.parse(url);
  if (!parsed) return url;
  return parsed.origin === "null"
    ? `${parsed.protocol}//${parsed.pathname}${parsed.search}`
    : `${parsed.origin}${parsed.pathname}${parsed.search}`;
};

export const grabStorageKey = (id: string) => `grab:${id}`;
