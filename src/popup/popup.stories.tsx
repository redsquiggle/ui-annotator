import { RegistryProvider } from "@effect/atom-react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { Atom } from "effect/reactivity";
import { useState } from "react";

import { DEFAULT_SETTINGS, type ShortcutCommand } from "../settings/settings.models.ts";
import { collectionStubLayer, type CollectionStubOptions, sampleGrabs } from "./collection.stub.layer.ts";
import { collectionRuntime } from "./popup.atoms.ts";
import { Popup } from "./popup.component.tsx";

const meta = {
  title: "Popup",
  parameters: { layout: "fullscreen" },
  render: (options: CollectionStubOptions) => (
    <RegistryProvider initialValues={[Atom.initialValue(collectionRuntime.layer, collectionStubLayer(options))]}>
      <Popup />
    </RegistryProvider>
  ),
} satisfies Meta<CollectionStubOptions>;

// oxlint-disable-next-line import/no-default-export -- Storybook reads stories from the default export.
export default meta;

type Story = StoryObj<typeof meta>;

const assertText = (actual: string, expected: string, label: string) => {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`);
  }
};

const assertIncludes = (actual: string, expected: string, label: string) => {
  if (!actual.includes(expected)) {
    throw new Error(`${label}: expected ${JSON.stringify(actual)} to include ${JSON.stringify(expected)}`);
  }
};

export const Grabs: Story = { args: {} };
export const Empty: Story = { args: { grabs: [] } };
/** The active tab's site has no grabs; "All sites" shows the rest. */
export const OtherSite: Story = { args: { activePageUrl: "https://example.com/" } };
/** Select a grab and copy: the failure keeps grabs and selection for a retry. */
export const CopyFails: Story = { args: { failCopy: true } };
/** Delete a grab: the first attempt fails and keeps it; trying again deletes it. */
export const DeleteFails: Story = { args: { failRemove: true } };
export const RestrictedPage: Story = { args: { failStart: true } };

export const Copied: Story = {
  args: {},
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("checkbox", { name: "Select all" }));
    await userEvent.click(canvas.getByRole("button", { name: "Copy prompt" }));
    await canvas.findByText("Copied a prompt for 1 grab and archived it.");
  },
};

export const ConfirmDelete: Story = {
  args: {},
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Delete grab 1" }));
  },
};

export const LongList: Story = {
  args: {
    grabs: Array.from({ length: 16 }, (_, index) => ({
      ...sampleGrabs[0]!,
      id: String(index),
      page: { title: `Checkout · Step ${index + 1}`, url: "http://localhost:5173/checkout" },
    })),
  },
};

export const Archived: Story = {
  args: {},
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Archived" }));
  },
};

export const AllSites: Story = {
  args: {},
  play: async ({ canvas, userEvent }) => {
    await canvas.findByRole("listitem");
    await userEvent.selectOptions(canvas.getByRole("combobox"), "all");
  },
};

export const Settings: Story = {
  args: {},
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Settings" }));
    await canvas.findByRole("heading", { name: "Copy template" });
    await canvas.findByText("Plain-text Mustache · Auto-saved locally");
    await canvas.findByText(/Make this button match the secondary style/);
    const archiveSwitch = canvas.getByRole("switch", { name: "Archive grabs after copying" });
    assertText(archiveSwitch.getAttribute("aria-checked") ?? "", "true", "archive switch default");
    await canvas.findByText("Copied grabs move to Archived.");
  },
};

export const Edited: Story = {
  args: {
    settings: {
      wrapperTemplate: "Review ({{count}})\n\n{{grabs}}",
      itemTemplate: "{{page.title}} → {{text}}\n{{note}}",
      archiveOnCopy: false,
      showOutlines: true,
    },
  },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Settings" }));
    await canvas.findByText(/Review \(1\)/);
    await canvas.findByText(/Checkout · Acme → Place order/);
    const archiveSwitch = canvas.getByRole("switch", { name: "Archive grabs after copying" });
    assertText(archiveSwitch.getAttribute("aria-checked") ?? "", "false", "archive switch off");
    await canvas.findByText("Copied grabs stay in Saved.");
  },
};

export const Invalid: Story = {
  args: {},
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Settings" }));
    const itemField = (await canvas.findByLabelText("Item template")) as HTMLTextAreaElement;
    await userEvent.clear(itemField);
    await userEvent.type(itemField, "{{{{#note}}Note: {{{{note}}");
    assertText(itemField.value, "{{#note}}Note: {{note}}", "invalid draft preserved");
    const alert = await canvas.findByRole("alert");
    assertIncludes(alert.textContent ?? "", "Unclosed section", "syntax alert");
    assertText(itemField.getAttribute("aria-invalid") ?? "", "true", "aria-invalid");
    assertText(itemField.getAttribute("aria-describedby") ?? "", alert.id, "aria-describedby");
    await canvas.findByText("Plain-text Mustache · Auto-save paused");
    await canvas.findByText("Fix the template to resume preview.");

    // Toggling archive-on-copy still persists while template draft is invalid.
    await userEvent.click(canvas.getByRole("switch", { name: "Archive grabs after copying" }));
    await canvas.findByText("Copied grabs stay in Saved.");
    await userEvent.click(canvas.getByRole("button", { name: "Saved" }));
    await userEvent.click(await canvas.findByRole("checkbox", { name: "Select all" }));
    await userEvent.click(canvas.getByRole("button", { name: "Copy prompt" }));
    await canvas.findByText("Copied a prompt for 1 grab (kept in Saved).");

    // Returning to Settings preserves the invalid draft.
    await userEvent.click(canvas.getByRole("button", { name: "Settings" }));
    await canvas.findByRole("alert");
  },
};

export const Variables: Story = {
  args: {},
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Settings" }));
    const [wrapperToggle, itemToggle] = await canvas.findAllByRole("button", { name: /Variables/ });
    await userEvent.click(wrapperToggle!);
    await userEvent.click(itemToggle!);
    await canvas.findByRole("button", { name: "{{count}}" });
    await canvas.findByRole("button", { name: "{{locator}}" });
    const wrapperField = canvas.getByLabelText("Wrapper template") as HTMLTextAreaElement;
    wrapperField.setSelectionRange(0, 0);
    await userEvent.click(canvas.getByRole("button", { name: "{{count}}" }));
    assertIncludes(wrapperField.value, "{{count}}", "inserted wrapper token");
  },
};

export const Unassigned: Story = {
  args: {
    shortcuts: [
      { name: "toggle-selection", description: "Select an element to grab", shortcut: undefined },
      { name: "copy-all", description: "Copy a prompt for this site's saved grabs", shortcut: undefined },
    ],
  },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Settings" }));
    await canvas.findByText(/No shortcut/);
    const unassigned = await canvas.findAllByText("Not assigned");
    assertText(String(unassigned.length), "2", "unassigned shortcut count");
  },
};

export const EmptyPrompt: Story = {
  args: {},
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Settings" }));
    const wrapperField = await canvas.findByLabelText("Wrapper template");
    await userEvent.clear(wrapperField);
    await canvas.findByText("Empty prompt");
  },
};

export const ShortcutHelp: Story = {
  args: {},
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Settings" }));
    await userEvent.click(await canvas.findByRole("button", { name: /Change shortcuts/ }));
    await canvas.findByText(
      (_, element) =>
        element?.tagName === "P" &&
        element.textContent === "Open chrome://extensions/shortcuts in Chrome to change bindings.",
    );
  },
};

export const ResetTemplates: Story = {
  args: {
    settings: {
      wrapperTemplate: "Custom ({{count}})\n{{grabs}}",
      itemTemplate: "- {{text}}",
      archiveOnCopy: false,
      showOutlines: true,
    },
  },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Settings" }));
    await canvas.findByText(/Custom \(1\)/);
    await userEvent.click(canvas.getByRole("button", { name: "Reset to defaults" }));
    const wrapperField = canvas.getByLabelText("Wrapper template") as HTMLTextAreaElement;
    const itemField = canvas.getByLabelText("Item template") as HTMLTextAreaElement;
    assertText(wrapperField.value, DEFAULT_SETTINGS.wrapperTemplate, "reset wrapper template");
    assertText(itemField.value, DEFAULT_SETTINGS.itemTemplate, "reset item template");
    const archiveSwitch = canvas.getByRole("switch", { name: "Archive grabs after copying" });
    assertText(archiveSwitch.getAttribute("aria-checked") ?? "", "false", "archiveOnCopy preserved after reset");
  },
};

export const CopiedFromArchived: Story = {
  args: {
    settings: {
      ...DEFAULT_SETTINGS,
      archiveOnCopy: false,
    },
  },
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Archived" }));
    await userEvent.click(await canvas.findByRole("checkbox", { name: "Select all" }));
    await userEvent.click(canvas.getByRole("button", { name: "Copy prompt" }));
    await canvas.findByText("Copied a prompt for 1 grab (kept in Archived).");
  },
};

const initialRefreshShortcuts = (): ReadonlyArray<ShortcutCommand> => [
  { name: "toggle-selection", description: "Select an element to grab", shortcut: "Alt+Shift+P" },
  { name: "copy-all", description: "Copy a prompt for this site's saved grabs", shortcut: "Alt+Shift+A" },
];

const focusRefreshSource: { commands: ReadonlyArray<ShortcutCommand> } = {
  commands: initialRefreshShortcuts(),
};

const settingsEntryRefreshSource: { commands: ReadonlyArray<ShortcutCommand> } = {
  commands: initialRefreshShortcuts(),
};

const findShortcutRowValue = (
  canvas: { getByRole: (role: string, options: { name: string }) => HTMLElement },
  label: string,
) => {
  const section = canvas.getByRole("heading", { name: "Keyboard shortcuts" }).closest("section");
  const row = Array.from(section?.querySelectorAll("li") ?? []).find((item) =>
    item.textContent?.startsWith(label),
  );
  if (!row) throw new Error(`Missing shortcut row for ${label}`);
  return row.textContent ?? "";
};

const waitForCondition = async (check: () => boolean, label: string) => {
  for (let i = 0; i < 60; i += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
};

const renderWithMutableShortcuts = (source: { commands: ReadonlyArray<ShortcutCommand> }) => () => {
  const [layer] = useState(() => {
    source.commands = initialRefreshShortcuts();
    return collectionStubLayer({
      readShortcuts: () => source.commands,
    });
  });
  return (
    <RegistryProvider initialValues={[Atom.initialValue(collectionRuntime.layer, layer)]}>
      <Popup />
    </RegistryProvider>
  );
};

export const ShortcutsRefreshOnFocus: Story = {
  render: renderWithMutableShortcuts(focusRefreshSource),
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Settings" }));
    await canvas.findByText("2 saved · Alt+Shift+P to select");
    assertIncludes(findShortcutRowValue(canvas, "Select element"), "AltShiftP", "initial toggle keycap");
    assertIncludes(findShortcutRowValue(canvas, "Copy all"), "AltShiftA", "initial copy-all keycap");

    focusRefreshSource.commands = [
      { name: "toggle-selection", description: "Select an element to grab", shortcut: "Ctrl+Shift+Y" },
      { name: "copy-all", description: "Copy a prompt for this site's saved grabs", shortcut: "" },
    ];
    await new Promise((resolve) => setTimeout(resolve, 50));
    await canvas.findByText("2 saved · Alt+Shift+P to select");
    assertIncludes(findShortcutRowValue(canvas, "Select element"), "AltShiftP", "stale toggle keycap before focus");
    assertIncludes(findShortcutRowValue(canvas, "Copy all"), "AltShiftA", "stale copy-all keycap before focus");

    window.dispatchEvent(new Event("focus"));
    await waitForCondition(
      () =>
        findShortcutRowValue(canvas, "Select element").includes("CtrlShiftY") &&
        findShortcutRowValue(canvas, "Copy all").includes("Not assigned") &&
        canvas.queryByText("2 saved · Ctrl+Shift+Y to select") !== null,
      "focus shortcut refresh",
    );
  },
};

export const ShortcutsRefreshOnSettingsEntry: Story = {
  render: renderWithMutableShortcuts(settingsEntryRefreshSource),
  play: async ({ canvas, userEvent }) => {
    await userEvent.click(await canvas.findByRole("button", { name: "Settings" }));
    await canvas.findByText("2 saved · Alt+Shift+P to select");
    assertIncludes(findShortcutRowValue(canvas, "Select element"), "AltShiftP", "initial toggle keycap");
    assertIncludes(findShortcutRowValue(canvas, "Copy all"), "AltShiftA", "initial copy-all keycap");

    await userEvent.click(canvas.getByRole("button", { name: "Saved" }));
    settingsEntryRefreshSource.commands = [
      { name: "toggle-selection", description: "Select an element to grab", shortcut: "Alt+Shift+K" },
      { name: "copy-all", description: "Copy a prompt for this site's saved grabs", shortcut: undefined },
    ];
    await new Promise((resolve) => setTimeout(resolve, 50));
    await canvas.findByText("2 saved · Alt+Shift+P to select");

    await userEvent.click(canvas.getByRole("button", { name: "Settings" }));
    await waitForCondition(
      () =>
        findShortcutRowValue(canvas, "Select element").includes("AltShiftK") &&
        findShortcutRowValue(canvas, "Copy all").includes("Not assigned") &&
        canvas.queryByText("2 saved · Alt+Shift+K to select") !== null,
      "Settings-entry shortcut refresh",
    );
  },
};

export const OutlinesToggle: Story = {
  args: {},
  play: async ({ canvas, userEvent }) => {
    const outlinesSwitch = await canvas.findByRole("switch", { name: "Outlines" });
    assertText(outlinesSwitch.getAttribute("aria-checked") ?? "", "true", "outlines default on");
    await userEvent.click(outlinesSwitch);
    assertText(outlinesSwitch.getAttribute("aria-checked") ?? "", "false", "outlines toggled off");

    // Toggling outlines still succeeds while Settings holds an invalid template draft.
    await userEvent.click(canvas.getByRole("button", { name: "Settings" }));
    const itemField = (await canvas.findByLabelText("Item template")) as HTMLTextAreaElement;
    await userEvent.clear(itemField);
    await userEvent.type(itemField, "{{{{#note}}Broken");
    const alert = await canvas.findByRole("alert");
    assertIncludes(alert.textContent ?? "", "Unclosed section", "syntax alert visible");

    await userEvent.click(canvas.getByRole("switch", { name: "Outlines" }));
    assertText(
      canvas.getByRole("switch", { name: "Outlines" }).getAttribute("aria-checked") ?? "",
      "true",
      "outlines toggled back on with invalid draft",
    );
    assertText(itemField.value, "{{#note}}Broken", "invalid draft preserved after outlines toggle");
    await canvas.findByRole("alert");
  },
};

/** Only the rendered Saved grab on the active page shows the one-click Edit button. */
export const OpenGrabActions: Story = {
  args: {
    activePageUrl: "http://localhost:5173/checkout",
    renderedGrabIds: [sampleGrabs[0]!.id, "4f1c2b7e-0000-4000-8000-000000000099"],
    grabs: [
      sampleGrabs[0]!,
      {
        ...sampleGrabs[0]!,
        id: "4f1c2b7e-0000-4000-8000-000000000004",
        createdAt: Date.UTC(2026, 9, 27, 10, 4),
        note: "Hidden modal element not currently rendered",
      },
      {
        ...sampleGrabs[2]!,
        id: "4f1c2b7e-0000-4000-8000-000000000005",
        createdAt: Date.UTC(2026, 9, 27, 10, 3),
        note: "Saved grab on another page",
        archivedAt: undefined,
      },
      {
        ...sampleGrabs[0]!,
        id: "4f1c2b7e-0000-4000-8000-000000000099",
        createdAt: Date.UTC(2026, 9, 27, 9, 45),
        note: "Archived grab on the same page",
        archivedAt: Date.UTC(2026, 9, 27, 9, 55),
      },
    ],
  },
};

/** Clicking Edit when the element can't be opened shows a footer error and keeps grabs and selection. */
export const OpenGrabFails: Story = {
  args: {
    activePageUrl: "http://localhost:5173/checkout",
    renderedGrabIds: [sampleGrabs[0]!.id],
    failOpenGrab: true,
  },
};
