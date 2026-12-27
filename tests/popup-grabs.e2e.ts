import { describe, test } from "@e2e-dev/web";
import { expect, type Screen } from "e2e";

describe("side panel grabs", () => {
  test("a long text list scrolls without moving the panel controls", async ({ app, screen }) => {
    await app.open("/iframe.html?id=popup--long-list&viewMode=story");
    await expect(screen.getByRole("listitem")).toHaveCount(16);
    await expect(screen.getByRole("img")).toHaveCount(0);
    await screen.getByRole("button", "Delete grab 16").tap();
    await screen.getByRole("button", "Cancel").tap();
    await expect(screen.getByRole("button", "Select element")).toBeVisible();
    await expect(screen.getByRole("listitem")).toHaveCount(16);
  });

  test("copying a grab archives it and reports only the count", async ({ app, screen }) => {
    await app.open("/iframe.html?id=popup--grabs&viewMode=story");
    await expect(screen.getByRole("heading", "UI Annotator")).toBeVisible();
    await screen.getByRole("checkbox", "Select all").check();
    await screen.getByRole("button", "Copy prompt").tap();
    await expect(screen.getByRole("status")).toHaveText("Copied a prompt for 1 grab and archived it.");
    await expect(screen.getByRole("listitem")).toHaveCount(0);
    await screen.getByRole("button", "Archived").tap();
    await expect(screen.getByRole("listitem")).toHaveCount(2);
  });

  // Exact steps: the model can't judge a confirm whose result is pending or fails on purpose,
  // and the dialog's initial focus is part of what's checked.
  const confirmDelete = async (screen: Screen) => {
    const dialog = screen.getByRole("dialog");
    await expect(dialog).toContainText("permanently removes this grab from this device.");
    // Deleting can't be undone, so the dialog opens on Cancel.
    await expect(dialog.getByRole("button", "Cancel")).toBeFocused();
    await dialog.getByRole("button", "Delete").tap();
  };

  test("a failed delete keeps the grab, and trying again deletes it", async ({ app, screen }) => {
    await app.open("/iframe.html?id=popup--delete-fails&viewMode=story");
    await expect(screen.getByRole("heading", "UI Annotator")).toBeVisible();
    await screen.getByRole("button", "Delete grab 1").tap();
    await confirmDelete(screen);
    await expect(screen.getByRole("alert")).toContainText("Couldn't delete grabs from this device");
    await expect(screen.getByRole("listitem")).toHaveCount(1);

    await screen.getByRole("button", "Delete grab 1").tap();
    await confirmDelete(screen);
    await expect(screen.getByRole("status")).toHaveText("Deleted 1 grab from this device.");
    await expect(screen.getByRole("listitem")).toHaveCount(0);
  });

  test("toggling outlines persists across views even with an invalid Settings template draft", async ({ app, screen }) => {
    await app.open("/iframe.html?id=popup--grabs&viewMode=story");
    const outlines = screen.getByRole("switch", "Outlines");
    await expect(outlines).toHaveAttribute("aria-checked", "true");
    await outlines.tap();
    await expect(outlines).toHaveAttribute("aria-checked", "false");

    await screen.getByRole("button", "Settings").tap();
    const itemTemplate = screen.getByLabel("Item template");
    await itemTemplate.fill("{{#note}}Broken");
    await expect(screen.getByRole("alert")).toContainText("Unclosed section");

    await outlines.tap();
    await expect(outlines).toHaveAttribute("aria-checked", "true");
    await expect(screen.getByRole("alert")).toContainText("Unclosed section");

    await screen.getByRole("button", "Saved").tap();
    await expect(outlines).toHaveAttribute("aria-checked", "true");
  });

  test("only rendered Saved grabs on the active page show the scroll-and-edit button", async ({ app, screen }) => {
    await app.open("/iframe.html?id=popup--open-grab-actions&viewMode=story");
    await expect(screen.getByRole("listitem")).toHaveCount(3);
    await expect(screen.getByRole("button", "Edit grab 1 on page")).toBeVisible();
    await expect(screen.getByRole("button", "Edit grab 2 on page")).toHaveCount(0);
    await expect(screen.getByRole("button", "Edit grab 3 on page")).toHaveCount(0);

    await screen.getByRole("button", "Archived").tap();
    await expect(screen.getByRole("listitem")).toHaveCount(1);
    await expect(screen.getByRole("button", "Edit grab 1 on page")).toHaveCount(0);
  });

  test("a failed open-grab action shows an error without losing grabs or selection", async ({ app, screen }) => {
    await app.open("/iframe.html?id=popup--open-grab-fails&viewMode=story");
    await screen.getByRole("checkbox", "Select all").check();
    await screen.getByRole("button", "Edit grab 1 on page").tap();
    await expect(screen.getByRole("alert")).toContainText("Couldn't open grab on this page");
    await expect(screen.getByRole("listitem")).toHaveCount(1);
    await expect(screen.getByRole("checkbox", "1 selected")).toBeChecked();
  });
});
