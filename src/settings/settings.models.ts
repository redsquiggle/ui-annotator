import { Effect, Option, Schema } from "effect";
import Mustache from "mustache";

export const SETTINGS_STORAGE_KEY = "settings:v1";
export const SHORTCUT_URL = "chrome://extensions/shortcuts";

export const DEFAULT_WRAPPER_TEMPLATE = "I selected these UI elements in Chrome.\n\n{{grabs}}";

export const DEFAULT_ITEM_TEMPLATE = [
  "## Grab {{index}}",
  "Note: {{note}}{{^note}}(none){{/note}}",
  "Page: {{page.title}}{{^page.title}}(untitled){{/page.title}} <{{page.url}}>",
  "Element: {{element}}",
  "{{#react}}",
  "React components (innermost first): {{react}}",
  "{{/react}}",
  "DOM locator: {{locator}}",
].join("\n");

export const WRAPPER_VARIABLES = ["grabs", "count"] as const;
export const ITEM_VARIABLES = [
  "index",
  "note",
  "page.title",
  "page.url",
  "element",
  "tag",
  "id",
  "classes",
  "role",
  "label",
  "text",
  "react",
  "locator",
] as const;

export const Settings = Schema.Struct({
  wrapperTemplate: Schema.String,
  itemTemplate: Schema.String,
  archiveOnCopy: Schema.Boolean,
  showOutlines: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
});
export type Settings = typeof Settings.Type;

export const DEFAULT_SETTINGS: Settings = {
  wrapperTemplate: DEFAULT_WRAPPER_TEMPLATE,
  itemTemplate: DEFAULT_ITEM_TEMPLATE,
  archiveOnCopy: true,
  showOutlines: true,
};

export type ShortcutCommand = {
  readonly name: "toggle-selection" | "copy-all";
  readonly description: string;
  readonly shortcut: string | undefined;
};

const decodeSettingsOption = Schema.decodeUnknownOption(Settings);

/** Decodes stored settings, falling back to {@link DEFAULT_SETTINGS} for missing or malformed values. */
export const decodeSettings = (raw: unknown): Settings => {
  const decoded = decodeSettingsOption(raw);
  if (Option.isNone(decoded)) return DEFAULT_SETTINGS;
  const settings = decoded.value;
  if (
    validateTemplate(settings.wrapperTemplate) !== undefined ||
    validateTemplate(settings.itemTemplate) !== undefined
  ) {
    return DEFAULT_SETTINGS;
  }
  return settings;
};

/** Renders a Mustache template as plain text without HTML escaping. */
export const renderMustache = (template: string, view: object): Effect.Effect<string, string> =>
  Effect.try({
    try: () => Mustache.render(template, view, undefined, { escape: (text) => text }),
    catch: (cause) => (cause instanceof Error ? cause.message : "Check the Mustache tags."),
  });

/** Returns a syntax error message for malformed Mustache templates, or `undefined` when valid. */
export const validateTemplate = (template: string): string | undefined =>
  Effect.try({
    try: () => {
      Mustache.parse(template);
    },
    catch: (cause) => (cause instanceof Error ? cause.message : "Check the Mustache tags."),
  }).pipe(
    Effect.match({
      onFailure: (error) => error,
      onSuccess: () => undefined,
    }),
    Effect.runSync,
  );
