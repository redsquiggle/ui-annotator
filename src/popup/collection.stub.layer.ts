import { Effect, Layer, Ref, Stream, SubscriptionRef } from "effect";

import type { Grab } from "../grab/grab.models.ts";
import { DEFAULT_SETTINGS, type Settings, type ShortcutCommand } from "../settings/settings.models.ts";
import { Collection, CollectionError, validateSettingsTemplates } from "./collection.service.ts";

export const sampleGrabs: ReadonlyArray<Grab> = [
  {
    id: "4f1c2b7e-0000-4000-8000-000000000001",
    createdAt: Date.UTC(2026, 9, 27, 10, 5),
    note: "Make this button match the secondary style",
    page: { title: "Checkout · Acme", url: "http://localhost:5173/checkout" },
    element: { tag: "button", classes: ["btn", "btn-primary"], text: "Place order" },
    locator: [{ root: "document", xpath: "/html[1]/body[1]/main[1]/form[1]/button[2]" }],
    react: [
      { name: "Button", source: "http://localhost:5173/src/ui/Button.tsx:14:3" },
      { name: "CheckoutForm" },
    ],
  },
  {
    id: "4f1c2b7e-0000-4000-8000-000000000002",
    createdAt: Date.UTC(2026, 9, 27, 10, 2),
    note: "",
    page: { title: "Button – Primary ⋅ Storybook", url: "http://localhost:6006/?path=/story/button--primary" },
    element: { tag: "span", classes: [], role: "img", label: "Close" },
    locator: [
      { root: "document", xpath: "/html[1]/body[1]/div[1]/iframe[1]" },
      { root: "frame", xpath: "/html[1]/body[1]/my-dialog[1]" },
      { root: "shadow-root", xpath: "/div[1]/span[1]" },
    ],
    react: [],
  },
  {
    id: "4f1c2b7e-0000-4000-8000-000000000003",
    createdAt: Date.UTC(2026, 9, 27, 9, 40),
    note: "Tighten the spacing between the price and the label",
    page: { title: "Cart · Acme", url: "http://localhost:5173/cart" },
    element: { tag: "div", classes: ["price-row"] },
    locator: [{ root: "document", xpath: "/html[1]/body[1]/main[1]/section[1]/div[3]" }],
    react: [{ name: "PriceRow" }],
    archivedAt: Date.UTC(2026, 9, 27, 9, 50),
  },
];

const defaultStubShortcuts: ReadonlyArray<ShortcutCommand> = [
  {
    name: "toggle-selection",
    description: "Select an element to grab",
    shortcut: "Alt+Shift+C",
  },
  {
    name: "copy-all",
    description: "Copy a prompt for this site's saved grabs",
    shortcut: "Alt+Shift+A",
  },
];

export type CollectionStubOutlineOptions = {
  readonly renderedGrabIds?: ReadonlyArray<string>;
  readonly failOpenGrab?: boolean;
};

export type CollectionStubOptions = {
  readonly grabs?: ReadonlyArray<Grab>;
  readonly failCopy?: boolean;
  readonly failRemove?: boolean;
  readonly failStart?: boolean;
  readonly activePageUrl?: string;
  readonly settings?: Settings;
  readonly shortcuts?: ReadonlyArray<ShortcutCommand>;
  readonly readShortcuts?: () => ReadonlyArray<ShortcutCommand>;
} & CollectionStubOutlineOptions;

/** In-memory Collection for Storybook. @see {@link Collection} */
export const collectionStubLayer = ({
  grabs = sampleGrabs,
  failCopy = false,
  failRemove = false,
  failStart = false,
  activePageUrl = "http://localhost:5173/cart",
  settings = DEFAULT_SETTINGS,
  shortcuts = defaultStubShortcuts,
  readShortcuts,
  renderedGrabIds = [],
  failOpenGrab = false,
}: CollectionStubOptions = {}) =>
  Layer.effect(Collection)(
    Effect.gen(function* () {
      const store = yield* SubscriptionRef.make(grabs);
      const settingsStore = yield* SubscriptionRef.make(settings);
      const removeFailure = yield* Ref.make(failRemove);
      const dropEntries = (ids: ReadonlyArray<string>) =>
        SubscriptionRef.update(store, (all) => all.filter(({ id }) => !ids.includes(id)));
      return Collection.of({
        grabs: SubscriptionRef.changes(store),
        archive: (archived) => {
          const archivedAt = Date.now();
          const ids = new Set(archived.map(({ id }) => id));
          return SubscriptionRef.update(store, (all) =>
            all.map((grab) => (ids.has(grab.id) ? { ...grab, archivedAt: grab.archivedAt ?? archivedAt } : grab)),
          );
        },
        remove: (ids) =>
          Effect.gen(function* () {
            yield* Effect.sleep("600 millis");
            if (yield* Ref.getAndSet(removeFailure, false)) {
              return yield* new CollectionError({ message: "Couldn't delete grabs from this device" });
            }
            yield* dropEntries(ids);
          }),
        writeClipboard: () =>
          failCopy
            ? Effect.fail(new CollectionError({ message: "Couldn't copy to the clipboard (document is not focused)" }))
            : Effect.sleep("400 millis"),
        startSelection: failStart
          ? Effect.fail(new CollectionError({ message: "Use the selection shortcut on a new tab. Chrome blocks selection on browser and store pages" }))
          : Effect.void,
        shortcut: Effect.succeed("⌥⇧C"),
        activePageUrl: Stream.succeed(activePageUrl),
        settings: SubscriptionRef.changes(settingsStore),
        saveSettings: (next) =>
          validateSettingsTemplates(next).pipe(
            Effect.andThen(() => SubscriptionRef.set(settingsStore, next)),
          ),
        shortcuts: Effect.sync(() =>
          (readShortcuts ? readShortcuts() : shortcuts).map((command) => ({
            ...command,
            shortcut: command.shortcut || undefined,
          })),
        ),
        openShortcuts: Effect.fail(
          new CollectionError({ message: "Open chrome://extensions/shortcuts in Chrome to change bindings." }),
        ),
        renderedGrabIds: Stream.succeed(new Set(renderedGrabIds)),
        setShowOutlines: (show) =>
          SubscriptionRef.update(settingsStore, (current) => ({ ...current, showOutlines: show })),
        openGrabOnPage: () =>
          failOpenGrab
            ? Effect.fail(
                new CollectionError({
                  message: "Couldn't open grab on this page (Could not find this element on the page.)",
                }),
              )
            : Effect.void,
      });
    }),
  );
