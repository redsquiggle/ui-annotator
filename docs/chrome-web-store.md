# Chrome Web Store Release & Submission Guide

Use this reference for automated releases and Chrome Web Store Developer Dashboard settings for **UI Annotator**.

## Pinned Chrome Web Store listing

- **Publisher ID:** `7622bfe5-20bd-4c0c-b493-789ff43c3a6d` (RED SQUIGGLE, UNIPESSOAL LDA)
- **Item ID:** `bempklmmfkhlohhncjhemgkbhkjnejfo`
- **Store listing:** `https://chromewebstore.google.com/detail/ui-annotator/bempklmmfkhlohhncjhemgkbhkjnejfo`
- **Developer Dashboard:** `https://chrome.google.com/webstore/devconsole/7622bfe5-20bd-4c0c-b493-789ff43c3a6d/bempklmmfkhlohhncjhemgkbhkjnejfo/edit`

The release publisher in `src/release/release.ts` enforces both IDs and submits with `publishType: "DEFAULT_PUBLISH"` only. It never enables `skipReview` or changes visibility settings.

## Automated releases

Merging verified changes to `main` runs `.forgejo/workflows/release.yml` on `isolated-linux` (gated behind `vars.DEPLOY_ENABLED == 'true'`). Each release:

1. Checks out the full `main` git history (shallow clones fail closed unless `--version` is explicitly passed).
2. Runs `bun run check`, `bun run lint`, and `bun run test`.
3. Derives a 4-segment Chrome version (`<major>.<minor>.<patch>.<commit-count>`) from `public/manifest.json` and `git rev-list --count HEAD`, and injects it into `dist/manifest.json` without editing tracked files or creating bot commits.
4. Builds a deterministic `ui-annotator.zip` (excluding `icons/icon.svg`, `.env*`, `*.map`, and key/secret files), validates MV3 manifest, required PNG icons (`16`, `32`, `48`, `128`), and entrypoints (`background.js`, `content.js`, `src/popup/popup.html`, `src/offscreen/offscreen.html`), and computes a normalized bundle SHA-256 digest (ignoring `manifest.json`'s `version`).
5. Reads OAuth credentials from OpenBao (`secret/data/squiggle-red/prod/ui-annotator`) via the `squiggle-red-ci` Cloudflare Access role.
6. Calls Chrome Web Store API v2 (`:fetchStatus`, `:upload`, async upload polling, `:publish`).
7. Persists the deployed normalized bundle SHA-256 to the Forgejo-private ref `refs/ci/deployed-chrome-web-store` only after `submitted`, `already_submitted`, or `already_published`. Because this ref is neither under `refs/heads/main` nor `refs/tags/*`, it does not mirror to GitHub.

### Local dry-run (no credentials or network)

```sh
bun run release:dry-run
```

Optionally override the derived version for preflight checks:

```sh
bun run release:dry-run -- --version 0.2.0.9999
```

Both commands print a machine-readable JSON summary (including `version`, `sha256`, `normalizedBundleSha256`, and archive size) to stdout.

### Local manual release with OpenBao

`.env.bao` maps `CHROME_WEB_STORE_CLIENT_ID`, `CHROME_WEB_STORE_CLIENT_SECRET`, and `CHROME_WEB_STORE_REFRESH_TOKEN` to `bao://secret/squiggle-red/prod/ui-annotator/GOOGLE_OAUTH_*` without adding private npm dependencies to `package.json`.

```sh
bao-env .env.bao -- bun run release
```

For a manual dashboard fallback, run `bun run release:dry-run` and upload the generated `ui-annotator.zip` (with `manifest.json` at the archive root) in the Developer Dashboard.

## One-time CI provisioning

Live CI releases stay disabled until all three steps below are complete:

1. **Store OAuth credentials in OpenBao** at `secret/squiggle-red/prod/ui-annotator` (authorized for scope `https://www.googleapis.com/auth/chromewebstore` on publisher `7622bfe5-20bd-4c0c-b493-789ff43c3a6d`):
   - `GOOGLE_OAUTH_CLIENT_ID`
   - `GOOGLE_OAUTH_CLIENT_SECRET`
   - `GOOGLE_OAUTH_REFRESH_TOKEN`
2. **Add Forgejo repository secret** `OPENBAO_CF_ACCESS_CLIENT_SECRET` on `redsquiggle/ui-annotator` containing the `squiggle-red-ci` Cloudflare Access service token secret (the client ID `44314ebd6c967f40e0ae32c446beb829.access` is already set in `.forgejo/workflows/release.yml`).
3. **Enable CI deployments** by setting Forgejo repository variable `DEPLOY_ENABLED=true` on `redsquiggle/ui-annotator`.

Ensure `FORGEJO_TOKEN` in Actions settings has write permission to push the private ref `refs/ci/deployed-chrome-web-store`.

## Recovery procedures

- **Different version already `PENDING_REVIEW`:** The publisher refuses to overwrite an active review for a different version. Wait for review to complete (or cancel it in the Developer Dashboard), then re-run the `Release Chrome Web Store` workflow via `workflow_dispatch`.
- **Exact version already `PENDING_REVIEW`, `STAGED`, or `PUBLISHED`:** The release exits cleanly (`already_submitted` or `already_published`) and updates `refs/ci/deployed-chrome-web-store` so subsequent docs-only commits skip as `unchanged`.
- **Async upload `FAILED` or timed out:** Inspect the Developer Dashboard upload status and re-run `workflow_dispatch`. No publish call is sent unless async upload processing reports `SUCCEEDED`.
- **Non-increasing version error:** Confirm the workflow did not run on a shallow clone and that the published/submitted version in the Developer Dashboard is lower than `<major>.<minor>.<patch>.<commit-count>`. If a higher version was uploaded manually, bump `public/manifest.json` accordingly.
- **Resetting or repairing the deployed digest ref:** Delete or force-update `refs/ci/deployed-chrome-web-store` on Forgejo (never create `refs/tags/*` tags or commits on `main`). When absent, the next run checks `:fetchStatus` directly.
- **Rotating OAuth credentials:** Update `GOOGLE_OAUTH_CLIENT_ID`, `GOOGLE_OAUTH_CLIENT_SECRET`, and/or `GOOGLE_OAUTH_REFRESH_TOKEN` in OpenBao at `secret/squiggle-red/prod/ui-annotator`. No repository change is needed.
- **Emergency stop:** Set Forgejo repository variable `DEPLOY_ENABLED=false`.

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
