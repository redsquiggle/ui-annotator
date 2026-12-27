import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";

import { AnnotationOutline, Inspect, NotePanel, PickerHint, Selection, Toast } from "./overlay.component.tsx";

const anchor = { x: 120, y: 80, width: 180, height: 44 };

const meta = {
  title: "Overlay/Note panel",
  component: NotePanel,
  args: {
    name: "div.composition-board__styles.header",
    size: "378 × 28",
    saving: false,
    onSave: (note: string) => console.info("save", JSON.stringify(note)),
    onCancel: () => console.info("cancel"),
  },
  render: (args) => (
    <>
      {!args.saving && <PickerHint />}
      {!args.saving && <Selection rect={anchor} />}
      <NotePanel {...args} />
    </>
  ),
} satisfies Meta<typeof NotePanel>;

// oxlint-disable-next-line import/no-default-export -- Storybook reads stories from the default export.
export default meta;

type Story = StoryObj<typeof meta>;

export const Editing: Story = {};
export const EditMode: Story = {
  args: {
    mode: "edit",
    initialNote: "Align this heading with the primary action below.",
    onDelete: () => console.info("delete"),
  },
  render: (args) => (
    <>
      {!args.saving && !args.deleting && <Selection rect={anchor} />}
      <NotePanel {...args} />
    </>
  ),
};
export const EditModeDeleting: Story = {
  args: {
    mode: "edit",
    initialNote: "Align this heading with the primary action below.",
    deleting: true,
    onDelete: () => console.info("delete"),
  },
  render: (args) => <NotePanel {...args} />,
};
export const Deleted: Story = { render: () => <Toast message="Grab deleted." /> };
export const PersistentOutlines: Story = {
  render: () => (
    <>
      <AnnotationOutline id="middle" rect={anchor} onEdit={(id) => console.info("edit", id)} />
      <AnnotationOutline
        id="top-right-edge"
        rect={{ x: Math.max(0, (typeof window === "undefined" ? 1280 : window.innerWidth) - 180), y: 0, width: 180, height: 48 }}
        onEdit={(id) => console.info("edit", id)}
      />
      <AnnotationOutline
        id="lower"
        rect={{ x: 80, y: 260, width: 240, height: 56 }}
        onEdit={(id) => console.info("edit", id)}
      />
    </>
  ),
};
export const Saving: Story = { args: { saving: true } };
export const Saved: Story = { render: () => <Toast message="Grab saved. Open UI Annotator to copy it." /> };
const saveError = "Not saved: Couldn't save on this device. Try again.";
export const Failed: Story = { args: { error: saveError } };

/** The draft survives a failed local save and closes on retry success. */
const RetryFlow = () => {
  const [state, setState] = useState<{ saving: boolean; error?: string; attempts: number; saved: boolean }>({
    saving: false,
    attempts: 0,
    saved: false,
  });
  const save = () => {
    setState((current) => ({ ...current, saving: true, error: undefined }));
    setTimeout(
      () =>
        setState(({ attempts }) =>
          attempts === 0
            ? { saving: false, attempts: 1, saved: false, error: saveError }
            : { saving: false, attempts: attempts + 1, saved: true },
        ),
      1500,
    );
  };
  return state.saved ? (
    <Toast message="Grab saved. Open UI Annotator to copy it." />
  ) : (
    <>
      {!state.saving && <Selection rect={anchor} />}
      <NotePanel
        name="button.btn"
        size="180 × 44"
        saving={state.saving}
        error={state.error}
        onSave={save}
        onCancel={() => console.info("cancel")}
      />
    </>
  );
};
export const SaveRetry: Story = { render: () => <RetryFlow /> };
export const Hovering: Story = {
  render: () => (
    <>
      <PickerHint />
      <Inspect
        rect={anchor}
        box={{ margin: [8, 16, 8, 16], border: [1, 1, 1, 1], padding: [6, 12, 6, 12] }}
        name="div.composition-board__styles.header-with-a-very-long-class-name"
        size="180 × 44"
      />
      <Toast message="Grab saved. Open UI Annotator to copy it." />
    </>
  ),
};
