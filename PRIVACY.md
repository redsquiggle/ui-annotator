# Privacy Policy — UI Annotator

Last updated: December 24, 2026

UI Annotator is a local-only Chrome extension. It does not collect, transmit, or sell any personal or browsing data.

## Data Processed Locally

When you actively use UI Annotator, the extension reads only the information needed to build your prompt:

- **Active tab URL and title**, so the side panel can group saved grabs by site and follow the active tab.
- **Selected element details**, including tag name, ID, CSS classes, ARIA role, accessible label, a short text snippet, DOM/iframe/shadow-DOM XPath locators, and React component metadata (component names and source file paths when present in development builds).
- **Notes** you type when saving a grab.

## Storage and Retention

- All saved and archived grabs, along with your local settings (prompt templates and copy behavior), are stored solely in your browser via `chrome.storage.local`, restricted to trusted extension contexts (`TRUSTED_CONTEXTS`) so web pages cannot read them.
- Nothing is sent to external servers. The extension makes no network requests, runs no analytics or telemetry, and requires no account or sign-in.
- Clipboard writes occur only when you click **Copy prompt** or press the copy keyboard shortcut.
- You can permanently delete any grab from the side panel at any time, or uninstall the extension to remove all stored data.

## Contact

Questions or privacy requests can be opened on GitHub: https://github.com/redsquiggle/ui-annotator/issues
