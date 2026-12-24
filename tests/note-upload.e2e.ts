import { describe, test } from "@e2e-dev/web";
import { expect } from "e2e";

describe("note panel save", () => {
  test("saving hides the panel, failure restores the note, and retry succeeds", async ({ app, screen }) => {
    await app.open("/iframe.html?id=overlay-note-panel--save-retry&viewMode=story");
    const note = screen.getByLabel("Note (optional)");
    const panel = screen.getByRole("form", "Add a note to this grab");
    await note.fill("Make this button smaller");

    // Exact step: Enter in the note submits it, and the local save starts at once.
    await note.press("Enter");
    await expect(screen.getByRole("status")).toHaveText("Saving grab…");
    await expect(panel).not.toBeVisible();
    await expect(screen.getByRole("alert")).toContainText("Not saved: Couldn't save on this device", { timeout: 5000 });
    await expect(note).toHaveValue("Make this button smaller");

    await note.press("Enter");
    await expect(screen.getByRole("status")).toHaveText("Saving grab…");
    await expect(panel).not.toBeVisible();
    await expect(screen.getByText("Grab saved. Open UI Annotator to copy it.")).toBeVisible({ timeout: 5000 });
  });
});
