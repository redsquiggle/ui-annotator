# Chrome Web Store Submission Guide

Use this reference when filling out the Chrome Web Store Developer Dashboard for **UI Annotator**.

## Build the upload package

```sh
bun run package
```

Upload `ui-annotator.zip` (generated at the repository root with `manifest.json` at the archive root).

## Store listing

- **Name:** `UI Annotator`
- **Summary (113 / 132 chars):**
  `Grab page elements with a note, then copy a prompt with element details and DOM locators for a coding agent.`
- **Category:** `Developer Tools`
- **Language:** `English`
- **Homepage URL:** `https://github.com/redsquiggle/ui-annotator`
- **Support URL:** `https://github.com/redsquiggle/ui-annotator/issues`
- **Detailed description:**

```text
Pick any element on a web page, attach an optional note, and copy a clean text prompt for your coding agent.

HOW IT WORKS
1. Press Alt+Shift+C (Option+Shift+C on macOS), or open the side panel from the toolbar icon and click Select element.
2. Hover to inspect element box models or navigate the DOM with arrow keys, then click or press Enter to pick an element.
3. Add a note if you like and press Enter to save it locally.
4. Open the side panel to review grabs grouped by site, pick the ones you want, and click Copy prompt. Or press Alt+Shift+A on any page to copy all saved grabs for that site immediately.

WHAT EACH PROMPT INCLUDES
• Your note and the page URL
• Element tag, ID, classes, ARIA role, accessible label, and short text preview
• DOM XPath locators, including hops across same-origin iframes and shadow DOM
• React component names and source file paths on React development pages

PRIVATE & LOCAL-ONLY
Everything stays in your browser's local storage. UI Annotator makes zero network requests, collects no analytics, and requires no account.
```

## Graphic assets

All images are 24-bit RGB PNGs (no alpha channel), ready for direct upload:

- **Store icon (128×128):** `public/icons/icon-128.png`
- **Screenshots (1280×800):**
  1. `docs/store/screenshot-1-inspect.png` — Element picker with DevTools box-model overlay
  2. `docs/store/screenshot-2-note.png` — Note popover anchored to a selected element
  3. `docs/store/screenshot-3-side-panel.png` — Side panel listing grabs across sites ready to copy
- **Small promo tile (440×280):** `docs/store/promo-tile-440x280.png`

## Privacy practices

### Single purpose

> Lets developers select page elements with optional notes and copy a structured text prompt of element details and DOM locators to their clipboard for coding agents.

### Permission justifications

- **`sidePanel`:** Displays the persistent UI Annotator side panel where users view, select, copy, archive, and delete saved grabs organized by site.
- **`tabs`:** Reads the active tab's URL and listens for tab switches and navigations so the side panel can automatically follow the current site and match saved grabs to the active page.
- **`activeTab`:** Grants temporary access to the active tab when the user triggers the selection or copy-all keyboard shortcut, including when the user limits site access to "On click".
- **`scripting`:** Injects the element-picker overlay (`content.js`) on demand when the user starts selection, and runs a read-only React fiber probe in the page's main world when saving a grab to capture component names and dev source paths.
- **`storage`:** Saves the user's captured grabs and archived items locally in `chrome.storage.local` (restricted to trusted extension contexts).
- **`clipboardWrite`:** Copies the formatted grab prompt to the user's clipboard when they click Copy prompt or press the copy-all keyboard shortcut.
- **`offscreen`:** Creates a temporary offscreen document (`CLIPBOARD` reason) so the Manifest V3 service worker can write the formatted prompt to the clipboard when invoked via the `Alt+Shift+A` keyboard shortcut, then closes it immediately.
- **Host permissions (`http://*/*`, `https://*/*`):** Allows the persistent side panel to follow tab changes and start element selection on any web page the user is developing or inspecting without requiring a per-tab permission prompt.

### Remote code

- **Are you using remote code?** `No, I am not using Remote code`
- All JavaScript and CSS are bundled locally into `dist/` at build time.

### Data usage & certifications

- **Data collection:** Do not select any collected data types — UI Annotator never transmits user data off the device.
- **Certifications:** Check all three Chrome Web Store limited-use disclosures (no sale to third parties, no use unrelated to the single purpose, no creditworthiness/lending use).
- **Privacy Policy URL:** `https://github.com/redsquiggle/ui-annotator/blob/main/PRIVACY.md`
