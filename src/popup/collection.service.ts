import { Context, Effect, Schema, type Stream } from "effect";

import type { Grab } from "../grab/grab.models.ts";
import { grabPrompt } from "../grab/grab.prompt.ts";

export class CollectionError extends Schema.TaggedError<CollectionError>()("CollectionError", {
  message: Schema.String,
}) {}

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
  }
>()("ui-annotator/Collection") {}

/** Writes a prompt, then archives the grabs. */
export const copyGrabs = Effect.fnUntraced(function* (grabs: ReadonlyArray<Grab>) {
  const collection = yield* Collection;
  yield* collection.writeClipboard(grabPrompt(grabs));
  // The prompt is already on the clipboard; a failed archive only leaves the grabs under Saved.
  yield* collection.archive(grabs).pipe(Effect.ignore);
  return { count: grabs.length };
});
