import { Effect, Stream } from "effect";
import { Atom } from "effect/reactivity";

import type { Grab } from "../grab/grab.models.ts";
import type { Settings } from "../settings/settings.models.ts";
import { collectionChromeLayer } from "./collection.chrome.layer.ts";
import { Collection, copyGrabs } from "./collection.service.ts";
import type { SettingsSaveToken } from "./popup.settings.ts";

/** Storybook swaps the layer via `Atom.initialValue(collectionRuntime.layer, stub)`. */
export const collectionRuntime = Atom.runtime(collectionChromeLayer);

export type PopupView = "saved" | "archived" | "settings";

export type SettingsSaveRequest = {
  readonly settings: Settings;
  readonly token: SettingsSaveToken;
};

export type SettingsSaveError = {
  readonly message: string;
  readonly token: SettingsSaveToken;
};

export const grabsAtom = collectionRuntime.atom(Stream.unwrap(Collection.useSync(({ grabs }) => grabs)));

export const shortcutAtom = collectionRuntime.atom(Collection.use(({ shortcut }) => shortcut));

export const activePageUrlAtom = collectionRuntime.atom(Stream.unwrap(Collection.useSync(({ activePageUrl }) => activePageUrl)));

export const settingsAtom = collectionRuntime.atom(
  Stream.unwrap(Collection.useSync(({ settings }) => settings)),
);

export const shortcutsAtom = collectionRuntime.atom(
  Collection.use(({ shortcuts }) => shortcuts),
);

export const saveSettingsAtom = collectionRuntime.fn(({ settings, token }: SettingsSaveRequest) =>
  Collection.use(({ saveSettings }) =>
    saveSettings(settings).pipe(
      Effect.mapError((error): SettingsSaveError => ({ message: error.message, token })),
    ),
  ),
);

export const openShortcutsAtom = collectionRuntime.fn(() =>
  Collection.use(({ openShortcuts }) => openShortcuts),
);

export const selectedAtom = Atom.make<ReadonlySet<string>>(new Set<string>());

/** Which view the panel shows: saved grabs, archived grabs, or settings. */
export const viewAtom = Atom.make<PopupView>("saved");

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

export const renderedGrabIdsAtom = collectionRuntime.atom(
  Stream.unwrap(Collection.useSync(({ renderedGrabIds }) => renderedGrabIds)),
);

export const setShowOutlinesAtom = collectionRuntime.fn((show: boolean) =>
  Collection.use(({ setShowOutlines }) => setShowOutlines(show)),
);

export const openGrabOnPageAtom = collectionRuntime.fn((grab: Grab) =>
  Collection.use(({ openGrabOnPage }) => openGrabOnPage(grab)),
);
