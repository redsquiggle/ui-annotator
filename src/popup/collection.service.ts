import { Context, Effect, Option, Schema, Stream } from "effect";

import type { Grab } from "../grab/grab.models.ts";
import { grabPrompt } from "../grab/grab.prompt.ts";
import {
  DEFAULT_SETTINGS,
  type Settings,
  type ShortcutCommand,
  validateTemplate,
} from "../settings/settings.models.ts";

export class CollectionError extends Schema.TaggedError<CollectionError>()("CollectionError", {
  message: Schema.String,
}) {}

export type CollectionOutlineOperations = {
  /** Saved grab IDs currently rendered in the active tab (empty on restricted/unmatched pages). */
  readonly renderedGrabIds: Stream.Stream<ReadonlySet<string>>;
  /** Persists showOutlines without disturbing unsaved Settings template drafts. */
  readonly setShowOutlines: (show: boolean) => Effect.Effect<void, CollectionError>;
  /** Scrolls to a Saved grab on the active tab and opens its edit dialog. */
  readonly openGrabOnPage: (grab: Grab) => Effect.Effect<void, CollectionError>;
};

/**
 * The browser operations the panel needs.
 *
 * @see {@link collectionChromeLayer}
 * @see {@link collectionStubLayer}
 */
export class Collection extends Context.Service<
  Collection,
  {
    /** Saved grabs, newest first, re-emitted on every change. */
    readonly grabs: Stream.Stream<ReadonlyArray<Grab>, CollectionError>;
    readonly remove: (ids: ReadonlyArray<string>) => Effect.Effect<void, CollectionError>;
    /** Marks grabs archived; already archived grabs keep their original time. */
    readonly archive: (grabs: ReadonlyArray<Grab>) => Effect.Effect<void, CollectionError>;
    readonly writeClipboard: (text: string) => Effect.Effect<void, CollectionError>;
    /** Starts picking in the active tab. */
    readonly startSelection: Effect.Effect<void, CollectionError>;
    readonly shortcut: Effect.Effect<string | undefined>;
    /** Live URL of the active tab; undefined where Chrome hides it. */
    readonly activePageUrl: Stream.Stream<string | undefined>;
    /** Local settings, re-emitted on every change. */
    readonly settings: Stream.Stream<Settings>;
    /** Validates templates and persists settings locally. */
    readonly saveSettings: (settings: Settings) => Effect.Effect<void, CollectionError>;
    /** Current MV3 command bindings for selection and copy-all. */
    readonly shortcuts: Effect.Effect<ReadonlyArray<ShortcutCommand>>;
    /** Opens Chrome's extension shortcuts page. */
    readonly openShortcuts: Effect.Effect<void, CollectionError>;
  } & CollectionOutlineOperations
>()("ui-annotator/Collection") {}

/** Validates Mustache syntax for both settings templates. */
export const validateSettingsTemplates = (settings: Settings): Effect.Effect<void, CollectionError> => {
  const wrapperError = validateTemplate(settings.wrapperTemplate);
  if (wrapperError !== undefined) {
    return Effect.fail(new CollectionError({ message: `Wrapper template: ${wrapperError}` }));
  }
  const itemError = validateTemplate(settings.itemTemplate);
  if (itemError !== undefined) {
    return Effect.fail(new CollectionError({ message: `Item template: ${itemError}` }));
  }
  return Effect.void;
};

/** Writes a prompt using saved settings, then archives the grabs when enabled. */
export const copyGrabs = Effect.fnUntraced(function* (grabs: ReadonlyArray<Grab>) {
  const collection = yield* Collection;
  const settings = Option.getOrElse(yield* Stream.runHead(collection.settings), () => DEFAULT_SETTINGS);
  yield* collection.writeClipboard(grabPrompt(grabs, settings));
  if (settings.archiveOnCopy) {
    // The prompt is already on the clipboard; a failed archive only leaves the grabs under Saved.
    yield* collection.archive(grabs).pipe(Effect.ignore);
  }
  return { count: grabs.length, archived: settings.archiveOnCopy };
});
