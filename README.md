# UI Annotator

Pick any page element in Chrome, attach an optional note, and copy a structured prompt with element details, React component metadata, and DOM locators for your coding agent.

Everything stays local in your browser. Nothing is uploaded, no network requests are made, and no sign-in is required. See [PRIVACY.md](PRIVACY.md) for details.

## Install

UI Annotator requires Chrome 129 or newer.

### Build and load unpacked

```sh
bun install
bun run build
```

1. Open `chrome://extensions` and enable **Developer mode**.
2. Click **Load unpacked** and select the generated `dist` folder.

To create a Chrome Web Store upload bundle (`ui-annotator.zip`), run `bun run package`.

## Use

1. On any web page, press **Alt+Shift+C** (`⌥⇧C` on macOS), or click the toolbar icon to open the side panel and choose **Select element**.
2. Hover to inspect each element's box model, then click to select. Arrow keys move between elements and **Enter** selects.
3. Add an optional note and press **Enter** to save (`Shift+Enter` inserts a new line; **Esc** cancels).
4. In the side panel, check the grabs you want and choose **Copy prompt**. Copied grabs move to the **Archived** tab, where you can copy them again or delete them.
5. **Delete** permanently removes a grab from your device.
6. Press **Alt+Shift+A** (`⌥⇧A` on macOS) on a page to copy all saved grabs for that site without opening the side panel. The toolbar badge briefly shows the count.

The side panel follows the active tab until you choose a specific site; select **Follow tab** to resume.

The picker works inside same-origin iframes (such as Storybook previews) and shadow DOM. On React pages in development mode, grabs also include component names and source paths. Customize keyboard shortcuts at `chrome://extensions/shortcuts`.

Chrome restricts extensions on internal browser pages (such as `chrome://` pages and the Chrome Web Store). Triggering the shortcut there shows `!` on the toolbar icon.

## Develop

```sh
bun install
bun run build      # builds dist/
bun run package    # builds dist/ and zips ui-annotator.zip for Chrome Web Store
bun run storybook  # previews the overlay and side panel on http://localhost:6007
bun run check && bun run lint && bun run test
```

After running `bun run build`, reload the extension in `chrome://extensions`.

Browser end-to-end tests against Storybook can be run with `bun run e2e run` (requires `TYPESAFE_AI_API_KEY` in your environment).

## Credits & License

React component detection is adapted from [React Grab](https://github.com/aidenybai/react-grab) and [bippy](https://github.com/aidenybai/bippy) (MIT).

Licensed under the [MIT License](LICENSE).
