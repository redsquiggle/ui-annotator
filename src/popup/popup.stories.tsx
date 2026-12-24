import { RegistryProvider } from "@effect/atom-react";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { Atom } from "effect/reactivity";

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
    await canvas.findByText(/Copied a prompt/);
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
