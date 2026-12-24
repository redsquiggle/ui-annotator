import { Effect, Stream } from "effect";
import { Atom } from "effect/reactivity";

import { collectionChromeLayer } from "./collection.chrome.layer.ts";
import { Collection, copyGrabs } from "./collection.service.ts";

/** Storybook swaps the layer via `Atom.initialValue(collectionRuntime.layer, stub)`. */
export const collectionRuntime = Atom.runtime(collectionChromeLayer);

export const grabsAtom = collectionRuntime.atom(Stream.unwrap(Collection.useSync(({ grabs }) => grabs)));

export const shortcutAtom = collectionRuntime.atom(Collection.use(({ shortcut }) => shortcut));

export const activePageUrlAtom = collectionRuntime.atom(Stream.unwrap(Collection.useSync(({ activePageUrl }) => activePageUrl)));

export const selectedAtom = Atom.make<ReadonlySet<string>>(new Set<string>());

/** Which list the panel shows: grabs not yet copied, or archived ones. */
export const archivedViewAtom = Atom.make(false);

/** Origin shown in the list; undefined means "the active tab's origin". */
export const originFilterAtom = Atom.make<string | undefined>(undefined);

export const copyAtom = collectionRuntime.fn(copyGrabs);

/** Grabs waiting for the user to confirm deletion. */
export const pendingDeleteAtom = Atom.make<ReadonlyArray<string> | undefined>(undefined);

/** Resolves with how many grabs were deleted. */
export const removeAtom = collectionRuntime.fn((ids: ReadonlyArray<string>) =>
  Collection.use(({ remove }) => remove(ids).pipe(Effect.as(ids.length))),
);

export const startAtom = collectionRuntime.fn(() =>
  Collection.use(({ startSelection }) => startSelection),
);
