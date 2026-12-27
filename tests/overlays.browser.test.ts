import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";

const contentScriptPath = resolve(import.meta.dir, "../dist/content.js");
const systemChromePath = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

type SavedGrab = {
  note: string;
  element: { tag: string; id?: string; text?: string };
  locator: Array<{ root: string; xpath: string }>;
  react: Array<{ name: string; source?: string }>;
};

type UpdatedGrab = { id: string; note: string };
type DeletedGrab = { id: string };

const launchBrowser = async () => {
  const executablePath = process.env.CHROME_PATH || (existsSync(systemChromePath) ? systemChromePath : undefined);
  return chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
  });
};

const installExtensionHarness = async (page: Page) => {
  await page.addInitScript(() => {
    const roots = new WeakMap<Element, ShadowRoot>();
    const originalAttachShadow = Element.prototype.attachShadow;
    Element.prototype.attachShadow = function (init: ShadowRootInit) {
      const root = originalAttachShadow.call(this, init);
      roots.set(this, root);
      return root;
    };
    const saved: Array<unknown> = [];
    const updated: Array<unknown> = [];
    const deleted: Array<unknown> = [];
    const probes: Array<{ attribute: string; foundTarget: boolean }> = [];
    const listeners: Array<(message: unknown, sender: unknown, respond: (response?: unknown) => void) => boolean | void> = [];
    const win = window as unknown as Record<string, unknown>;
    win.__savedGrabs = saved;
    win.__updatedGrabs = updated;
    win.__deletedGrabs = deleted;
    win.__probeCalls = probes;
    win.__nextProbeReact = [];
    win.__messageListeners = listeners;
    win.__failNextUpdate = null;
    win.__failNextDelete = null;
    win.__shadowRoot = (el: Element) => roots.get(el) ?? null;
    win.__dispatchContentCommand = (command: unknown) =>
      new Promise((resolve) => {
        let responded = false;
        const respond = (response?: unknown) => {
          if (!responded) {
            responded = true;
            resolve(response);
          }
        };
        for (const listener of listeners) {
          const keepOpen = listener(command, { frameId: 0 }, respond);
          if (!keepOpen && responded) return;
        }
        if (!responded) resolve(undefined);
      });
    win.chrome = {
      dom: {
        openOrClosedShadowRoot: (el: Element) => roots.get(el) ?? null,
      },
      runtime: {
        onMessage: {
          addListener: (listener: (message: unknown, sender: unknown, respond: (response?: unknown) => void) => boolean | void) => {
            listeners.push(listener);
          },
          removeListener: (listener: (message: unknown, sender: unknown, respond: (response?: unknown) => void) => boolean | void) => {
            const index = listeners.indexOf(listener);
            if (index !== -1) listeners.splice(index, 1);
          },
        },
        sendMessage: async (message: { type?: string; request?: unknown; probeAttribute?: string }) => {
          if (message?.type === "probe") {
            const attr = String(message.probeAttribute ?? "");
            probes.push({
              attribute: attr,
              foundTarget: Boolean(attr && document.querySelector(`[${attr}="target"]`)),
            });
            return { ok: true, react: win.__nextProbeReact };
          }
          if (message?.type === "grab") {
            saved.push(message.request);
            return { ok: true };
          }
          if (message?.type === "update-grab-note") {
            if (win.__failNextUpdate) {
              const err = win.__failNextUpdate;
              win.__failNextUpdate = null;
              return { ok: false, message: String(err) };
            }
            updated.push(message.request);
            return { ok: true };
          }
          if (message?.type === "delete-grab") {
            if (win.__failNextDelete) {
              const err = win.__failNextDelete;
              win.__failNextDelete = null;
              return { ok: false, message: String(err) };
            }
            deleted.push(message.request);
            return { ok: true };
          }
          return { ok: false, message: "Unexpected message" };
        },
      },
    };
  });
};

const injectContentScript = async (page: Page) => {
  await page.addScriptTag({ path: contentScriptPath });
  await page.waitForTimeout(60);
};

const dispatchCommand = async <T = { ok: boolean; message?: string; ids?: Array<string> }>(
  page: Page,
  command: Record<string, unknown>,
): Promise<T> => {
  const result = await page.evaluate(
    (cmd) => {
      const payload = { ...cmd };
      if (
        (payload.type === "sync-annotations" ||
          payload.type === "probe-grabs" ||
          payload.type === "open-grab-editor") &&
        !("pageKey" in payload)
      ) {
        const parsed = URL.parse(location.href);
        payload.pageKey = parsed
          ? parsed.origin === "null"
            ? `${parsed.protocol}//${parsed.pathname}${parsed.search}`
            : `${parsed.origin}${parsed.pathname}${parsed.search}`
          : location.href;
      }
      return (window as unknown as { __dispatchContentCommand: (c: unknown) => Promise<unknown> }).__dispatchContentCommand(
        payload,
      );
    },
    command,
  );
  await page.waitForTimeout(60);
  return result as T;
};

const injectPicker = async (page: Page) => {
  await injectContentScript(page);
  await dispatchCommand(page, { type: "toggle-picker" });
  await page.waitForTimeout(20);
};

const getOverlayState = async (page: Page) =>
  page.evaluate(() => {
    const host = document.querySelector("ui-annotator");
    if (!host) return null;
    const shadow = (window as unknown as { __shadowRoot: (el: Element) => ShadowRoot | null }).__shadowRoot(host);
    if (!shadow) return null;
    const form = shadow.querySelector("form");
    const textarea = shadow.querySelector("textarea");
    const saveButton = shadow.querySelector("button[type='submit']");
    const deleteButton = Array.from(shadow.querySelectorAll("button")).find((btn) => btn.textContent?.trim() === "Delete");
    const dialog = shadow.querySelector("dialog");
    const shieldCount = shadow.querySelectorAll("[data-frame-shield]").length;
    const status = shadow.querySelector("[role='status']");
    const activeEl = shadow.activeElement;
    const outlines = Array.from(shadow.querySelectorAll<HTMLElement>("[data-annotation-outline]")).map((el) => {
      const r = el.getBoundingClientRect();
      return {
        id: el.getAttribute("data-annotation-outline") ?? "",
        x: r.x,
        y: r.y,
        width: r.width,
        height: r.height,
        pointerEvents: getComputedStyle(el).pointerEvents,
      };
    });
    const editButtons = Array.from(shadow.querySelectorAll<HTMLButtonElement>("[data-annotation-edit]")).map((el) => {
      const r = el.getBoundingClientRect();
      return {
        id: el.getAttribute("data-annotation-edit") ?? "",
        ariaLabel: el.getAttribute("aria-label") ?? "",
        x: r.x,
        y: r.y,
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
        pointerEvents: getComputedStyle(el).pointerEvents,
      };
    });
    return {
      popoverOpen: host.matches(":popover-open"),
      popoverMode: (host as HTMLElement).popover,
      shieldCount,
      hasModalDialog: dialog !== null && dialog.matches(":modal"),
      hasForm: form !== null,
      formLabel: form?.getAttribute("aria-label") ?? "",
      formText: form?.textContent ?? "",
      textareaValue: textarea?.value ?? "",
      activeTag: activeEl?.localName ?? null,
      activeText: activeEl?.textContent?.trim() ?? null,
      statusText: status?.textContent?.trim() ?? "",
      hintPresent: shadow.textContent?.includes("Click an element") ?? false,
      saveDisabled: saveButton?.disabled ?? false,
      hasDeleteButton: deleteButton !== undefined,
      hasToast: shadow.textContent?.includes("Grab saved.") ?? false,
      toastText:
        Array.from(shadow.querySelectorAll<HTMLElement>("[role='status']"))
          .map((el) => el.textContent?.trim() ?? "")
          .filter(Boolean)
          .join(" ") || "",
      outlines,
      editButtons,
    };
  });

const getSavedGrabs = async (page: Page) =>
  page.evaluate(() => (window as unknown as { __savedGrabs: Array<SavedGrab> }).__savedGrabs);

const getUpdatedGrabs = async (page: Page) =>
  page.evaluate(() => (window as unknown as { __updatedGrabs: Array<UpdatedGrab> }).__updatedGrabs);

const getDeletedGrabs = async (page: Page) =>
  page.evaluate(() => (window as unknown as { __deletedGrabs: Array<DeletedGrab> }).__deletedGrabs);

const waitForSavedCount = async (page: Page, count: number) => {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const grabs = await getSavedGrabs(page);
    if (grabs.length >= count) return grabs;
    await page.waitForTimeout(25);
  }
  return getSavedGrabs(page);
};

const clickCenterOf = async (page: Page, selector: string, frameSelector?: string) => {
  const box = frameSelector
    ? await page.frameLocator(frameSelector).locator(selector).boundingBox()
    : await page.locator(selector).boundingBox();
  if (!box) throw new Error(`Missing bounding box for ${frameSelector ? `${frameSelector} -> ` : ""}${selector}`);
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(30);
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await page.waitForTimeout(60);
};

const getShadowBox = async (page: Page, selector: string) => {
  const box = await page.evaluate((sel) => {
    const host = document.querySelector("ui-annotator");
    if (!host) return null;
    const shadow = (window as unknown as { __shadowRoot: (el: Element) => ShadowRoot | null }).__shadowRoot(host);
    const el = shadow?.querySelector(sel);
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }, selector);
  if (!box || box.width === 0 || box.height === 0) throw new Error(`Missing shadow bounding box for ${selector}`);
  return box;
};

const saveNote = async (page: Page, note: string, method: "click" | "enter" = "click") => {
  const taFocused = await page.evaluate(() => {
    const host = document.querySelector("ui-annotator")!;
    const shadow = (window as unknown as { __shadowRoot: (el: Element) => ShadowRoot | null }).__shadowRoot(host)!;
    return shadow.activeElement?.localName === "textarea";
  });
  if (!taFocused) {
    const taBox = await getShadowBox(page, "textarea");
    await page.mouse.click(taBox.x + taBox.width / 2, taBox.y + taBox.height / 2);
    await page.waitForTimeout(30);
  }
  await page.keyboard.type(note);
  if (method === "enter") {
    await page.keyboard.press("Enter");
  } else {
    const saveBox = await getShadowBox(page, "button[type='submit']");
    await page.mouse.click(saveBox.x + saveBox.width / 2, saveBox.y + saveBox.height / 2);
  }
  await page.waitForTimeout(80);
};

let browser: Browser;
let server: ReturnType<typeof Bun.serve>;
let baseUrl: string;

const pages = new Map<string, string>();

beforeAll(async () => {
  if (!existsSync(contentScriptPath)) {
    throw new Error(`Built content script missing at ${contentScriptPath}. Run 'bun run build' first.`);
  }
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      const html = pages.get(url.pathname);
      if (!html) return new Response("Not found", { status: 404 });
      return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
    },
  });
  baseUrl = `http://127.0.0.1:${server.port}`;
  browser = await launchBrowser();
});

afterAll(async () => {
  await browser?.close();
  server?.stop(true);
});

const withPage = async (path: string, html: string, run: (page: Page) => Promise<void>) => {
  pages.set(path, html);
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 } });
  const page = await context.newPage();
  const errors: Array<string> = [];
  page.on("pageerror", (error) => errors.push(String(error)));
  await installExtensionHarness(page);
  await page.goto(`${baseUrl}${path}`);
  try {
    await run(page);
    expect(errors).toEqual([]);
  } finally {
    await context.close();
  }
};

describe("UI Annotator overlay regression suite (built dist/content.js)", () => {
  test("native modal <dialog>: hover, scroll, arrow-key, click, note save, Escape, and teardown", async () => {
    await withPage(
      "/native-modal",
      `<!doctype html>
      <html>
        <body style="margin:0;height:1200px;">
          <button id="opener">Open</button>
          <dialog id="dlg" style="width:400px;height:220px;overflow:auto;padding:16px;">
            <button id="dlg-btn" style="padding:10px 16px;">Dialog Button</button>
            <div style="height:400px;"></div>
            <p id="dlg-bottom">Bottom item</p>
          </dialog>
          <script>
            window.dlgClicks = 0;
            const dlg = document.getElementById("dlg");
            document.getElementById("dlg-btn").addEventListener("click", () => window.dlgClicks++);
            document.getElementById("opener").focus();
            dlg.showModal();
          </script>
        </body>
      </html>`,
      async (page) => {
        await injectPicker(page);
        const initial = await getOverlayState(page);
        expect(initial?.popoverOpen).toBe(true);
        expect(initial?.hintPresent).toBe(true);

        // Hover over button inside dialog, then scroll inside the dialog.
        const dlgBox = (await page.locator("#dlg").boundingBox())!;
        await page.mouse.move(dlgBox.x + 60, dlgBox.y + 40);
        await page.waitForTimeout(30);
        const beforeScroll = await page.evaluate(() => document.getElementById("dlg")!.scrollTop);
        await page.mouse.wheel(0, 120);
        await page.waitForTimeout(60);
        const afterScroll = await page.evaluate(() => document.getElementById("dlg")!.scrollTop);
        expect(afterScroll).toBeGreaterThan(beforeScroll);

        // Scroll back up, click target, type note, save.
        await page.mouse.wheel(0, -120);
        await page.waitForTimeout(60);
        await clickCenterOf(page, "#dlg-btn");

        const noteState = await getOverlayState(page);
        expect(noteState?.hasModalDialog).toBe(true);
        expect(noteState?.hasForm).toBe(true);
        expect(noteState?.formText).toContain("button#dlg-btn");
        expect(await page.evaluate(() => (window as unknown as { dlgClicks: number }).dlgClicks)).toBe(0);

        await saveNote(page, "Modal note");
        const grabs = await waitForSavedCount(page, 1);
        expect(grabs).toHaveLength(1);
        expect(grabs[0]?.note).toBe("Modal note");
        expect(grabs[0]?.element.id).toBe("dlg-btn");
        expect(await page.evaluate(() => (document.getElementById("dlg") as HTMLDialogElement).open)).toBe(true);

        // Re-activate, navigate with arrow keys, press Escape — only picker closes.
        await injectPicker(page);
        await page.keyboard.press("ArrowDown");
        await page.waitForTimeout(40);
        await page.keyboard.press("Escape");
        await page.waitForTimeout(60);
        expect(await page.evaluate(() => (document.getElementById("dlg") as HTMLDialogElement).open)).toBe(true);
        const afterEscape = await getOverlayState(page);
        expect(afterEscape?.hintPresent).toBe(false);
        expect(afterEscape?.hasForm).toBe(false);
        expect(afterEscape?.shieldCount).toBe(0);

        // Teardown restored normal clicks on the dialog button.
        await page.locator("#dlg-btn").click();
        expect(await page.evaluate(() => (window as unknown as { dlgClicks: number }).dlgClicks)).toBe(1);
      },
    );
  });

  test("native popover=auto: preserves single popover and open nested/source-linked submenus", async () => {
    await withPage(
      "/native-popover-nested",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:40px;">
          <button id="outside" style="position:fixed;right:20px;bottom:20px;">Outside</button>
          <div id="earlier-sub" popover="auto" style="position:fixed;left:280px;top:60px;padding:12px;">
            <button id="earlier-sub-item">Earlier Sub Item</button>
          </div>
          <div id="parent" popover="auto" style="position:fixed;left:40px;top:40px;padding:16px;">
            <button id="parent-item" style="display:block;margin-bottom:8px;">Parent Item</button>
            <button id="open-earlier-sub" popovertarget="earlier-sub">Open Earlier Sub</button>
            <div id="nested-sub" popover="auto" style="position:fixed;left:280px;top:140px;padding:12px;">
              <button id="nested-sub-item">Nested Sub Item</button>
            </div>
          </div>
          <script>
            window.parentClicks = 0;
            document.getElementById("parent-item").addEventListener("click", () => window.parentClicks++);
            document.getElementById("parent").showPopover();
            document.getElementById("nested-sub").showPopover();
          </script>
        </body>
      </html>`,
      async (page) => {
        await injectPicker(page);
        // Outside click while picking must NOT light-dismiss either popover.
        await clickCenterOf(page, "#outside");
        expect(await page.evaluate(() => document.getElementById("parent")!.matches(":popover-open"))).toBe(true);
        expect(await page.evaluate(() => document.getElementById("nested-sub")!.matches(":popover-open"))).toBe(true);
        await page.keyboard.press("Escape");
        await page.waitForTimeout(50);

        // Pick in parent menu while DOM-nested submenu is open: both MUST stay open (F3).
        await injectPicker(page);
        await clickCenterOf(page, "#parent-item");
        expect(await page.evaluate(() => document.getElementById("parent")!.matches(":popover-open"))).toBe(true);
        expect(await page.evaluate(() => document.getElementById("nested-sub")!.matches(":popover-open"))).toBe(true);
        await saveNote(page, "Parent item note");
        const grabs = await waitForSavedCount(page, 1);
        expect(grabs[0]?.element.id).toBe("parent-item");
        expect(await page.evaluate(() => document.getElementById("parent")!.matches(":popover-open"))).toBe(true);
        expect(await page.evaluate(() => document.getElementById("nested-sub")!.matches(":popover-open"))).toBe(true);
        expect(await page.evaluate(() => (window as unknown as { parentClicks: number }).parentClicks)).toBe(0);

        // Now test a sibling submenu declared earlier in DOM order via popovertarget.
        await page.evaluate(() => {
          document.getElementById("nested-sub")!.hidePopover();
          document.getElementById("open-earlier-sub")!.click();
        });
        await page.waitForTimeout(40);
        await injectPicker(page);
        await clickCenterOf(page, "#parent-item");
        expect(await page.evaluate(() => document.getElementById("parent")!.matches(":popover-open"))).toBe(true);
        expect(await page.evaluate(() => document.getElementById("earlier-sub")!.matches(":popover-open"))).toBe(true);
        await page.keyboard.press("Escape");
        await page.waitForTimeout(50);
        expect(await page.evaluate(() => document.getElementById("parent")!.matches(":popover-open"))).toBe(true);
        expect(await page.evaluate(() => document.getElementById("earlier-sub")!.matches(":popover-open"))).toBe(true);
      },
    );
  });

  test("native popover=auto: preserves earlier-DOM sibling opened via programmatic showPopover({ source })", async () => {
    await withPage(
      "/native-popover-source-link",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:40px;">
          <div id="earlier-sub" popover="auto" style="position:fixed;left:280px;top:60px;padding:12px;">
            <button id="earlier-sub-item">Earlier Sub Item</button>
          </div>
          <div id="parent" popover="auto" style="position:fixed;left:40px;top:40px;padding:16px;">
            <button id="parent-item" style="display:block;margin-bottom:8px;">Parent Item</button>
            <button id="source-btn">Open Source Sub</button>
          </div>
          <script>
            window.parentClicks = 0;
            document.getElementById("parent-item").addEventListener("click", () => window.parentClicks++);
            const parent = document.getElementById("parent");
            const sub = document.getElementById("earlier-sub");
            const sourceBtn = document.getElementById("source-btn");
            parent.showPopover();
            sub.showPopover({ source: sourceBtn });
          </script>
        </body>
      </html>`,
      async (page) => {
        await injectPicker(page);
        expect(await page.evaluate(() => document.getElementById("parent")!.matches(":popover-open"))).toBe(true);
        expect(await page.evaluate(() => document.getElementById("earlier-sub")!.matches(":popover-open"))).toBe(true);

        await clickCenterOf(page, "#parent-item");
        expect(await page.evaluate(() => document.getElementById("parent")!.matches(":popover-open"))).toBe(true);
        expect(await page.evaluate(() => document.getElementById("earlier-sub")!.matches(":popover-open"))).toBe(true);

        await saveNote(page, "Source-linked parent note");
        const grabs = await waitForSavedCount(page, 1);
        expect(grabs[0]?.note).toBe("Source-linked parent note");
        expect(grabs[0]?.element.id).toBe("parent-item");
        expect(await page.evaluate(() => document.getElementById("parent")!.matches(":popover-open"))).toBe(true);
        expect(await page.evaluate(() => document.getElementById("earlier-sub")!.matches(":popover-open"))).toBe(true);
        expect(await page.evaluate(() => (window as unknown as { parentClicks: number }).parentClicks)).toBe(0);
      },
    );
  });

  test("late high-z-index JS modal portal with body pointer-events: none, focus traps, and capture outside-click", async () => {
    await withPage(
      "/js-modal-portal",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:40px;">
          <button id="bg">Background</button>
          <script>
            window.mountModal = () => {
              document.body.style.pointerEvents = "none";
              const modal = document.createElement("div");
              modal.id = "js-modal";
              modal.style.cssText =
                "position:fixed;inset:80px;z-index:2147483647;background:#fff;border:2px solid #111;padding:24px;pointer-events:auto;";
              modal.innerHTML = '<button id="modal-target">Modal Target</button><button id="trap-return">Trap Return</button>';
              document.documentElement.append(modal);
              const trapReturn = document.getElementById("trap-return");
              window.modalOpen = true;
              window.modalClicks = 0;
              window.outsideDismisses = 0;
              document.getElementById("modal-target").addEventListener("click", () => window.modalClicks++);
              const trap = (e) => {
                if (window.modalOpen && !modal.contains(e.target)) {
                  trapReturn.focus();
                }
              };
              document.addEventListener("focusin", trap, { capture: true });
              document.addEventListener("focusin", trap);
              window.addEventListener("focusin", trap);
              window.addEventListener(
                "pointerdown",
                (e) => {
                  if (window.modalOpen && !modal.contains(e.target)) {
                    window.outsideDismisses++;
                    window.modalOpen = false;
                  }
                },
                { capture: true },
              );
            };
          </script>
        </body>
      </html>`,
      async (page) => {
        // Inject once and cancel so host is already appended to <html> before the portal mounts.
        await injectPicker(page);
        await page.keyboard.press("Escape");
        await page.waitForTimeout(50);

        await page.evaluate(() => (window as unknown as { mountModal: () => void }).mountModal());
        await injectPicker(page);
        expect((await getOverlayState(page))?.popoverOpen).toBe(true);

        await clickCenterOf(page, "#modal-target");
        const noteState = await getOverlayState(page);
        expect(noteState?.hasForm).toBe(true);
        expect(noteState?.activeTag).toBe("textarea");
        expect(await page.evaluate(() => (window as unknown as { modalOpen: boolean }).modalOpen)).toBe(true);
        expect(await page.evaluate(() => (window as unknown as { outsideDismisses: number }).outsideDismisses)).toBe(0);
        expect(await page.evaluate(() => (window as unknown as { modalClicks: number }).modalClicks)).toBe(0);

        await saveNote(page, "JS modal note");
        const grabs = await waitForSavedCount(page, 1);
        expect(grabs[0]?.note).toBe("JS modal note");
        expect(grabs[0]?.element.id).toBe("modal-target");
        expect(await page.evaluate(() => (window as unknown as { modalOpen: boolean }).modalOpen)).toBe(true);
        expect(await page.evaluate(() => (window as unknown as { outsideDismisses: number }).outsideDismisses)).toBe(0);
        // Host returns to documentElement on teardown.
        expect(await page.evaluate(() => document.querySelector("ui-annotator")?.parentElement === document.documentElement)).toBe(
          true,
        );
      },
    );

    // Also verify on first injection (no prior Escape/remount).
    await withPage(
      "/js-modal-portal-first-inject",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:40px;">
          <script>
            document.body.style.pointerEvents = "none";
            const modal = document.createElement("div");
            modal.id = "js-modal";
            modal.style.cssText =
              "position:fixed;inset:80px;z-index:2147483647;background:#fff;border:2px solid #111;padding:24px;pointer-events:auto;";
            modal.innerHTML = '<button id="modal-target">Modal Target</button>';
            document.documentElement.append(modal);
            window.modalOpen = true;
            window.outsideDismisses = 0;
            window.addEventListener(
              "pointerdown",
              (e) => {
                if (window.modalOpen && !modal.contains(e.target)) {
                  window.outsideDismisses++;
                  window.modalOpen = false;
                }
              },
              { capture: true },
            );
          </script>
        </body>
      </html>`,
      async (page) => {
        await injectPicker(page);
        await clickCenterOf(page, "#modal-target");
        await saveNote(page, "First inject modal note");
        const grabs = await waitForSavedCount(page, 1);
        expect(grabs[0]?.note).toBe("First inject modal note");
        expect(grabs[0]?.element.id).toBe("modal-target");
        expect(await page.evaluate(() => (window as unknown as { modalOpen: boolean }).modalOpen)).toBe(true);
        expect(await page.evaluate(() => (window as unknown as { outsideDismisses: number }).outsideDismisses)).toBe(0);
      },
    );
  });

  test("JS dismiss-on-blur popover stays open on activation, hover, click, note entry, and save", async () => {
    await withPage(
      "/js-blur-popover",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:40px;">
          <div id="menu" tabindex="0" style="width:240px;padding:16px;border:1px solid #333;">
            <button id="menu-item">Menu Action</button>
          </div>
          <script>
            window.menuOpen = true;
            window.dismissReason = null;
            const menu = document.getElementById("menu");
            menu.focus();
            menu.addEventListener("focusout", () => {
              window.menuOpen = false;
              window.dismissReason = "focusout";
            });
            window.addEventListener(
              "pointerdown",
              (e) => {
                if (!menu.contains(e.target)) {
                  window.menuOpen = false;
                  window.dismissReason = "window-outside-pointerdown";
                }
              },
              { capture: true },
            );
            document.addEventListener(
              "pointerdown",
              (e) => {
                if (!menu.contains(e.target)) {
                  window.menuOpen = false;
                  window.dismissReason = "outside-pointerdown";
                }
              },
              { capture: true },
            );
          </script>
        </body>
      </html>`,
      async (page) => {
        await injectPicker(page);
        expect(await page.evaluate(() => (window as unknown as { menuOpen: boolean }).menuOpen)).toBe(true);
        await clickCenterOf(page, "#menu-item");
        expect(await page.evaluate(() => (window as unknown as { menuOpen: boolean }).menuOpen)).toBe(true);
        await saveNote(page, "Menu note");
        const grabs = await waitForSavedCount(page, 1);
        expect(grabs[0]?.element.id).toBe("menu-item");
        expect(await page.evaluate(() => (window as unknown as { menuOpen: boolean }).menuOpen)).toBe(true);
        expect(await page.evaluate(() => (window as unknown as { dismissReason: string | null }).dismissReason)).toBeNull();
      },
    );
  });

  test("native popover=manual supports Enter submit without closing popover", async () => {
    await withPage(
      "/native-manual-popover",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:40px;">
          <div id="manual" popover="manual" style="padding:16px;">
            <button id="manual-btn">Manual Action</button>
          </div>
          <script>document.getElementById("manual").showPopover();</script>
        </body>
      </html>`,
      async (page) => {
        await injectPicker(page);
        await clickCenterOf(page, "#manual-btn");
        await saveNote(page, "Enter submit note", "enter");
        const grabs = await waitForSavedCount(page, 1);
        expect(grabs[0]?.note).toBe("Enter submit note");
        expect(grabs[0]?.element.id).toBe("manual-btn");
        expect(await page.evaluate(() => document.getElementById("manual")!.matches(":popover-open"))).toBe(true);
      },
    );
  });

  test("same-origin iframes (standalone and inside native modal dialog) hover, pick, and save without activating iframe control", async () => {
    pages.set(
      "/frame-inner",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:12px;">
          <button id="frame-btn" style="padding:10px 16px;">Frame Button</button>
          <script>
            window.frameClicks = 0;
            document.getElementById("frame-btn").addEventListener("click", () => window.frameClicks++);
          </script>
        </body>
      </html>`,
    );

    await withPage(
      "/iframes",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:20px;">
          <iframe id="solo-frame" src="/frame-inner" style="width:260px;height:100px;border:3px solid #333;padding:4px;"></iframe>
          <iframe id="sandbox-frame" sandbox="allow-scripts" srcdoc="<button id='solo-sb-btn' style='width:100px;height:40px;'>Sandboxed</button><script>document.getElementById('solo-sb-btn').addEventListener('click',()=>parent.postMessage('solo-sb-hit','*'))</script>" style="width:140px;height:70px;border:1px solid #999;"></iframe>
          <dialog id="frame-dlg" style="width:360px;height:260px;padding:16px;">
            <button id="dlg-normal-btn" style="display:block;margin-bottom:8px;">Dialog Normal</button>
            <iframe id="dlg-frame" src="/frame-inner" style="width:260px;height:90px;border:2px solid #555;display:block;margin-bottom:8px;"></iframe>
            <iframe id="dlg-sandbox-frame" sandbox="allow-scripts" srcdoc="<button id='dlg-sb-btn' style='width:120px;height:44px;'>Dlg Sandboxed</button><script>document.getElementById('dlg-sb-btn').addEventListener('click',()=>parent.postMessage('dlg-sb-hit','*'))</script>" style="width:160px;height:76px;border:2px solid #999;display:block;"></iframe>
          </dialog>
          <script>
            window.soloSbHits = 0;
            window.dlgSbHits = 0;
            window.dlgNormalClicks = 0;
            document.getElementById("dlg-normal-btn").addEventListener("click", () => window.dlgNormalClicks++);
            window.addEventListener("message", (e) => {
              if (e.data === "solo-sb-hit") window.soloSbHits++;
              if (e.data === "dlg-sb-hit") window.dlgSbHits++;
            });
          </script>
        </body>
      </html>`,
      async (page) => {
        await page.locator("#solo-frame").waitFor();
        await page.waitForTimeout(100);
        await injectPicker(page);
        // Standalone sandboxed frame gets a transparent shield; same-origin frames use capture listeners.
        expect((await getOverlayState(page))?.shieldCount).toBe(1);

        // Real click on standalone sandboxed iframe is blocked and opens note panel targeting the iframe.
        await clickCenterOf(page, "#sandbox-frame");
        expect(await page.evaluate(() => (window as unknown as { soloSbHits: number }).soloSbHits)).toBe(0);
        expect((await getOverlayState(page))?.formText).toContain("iframe#sandbox-frame");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(50);

        // Standalone same-origin iframe (intercepted by frame capture listeners).
        await injectPicker(page);
        await clickCenterOf(page, "#frame-btn", "#solo-frame");
        expect(
          await page.frameLocator("#solo-frame").locator("body").evaluate(() => (window as unknown as { frameClicks: number }).frameClicks),
        ).toBe(0);
        expect((await getOverlayState(page))?.formText).toContain("button#frame-btn");
        await saveNote(page, "Solo iframe note");
        let grabs = await waitForSavedCount(page, 1);
        expect(grabs[0]?.locator.some((hop) => hop.root === "frame")).toBe(true);
        expect(grabs[0]?.element.id).toBe("frame-btn");

        // Open native modal <dialog> containing a normal button, same-origin iframe, and sandboxed iframe.
        await page.evaluate(() => (document.getElementById("frame-dlg") as HTMLDialogElement).showModal());
        await page.waitForTimeout(80);
        await injectPicker(page);

        // Real click on sandboxed iframe inside modal <dialog> is blocked by non-inert modal shields.
        await clickCenterOf(page, "#dlg-sandbox-frame");
        await page.waitForTimeout(50);
        expect(await page.evaluate(() => (window as unknown as { dlgSbHits: number }).dlgSbHits)).toBe(0);
        expect((await getOverlayState(page))?.hasModalDialog).toBe(true);
        expect((await getOverlayState(page))?.formText).toContain("iframe#dlg-sandbox-frame");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(50);

        // Normal button inside the same modal remains pickable.
        await injectPicker(page);
        await clickCenterOf(page, "#dlg-normal-btn");
        expect(await page.evaluate(() => (window as unknown as { dlgNormalClicks: number }).dlgNormalClicks)).toBe(0);
        expect((await getOverlayState(page))?.formText).toContain("button#dlg-normal-btn");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(50);

        // Same-origin iframe inside the same modal remains pickable and saveable.
        await injectPicker(page);
        await clickCenterOf(page, "#frame-btn", "#dlg-frame");
        expect(
          await page.frameLocator("#dlg-frame").locator("body").evaluate(() => (window as unknown as { frameClicks: number }).frameClicks),
        ).toBe(0);
        expect((await getOverlayState(page))?.hasModalDialog).toBe(true);
        expect((await getOverlayState(page))?.formText).toContain("button#frame-btn");
        await saveNote(page, "Modal iframe note");
        grabs = await waitForSavedCount(page, 2);
        expect(grabs[1]?.note).toBe("Modal iframe note");
        expect(grabs[1]?.locator.some((hop) => hop.root === "frame")).toBe(true);
      },
    );
  });

  test("same-origin iframe reload while picking reattaches capture listeners immediately", async () => {
    pages.set(
      "/frame-reload-inner",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:12px;">
          <button id="reload-btn" style="padding:10px 16px;">Reload Frame Button</button>
          <script>
            window.reloadFrameClicks = 0;
            document.getElementById("reload-btn").addEventListener("click", () => window.reloadFrameClicks++);
          </script>
        </body>
      </html>`,
    );

    await withPage(
      "/iframe-reload",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:20px;">
          <iframe id="reload-frame" src="/frame-reload-inner" style="width:260px;height:100px;border:2px solid #333;"></iframe>
        </body>
      </html>`,
      async (page) => {
        await page.locator("#reload-frame").waitFor();
        await page.waitForTimeout(80);
        await injectPicker(page);

        // Reload iframe while picking and click immediately WITHOUT moving mouse over top document first.
        await page.evaluate(() => {
          const frame = document.getElementById("reload-frame") as HTMLIFrameElement;
          return new Promise<void>((resolve) => {
            frame.addEventListener("load", () => resolve(), { once: true });
            frame.contentWindow!.location.reload();
          });
        });
        await page.waitForTimeout(40);
        const btnBox = (await page.frameLocator("#reload-frame").locator("#reload-btn").boundingBox())!;
        await page.mouse.click(btnBox.x + btnBox.width / 2, btnBox.y + btnBox.height / 2);
        await page.waitForTimeout(60);
        expect(
          await page
            .frameLocator("#reload-frame")
            .locator("body")
            .evaluate(() => (window as unknown as { reloadFrameClicks: number }).reloadFrameClicks),
        ).toBe(0);
        expect((await getOverlayState(page))?.formText).toContain("button#reload-btn");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(50);

        // Reload again while picking, move mouse over top document first, then click and save.
        await injectPicker(page);
        await page.evaluate(() => {
          const frame = document.getElementById("reload-frame") as HTMLIFrameElement;
          return new Promise<void>((resolve) => {
            frame.addEventListener("load", () => resolve(), { once: true });
            frame.contentWindow!.location.reload();
          });
        });
        await page.mouse.move(10, 10);
        await page.waitForTimeout(40);
        await clickCenterOf(page, "#reload-btn", "#reload-frame");
        expect(
          await page
            .frameLocator("#reload-frame")
            .locator("body")
            .evaluate(() => (window as unknown as { reloadFrameClicks: number }).reloadFrameClicks),
        ).toBe(0);
        expect((await getOverlayState(page))?.formText).toContain("button#reload-btn");
        await saveNote(page, "Reloaded iframe note");
        const grabs = await waitForSavedCount(page, 1);
        expect(grabs[0]?.note).toBe("Reloaded iframe note");
        expect(grabs[0]?.locator.some((hop) => hop.root === "frame")).toBe(true);
      },
    );
  });

  test("nonmodal note panel cycles Tab/Shift+Tab and recovers focus from outside page controls", async () => {
    await withPage(
      "/tab-cycling",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:40px;">
          <button id="before">Before</button>
          <button id="target" style="margin-left:20px;">Target</button>
        </body>
      </html>`,
      async (page) => {
        await injectPicker(page);
        await clickCenterOf(page, "#target");
        expect((await getOverlayState(page))?.activeTag).toBe("textarea");

        // Shift+Tab from textarea cycles to Save (not #before).
        await page.keyboard.press("Shift+Tab");
        expect((await getOverlayState(page))?.activeTag).toBe("button");
        expect((await getOverlayState(page))?.activeText).toBe("Save");

        // Tab from Save cycles back to textarea.
        await page.keyboard.press("Tab");
        expect((await getOverlayState(page))?.activeTag).toBe("textarea");

        // Tab from textarea moves to Save; Shift+Tab returns to textarea.
        await page.keyboard.press("Tab");
        expect((await getOverlayState(page))?.activeTag).toBe("button");
        await page.keyboard.press("Shift+Tab");
        expect((await getOverlayState(page))?.activeTag).toBe("textarea");

        // If focus lands on a preceding page button, Tab and Shift+Tab recover cleanly.
        await page.evaluate(() => document.getElementById("before")!.focus());
        await page.keyboard.press("Tab");
        expect((await getOverlayState(page))?.activeTag).toBe("textarea");

        await page.evaluate(() => document.getElementById("before")!.focus());
        await page.keyboard.press("Shift+Tab");
        expect((await getOverlayState(page))?.activeTag).toBe("button");
      },
    );
  });

  test("shadow roots (open, closed) and sole shadow popover=auto support real typing and mouse Save", async () => {
    await withPage(
      "/shadow-root-note-entry",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:40px;display:flex;gap:24px;">
          <my-open id="open-host"></my-open>
          <my-closed id="closed-host"></my-closed>
          <my-pop id="pop-host"></my-pop>
          <script>
            window.shadowClicks = { open: 0, closed: 0, pop: 0 };
            const openRoot = document.getElementById("open-host").attachShadow({ mode: "open" });
            openRoot.innerHTML = '<div id="open-wrap"><button id="open-btn" style="padding:10px 16px;">Open Shadow Btn</button></div>';
            openRoot.getElementById("open-btn").addEventListener("click", () => window.shadowClicks.open++);

            const closedRoot = document.getElementById("closed-host").attachShadow({ mode: "closed" });
            closedRoot.innerHTML = '<div id="closed-wrap"><button id="closed-btn" style="padding:10px 16px;">Closed Shadow Btn</button></div>';
            closedRoot.getElementById("closed-btn").addEventListener("click", () => window.shadowClicks.closed++);

            const popRoot = document.getElementById("pop-host").attachShadow({ mode: "open" });
            popRoot.innerHTML =
              '<div id="shadow-pop" popover="auto" style="position:fixed;left:40px;top:140px;padding:16px;"><button id="pop-btn" style="padding:10px 16px;">Shadow Pop Btn</button></div>';
            popRoot.getElementById("pop-btn").addEventListener("click", () => window.shadowClicks.pop++);
            window.__shadowPop = popRoot.getElementById("shadow-pop");
            window.__openBtn = openRoot.getElementById("open-btn");
            window.__closedBtn = closedRoot.getElementById("closed-btn");
            window.__popBtn = popRoot.getElementById("pop-btn");
          </script>
        </body>
      </html>`,
      async (page) => {
        const clickShadowEl = async (key: "__openBtn" | "__closedBtn" | "__popBtn") => {
          const box = await page.evaluate((k) => {
            const el = (window as unknown as Record<string, Element>)[k]!;
            const r = el.getBoundingClientRect();
            return { x: r.x, y: r.y, width: r.width, height: r.height };
          }, key);
          await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
          await page.waitForTimeout(30);
          await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
          await page.waitForTimeout(60);
        };

        const typeAndClickSave = async (note: string) => {
          const taBox = await getShadowBox(page, "textarea");
          const taFocused = await page.evaluate(() => {
            const host = document.querySelector("ui-annotator")!;
            const shadow = (window as unknown as { __shadowRoot: (el: Element) => ShadowRoot | null }).__shadowRoot(host)!;
            return shadow.activeElement?.localName === "textarea";
          });
          if (!taFocused) {
            await page.mouse.click(taBox.x + taBox.width / 2, taBox.y + taBox.height / 2);
            await page.waitForTimeout(30);
          }
          await page.keyboard.type(note);
          const entered = (await getOverlayState(page))?.textareaValue;
          const saveBox = await getShadowBox(page, "button[type='submit']");
          await page.mouse.click(saveBox.x + saveBox.width / 2, saveBox.y + saveBox.height / 2);
          await page.waitForTimeout(80);
          return entered;
        };

        // 1. Open shadow root
        await injectPicker(page);
        await clickShadowEl("__openBtn");
        expect(await page.evaluate(() => document.querySelector("ui-annotator")?.getRootNode() === document)).toBe(true);
        expect(await typeAndClickSave("Open shadow note")).toBe("Open shadow note");
        let grabs = await waitForSavedCount(page, 1);
        expect(grabs[0]?.note).toBe("Open shadow note");
        expect(grabs[0]?.element.id).toBe("open-btn");

        // 2. Closed shadow root
        await injectPicker(page);
        await clickShadowEl("__closedBtn");
        expect(await page.evaluate(() => document.querySelector("ui-annotator")?.getRootNode() === document)).toBe(true);
        expect(await typeAndClickSave("Closed shadow note")).toBe("Closed shadow note");
        grabs = await waitForSavedCount(page, 2);
        expect(grabs[1]?.note).toBe("Closed shadow note");
        expect(grabs[1]?.element.id).toBe("closed-btn");

        // 3. Sole open popover="auto" inside a shadow root
        await page.evaluate(() => (window as unknown as { __shadowPop: HTMLElement }).__shadowPop.showPopover());
        await page.waitForTimeout(40);
        await injectPicker(page);
        await clickShadowEl("__popBtn");
        expect(await page.evaluate(() => document.querySelector("ui-annotator")?.getRootNode() === document)).toBe(true);
        expect(await page.evaluate(() => (window as unknown as { __shadowPop: HTMLElement }).__shadowPop.matches(":popover-open"))).toBe(
          true,
        );
        expect(await typeAndClickSave("Shadow popover note")).toBe("Shadow popover note");
        grabs = await waitForSavedCount(page, 3);
        expect(grabs[2]?.note).toBe("Shadow popover note");
        expect(grabs[2]?.element.id).toBe("pop-btn");
        expect(await page.evaluate(() => (window as unknown as { __shadowPop: HTMLElement }).__shadowPop.matches(":popover-open"))).toBe(
          true,
        );
        expect(await page.evaluate(() => (window as unknown as { shadowClicks: { open: number; closed: number; pop: number } }).shadowClicks)).toEqual({
          open: 0,
          closed: 0,
          pop: 0,
        });
      },
    );
  });

  test("stacked sibling native modal <dialog> elements shield sandboxed iframes in both A→B and B→A open orders", async () => {
    await withPage(
      "/stacked-modal-shields",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:20px;">
          <dialog id="dlg-a" style="width:260px;height:140px;padding:16px;inset:40px auto auto 40px;">
            <iframe id="sb-a" sandbox="allow-scripts" srcdoc="<button id='btn-a' style='width:140px;height:60px;'>A</button><script>document.getElementById('btn-a').addEventListener('click',()=>parent.postMessage('hit-a','*'))</script>" style="width:180px;height:90px;border:2px solid #555;"></iframe>
          </dialog>
          <dialog id="dlg-b" style="width:260px;height:140px;padding:16px;inset:120px auto auto 180px;">
            <iframe id="sb-b" sandbox="allow-scripts" srcdoc="<button id='btn-b' style='width:140px;height:60px;'>B</button><script>document.getElementById('btn-b').addEventListener('click',()=>parent.postMessage('hit-b','*'))</script>" style="width:180px;height:90px;border:2px solid #555;"></iframe>
          </dialog>
          <script>
            window.hits = { a: 0, b: 0 };
            window.addEventListener("message", (e) => {
              if (e.data === "hit-a") window.hits.a++;
              if (e.data === "hit-b") window.hits.b++;
            });
          </script>
        </body>
      </html>`,
      async (page) => {
        // DOM-order stack: dlg-a then dlg-b (dlg-b is active on top)
        await page.evaluate(() => {
          (document.getElementById("dlg-a") as HTMLDialogElement).showModal();
          (document.getElementById("dlg-b") as HTMLDialogElement).showModal();
        });
        await page.waitForTimeout(80);
        await injectPicker(page);
        await clickCenterOf(page, "#sb-b");
        expect(await page.evaluate(() => (window as unknown as { hits: { a: number; b: number } }).hits)).toEqual({ a: 0, b: 0 });
        expect((await getOverlayState(page))?.hasModalDialog).toBe(true);
        expect((await getOverlayState(page))?.formText).toContain("iframe#sb-b");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(50);
        expect(await page.evaluate(() => document.querySelectorAll("ui-annotator-shields").length)).toBe(0);

        // Reverse-order stack: dlg-b then dlg-a (dlg-a is active on top)
        await page.evaluate(() => {
          (document.getElementById("dlg-b") as HTMLDialogElement).close();
          (document.getElementById("dlg-a") as HTMLDialogElement).close();
          (document.getElementById("dlg-b") as HTMLDialogElement).showModal();
          (document.getElementById("dlg-a") as HTMLDialogElement).showModal();
        });
        await page.waitForTimeout(80);
        await injectPicker(page);
        await clickCenterOf(page, "#sb-a");
        expect(await page.evaluate(() => (window as unknown as { hits: { a: number; b: number } }).hits)).toEqual({ a: 0, b: 0 });
        expect((await getOverlayState(page))?.hasModalDialog).toBe(true);
        expect((await getOverlayState(page))?.formText).toContain("iframe#sb-a");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(50);
        expect(await page.evaluate(() => document.querySelectorAll("ui-annotator-shields").length)).toBe(0);
      },
    );
  });

  test("shadow-root native modal <dialog> shields slotted sandboxed iframes in open and closed shadow roots", async () => {
    await withPage(
      "/slotted-shadow-modal-shields",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:20px;">
          <my-open-modal id="open-modal">
            <iframe id="sb-open" sandbox="allow-scripts" srcdoc="<button id='btn-open' style='width:140px;height:60px;'>Open</button><script>document.getElementById('btn-open').addEventListener('click',()=>parent.postMessage('hit-open','*'))</script>" style="width:180px;height:90px;border:2px solid #555;"></iframe>
          </my-open-modal>
          <my-closed-modal id="closed-modal">
            <iframe id="sb-closed" sandbox="allow-scripts" srcdoc="<button id='btn-closed' style='width:140px;height:60px;'>Closed</button><script>document.getElementById('btn-closed').addEventListener('click',()=>parent.postMessage('hit-closed','*'))</script>" style="width:180px;height:90px;border:2px solid #555;"></iframe>
          </my-closed-modal>
          <script>
            window.hits = { open: 0, closed: 0 };
            window.addEventListener("message", (e) => {
              if (e.data === "hit-open") window.hits.open++;
              if (e.data === "hit-closed") window.hits.closed++;
            });

            const openRoot = document.getElementById("open-modal").attachShadow({ mode: "open" });
            openRoot.innerHTML = '<dialog style="width:260px;height:140px;padding:16px;inset:40px auto auto 40px;"><slot></slot></dialog>';
            window.__openDlg = openRoot.querySelector("dialog");

            const closedRoot = document.getElementById("closed-modal").attachShadow({ mode: "closed" });
            closedRoot.innerHTML = '<dialog style="width:260px;height:140px;padding:16px;inset:120px auto auto 180px;"><slot></slot></dialog>';
            window.__closedDlg = closedRoot.querySelector("dialog");
          </script>
        </body>
      </html>`,
      async (page) => {
        const countShieldHosts = async (modalId: string) =>
          page.evaluate((id) => {
            const host = document.getElementById(id)!;
            const root = (window as unknown as { __shadowRoot: (el: Element) => ShadowRoot | null }).__shadowRoot(host)!;
            return {
              inShadow: root.querySelectorAll("ui-annotator-shields").length,
              inDoc: document.querySelectorAll("ui-annotator-shields").length,
            };
          }, modalId);

        // 1. Open shadow root modal projecting a sandboxed iframe via <slot>.
        await page.evaluate(() => (window as unknown as { __openDlg: HTMLDialogElement }).__openDlg.showModal());
        await page.waitForTimeout(80);
        await injectPicker(page);
        expect((await countShieldHosts("open-modal")).inShadow).toBe(1);
        await clickCenterOf(page, "#sb-open");
        expect(await page.evaluate(() => (window as unknown as { hits: { open: number; closed: number } }).hits)).toEqual({
          open: 0,
          closed: 0,
        });
        expect((await getOverlayState(page))?.hasModalDialog).toBe(true);
        expect((await getOverlayState(page))?.formText).toContain("iframe#sb-open");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(50);
        expect(await countShieldHosts("open-modal")).toEqual({ inShadow: 0, inDoc: 0 });
        await page.evaluate(() => (window as unknown as { __openDlg: HTMLDialogElement }).__openDlg.close());

        // 2. Closed shadow root modal projecting a sandboxed iframe via <slot>.
        await page.evaluate(() => (window as unknown as { __closedDlg: HTMLDialogElement }).__closedDlg.showModal());
        await page.waitForTimeout(80);
        await injectPicker(page);
        expect((await countShieldHosts("closed-modal")).inShadow).toBe(1);
        await clickCenterOf(page, "#sb-closed");
        expect(await page.evaluate(() => (window as unknown as { hits: { open: number; closed: number } }).hits)).toEqual({
          open: 0,
          closed: 0,
        });
        expect((await getOverlayState(page))?.hasModalDialog).toBe(true);
        expect((await getOverlayState(page))?.formText).toContain("iframe#sb-closed");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(50);
        expect(await countShieldHosts("closed-modal")).toEqual({ inShadow: 0, inDoc: 0 });
      },
    );
  });

  test("bare injection is idempotent and does not auto-start the picker", async () => {
    await withPage(
      "/idempotent-init",
      `<!doctype html><html><body><button id="target">Click me</button></body></html>`,
      async (page) => {
        await injectContentScript(page);
        await injectContentScript(page);
        expect(await page.evaluate(() => document.querySelectorAll("ui-annotator").length)).toBe(1);
        expect(
          await page.evaluate(() => (window as unknown as { __messageListeners: Array<unknown> }).__messageListeners.length),
        ).toBe(1);
        const initial = await getOverlayState(page);
        expect(initial?.popoverOpen).toBe(false);
        expect(initial?.hintPresent).toBe(false);

        await dispatchCommand(page, { type: "toggle-picker" });
        expect((await getOverlayState(page))?.hintPresent).toBe(true);

        await dispatchCommand(page, { type: "toggle-picker" });
        expect((await getOverlayState(page))?.hintPresent).toBe(false);
      },
    );
  });

  test("persistent outlines are non-blocking, stay in viewport, track scroll/resize/DOM, and hide while picking", async () => {
    await withPage(
      "/outlines-tracking",
      `<!doctype html>
      <html>
        <body style="margin:0;height:1600px;">
          <button id="edge-btn" style="position:fixed;top:0;right:0;width:120px;height:40px;">Edge</button>
          <button id="main-btn" style="position:absolute;left:120px;top:140px;width:160px;height:44px;">Main</button>
          <script>
            window.mainClicks = 0;
            document.getElementById("main-btn").addEventListener("click", () => window.mainClicks++);
          </script>
        </body>
      </html>`,
      async (page) => {
        await injectContentScript(page);
        const annotations = [
          {
            id: "main",
            note: "Main note",
            locator: [{ root: "document", xpath: "/html[1]/body[1]/button[2]" }],
          },
          {
            id: "edge",
            note: "Edge note",
            locator: [{ root: "document", xpath: "/html[1]/body[1]/button[1]" }],
          },
        ];
        await dispatchCommand(page, { type: "sync-annotations", showOutlines: true, annotations });

        let state = await getOverlayState(page);
        expect(state?.popoverOpen).toBe(true);
        expect(state?.outlines).toHaveLength(2);
        expect(state?.outlines.every((o) => o.pointerEvents === "none")).toBe(true);
        expect(state?.editButtons.every((b) => b.pointerEvents === "auto" && b.ariaLabel === "Edit annotation")).toBe(true);

        // Edge button edit icon stays inside viewport bounds.
        const edgeEdit = state?.editButtons.find((b) => b.id === "edge");
        expect(edgeEdit).toBeDefined();
        expect(edgeEdit!.x).toBeGreaterThanOrEqual(0);
        expect(edgeEdit!.y).toBeGreaterThanOrEqual(0);
        expect(edgeEdit!.right).toBeLessThanOrEqual(1000);
        expect(edgeEdit!.bottom).toBeLessThanOrEqual(700);

        // Outlines do not block clicks on the underlying page element.
        await page.locator("#main-btn").click();
        expect(await page.evaluate(() => (window as unknown as { mainClicks: number }).mainClicks)).toBe(1);

        // Tracks scrolling.
        const mainBefore = state!.outlines.find((o) => o.id === "main")!;
        await page.evaluate(() => window.scrollTo(0, 80));
        await page.waitForTimeout(80);
        state = await getOverlayState(page);
        const mainAfterScroll = state!.outlines.find((o) => o.id === "main")!;
        expect(Math.round(mainAfterScroll.y)).toBe(Math.round(mainBefore.y - 80));

        // Tracks viewport resize for edge-clamped edit button.
        await page.setViewportSize({ width: 800, height: 600 });
        await page.waitForTimeout(80);
        state = await getOverlayState(page);
        const edgeResized = state!.editButtons.find((b) => b.id === "edge")!;
        expect(edgeResized.right).toBeLessThanOrEqual(800);

        // Hides automatically while picking is active and reappears after Escape.
        await dispatchCommand(page, { type: "toggle-picker" });
        expect((await getOverlayState(page))?.outlines).toHaveLength(0);
        await page.keyboard.press("Escape");
        await page.waitForTimeout(80);
        expect((await getOverlayState(page))?.outlines).toHaveLength(2);

        // Disappears when element is hidden, reappears when shown, disappears when removed.
        await page.evaluate(() => {
          document.getElementById("main-btn")!.style.display = "none";
        });
        await page.waitForTimeout(80);
        expect((await getOverlayState(page))?.outlines.map((o) => o.id)).toEqual(["edge"]);

        await page.evaluate(() => {
          document.getElementById("main-btn")!.style.display = "block";
        });
        await page.waitForTimeout(80);
        expect((await getOverlayState(page))?.outlines).toHaveLength(2);

        await page.evaluate(() => {
          document.getElementById("main-btn")!.remove();
        });
        await page.waitForTimeout(80);
        expect((await getOverlayState(page))?.outlines.map((o) => o.id)).toEqual(["edge"]);

        // Disabling showOutlines clears outlines and demotes host.
        await dispatchCommand(page, { type: "sync-annotations", showOutlines: false, annotations });
        state = await getOverlayState(page);
        expect(state?.outlines).toHaveLength(0);
        expect(state?.popoverOpen).toBe(false);
      },
    );
  });

  test("outline edit button supports cancel (Esc), note update, and immediate delete with toast", async () => {
    await withPage(
      "/outline-edit-delete",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:80px;">
          <button id="edit-target" style="padding:12px 18px;">Target Button</button>
        </body>
      </html>`,
      async (page) => {
        await injectContentScript(page);
        const annotation = {
          id: "grab-1",
          note: "Initial note",
          locator: [{ root: "document", xpath: "/html[1]/body[1]/button[1]" }],
        };
        await dispatchCommand(page, { type: "sync-annotations", showOutlines: true, annotations: [annotation] });

        const clickEditButton = async () => {
          const box = await getShadowBox(page, "[data-annotation-edit='grab-1']");
          await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
          await page.waitForTimeout(80);
        };

        // 1. Open edit dialog, verify pre-filled note and Delete button, cancel with Escape.
        await clickEditButton();
        let state = await getOverlayState(page);
        expect(state?.hasForm).toBe(true);
        expect(state?.formLabel).toBe("Edit this grab's note");
        expect(state?.textareaValue).toBe("Initial note");
        expect(state?.hasDeleteButton).toBe(true);
        expect(state?.outlines).toHaveLength(0);

        await page.keyboard.press("Escape");
        await page.waitForTimeout(80);
        expect(await getUpdatedGrabs(page)).toEqual([]);
        expect(await getDeletedGrabs(page)).toEqual([]);
        expect((await getOverlayState(page))?.outlines).toHaveLength(1);

        // 2. Re-open, update note, submit -> persists update-grab-note and updates cached note.
        await clickEditButton();
        await page.keyboard.press("ControlOrMeta+a");
        await page.keyboard.type("Updated note");
        const saveBox = await getShadowBox(page, "button[type='submit']");
        await page.mouse.click(saveBox.x + saveBox.width / 2, saveBox.y + saveBox.height / 2);
        await page.waitForTimeout(80);

        expect(await getUpdatedGrabs(page)).toEqual([{ id: "grab-1", note: "Updated note" }]);
        state = await getOverlayState(page);
        expect(state?.hasForm).toBe(false);
        expect(state?.toastText).toContain("Note updated.");
        expect(state?.outlines).toHaveLength(1);

        // 3. Re-open shows updated note; clicking Delete removes immediately without extra modal.
        await clickEditButton();
        expect((await getOverlayState(page))?.textareaValue).toBe("Updated note");

        const deleteBox = await page.evaluate(() => {
          const host = document.querySelector("ui-annotator")!;
          const shadow = (window as unknown as { __shadowRoot: (el: Element) => ShadowRoot | null }).__shadowRoot(host)!;
          const btn = Array.from(shadow.querySelectorAll("button")).find((el) => el.textContent?.trim() === "Delete")!;
          const r = btn.getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height };
        });
        await page.mouse.click(deleteBox.x + deleteBox.width / 2, deleteBox.y + deleteBox.height / 2);
        await page.waitForTimeout(80);

        expect(await getDeletedGrabs(page)).toEqual([{ id: "grab-1" }]);
        state = await getOverlayState(page);
        expect(state?.hasForm).toBe(false);
        expect(state?.outlines).toHaveLength(0);
        expect(state?.toastText).toContain("Grab deleted.");
      },
    );
  });

  test("open-grab-editor scrolls off-screen and nested same-origin frame elements into view even when showOutlines is false", async () => {
    pages.set(
      "/editor-frame-inner",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:12px;">
          <div style="height:600px;"></div>
          <button id="deep-btn" style="padding:10px 14px;">Deep Frame Button</button>
        </body>
      </html>`,
    );

    await withPage(
      "/open-grab-editor",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:20px;">
          <div style="height:1200px;"></div>
          <button id="offscreen-btn" style="padding:10px 14px;">Offscreen Button</button>
          <div style="height:800px;"></div>
          <iframe id="nested-frame" src="/editor-frame-inner" style="width:280px;height:140px;border:2px solid #333;"></iframe>
        </body>
      </html>`,
      async (page) => {
        await page.locator("#nested-frame").waitFor();
        await page.waitForTimeout(100);
        await injectContentScript(page);
        await dispatchCommand(page, { type: "sync-annotations", showOutlines: false, annotations: [] });

        // 1. Off-screen top-level element.
        const topResult = await dispatchCommand(page, {
          type: "open-grab-editor",
          annotation: {
            id: "offscreen-1",
            note: "Scroll to me",
            locator: [{ root: "document", xpath: "/html[1]/body[1]/button[1]" }],
          },
        });
        expect(topResult.ok).toBe(true);
        const topState = await getOverlayState(page);
        expect(topState?.hasForm).toBe(true);
        expect(topState?.formText).toContain("button#offscreen-btn");
        expect(topState?.textareaValue).toBe("Scroll to me");
        expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(500);
        await page.keyboard.press("Escape");
        await page.waitForTimeout(60);

        // 2. Nested same-origin iframe element.
        const frameResult = await dispatchCommand(page, {
          type: "open-grab-editor",
          annotation: {
            id: "frame-1",
            note: "Inside frame",
            locator: [
              { root: "document", xpath: "/html[1]/body[1]/iframe[1]" },
              { root: "frame", xpath: "/html[1]/body[1]/button[1]" },
            ],
          },
        });
        expect(frameResult.ok).toBe(true);
        const frameState = await getOverlayState(page);
        expect(frameState?.hasForm).toBe(true);
        expect(frameState?.formText).toContain("button#deep-btn");
        expect(frameState?.textareaValue).toBe("Inside frame");
        expect(
          await page.frameLocator("#nested-frame").locator("body").evaluate(() => window.scrollY),
        ).toBeGreaterThan(200);
      },
    );
  });

  test("probe-grabs returns only IDs whose elements resolve and pass isElementRendered", async () => {
    pages.set(
      "/probe-frame-inner",
      `<!doctype html>
      <html><body><button id="frame-visible">Visible</button></body></html>`,
    );

    await withPage(
      "/probe-grabs",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:20px;">
          <button id="visible">Visible</button>
          <button id="hidden-display" style="display:none;">Hidden</button>
          <button id="hidden-vis" style="visibility:hidden;">Invisible</button>
          <div id="zero-box" style="width:0;height:0;"></div>
          <div style="height:1400px;"></div>
          <button id="offscreen">Offscreen</button>
          <iframe id="probe-frame" src="/probe-frame-inner" style="width:200px;height:80px;"></iframe>
        </body>
      </html>`,
      async (page) => {
        await page.locator("#probe-frame").waitFor();
        await page.waitForTimeout(100);
        await injectContentScript(page);

        const result = await dispatchCommand<{ ok: boolean; ids: Array<string> }>(page, {
          type: "probe-grabs",
          annotations: [
            { id: "visible", locator: [{ root: "document", xpath: "/html[1]/body[1]/button[1]" }] },
            { id: "hidden-display", locator: [{ root: "document", xpath: "/html[1]/body[1]/button[2]" }] },
            { id: "hidden-vis", locator: [{ root: "document", xpath: "/html[1]/body[1]/button[3]" }] },
            { id: "zero-box", locator: [{ root: "document", xpath: "/html[1]/body[1]/div[1]" }] },
            { id: "offscreen", locator: [{ root: "document", xpath: "/html[1]/body[1]/button[4]" }] },
            {
              id: "frame-visible",
              locator: [
                { root: "document", xpath: "/html[1]/body[1]/iframe[1]" },
                { root: "frame", xpath: "/html[1]/body[1]/button[1]" },
              ],
            },
            { id: "missing", locator: [{ root: "document", xpath: "/html[1]/body[1]/section[9]" }] },
          ],
        });

        expect(result.ok).toBe(true);
        expect(result.ids).toEqual(["visible", "offscreen", "frame-visible"]);
      },
    );
  });

  test("rejects sync-annotations, probe-grabs, and open-grab-editor when pageKey mismatches location.href", async () => {
    await withPage(
      "/page-key-check",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:40px;">
          <button id="secret">Secret Page Button</button>
        </body>
      </html>`,
      async (page) => {
        await injectContentScript(page);
        const wrongKey = "https://other.test/different";
        const annotation = {
          id: "wrong-1",
          note: "Private note from another page",
          locator: [{ root: "document", xpath: "/html[1]/body[1]/button[1]" }],
        };

        const syncRes = await dispatchCommand(page, {
          type: "sync-annotations",
          pageKey: wrongKey,
          showOutlines: true,
          annotations: [annotation],
        });
        expect(syncRes.ok).toBe(false);
        expect((await getOverlayState(page))?.outlines).toHaveLength(0);

        const probeRes = await dispatchCommand(page, {
          type: "probe-grabs",
          pageKey: wrongKey,
          annotations: [{ id: annotation.id, locator: annotation.locator }],
        });
        expect(probeRes.ok).toBe(false);

        const openRes = await dispatchCommand(page, {
          type: "open-grab-editor",
          pageKey: wrongKey,
          annotation,
        });
        expect(openRes.ok).toBe(false);
        expect((await getOverlayState(page))?.hasForm).toBe(false);
      },
    );
  });

  test("open-grab-editor succeeds on first call with CSS scroll-behavior: smooth", async () => {
    await withPage(
      "/smooth-scroll-editor",
      `<!doctype html>
      <html style="scroll-behavior: smooth;">
        <body style="margin:0;padding:20px;">
          <div style="height:1400px;"></div>
          <div id="scroller" style="height:160px;overflow-y:auto;scroll-behavior:smooth;border:1px solid #ccc;">
            <div style="height:900px;"></div>
            <button id="smooth-target" style="padding:10px 14px;">Smooth Target</button>
            <div style="height:200px;"></div>
          </div>
          <div style="height:400px;"></div>
        </body>
      </html>`,
      async (page) => {
        await injectContentScript(page);
        const result = await dispatchCommand(page, {
          type: "open-grab-editor",
          annotation: {
            id: "smooth-1",
            note: "Instant scroll",
            locator: [{ root: "document", xpath: "/html[1]/body[1]/div[2]/button[1]" }],
          },
        });
        expect(result.ok).toBe(true);
        const state = await getOverlayState(page);
        expect(state?.hasForm).toBe(true);
        expect(state?.formText).toContain("button#smooth-target");
        expect(state?.textareaValue).toBe("Instant scroll");
      },
    );
  });

  test("outlines disappear and reappear when visibility: hidden toggles inside open and closed shadow roots", async () => {
    await withPage(
      "/shadow-visibility",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:40px;display:flex;gap:40px;">
          <div id="open-host"></div>
          <div id="closed-host"></div>
          <script>
            const openRoot = document.getElementById("open-host").attachShadow({ mode: "open" });
            openRoot.innerHTML = '<button id="open-btn" style="padding:12px 18px;">Open Shadow</button>';
            const closedRoot = document.getElementById("closed-host").attachShadow({ mode: "closed" });
            closedRoot.innerHTML = '<button id="closed-btn" style="padding:12px 18px;">Closed Shadow</button>';
            window.__setOpenVis = (v) => { openRoot.getElementById("open-btn").style.visibility = v; };
            window.__setClosedVis = (v) => { closedRoot.getElementById("closed-btn").style.visibility = v; };
          </script>
        </body>
      </html>`,
      async (page) => {
        await injectContentScript(page);
        const annotations = [
          {
            id: "open-1",
            note: "Open note",
            locator: [
              { root: "document", xpath: "/html[1]/body[1]/div[1]" },
              { root: "shadow-root", xpath: "/button[1]" },
            ],
          },
          {
            id: "closed-1",
            note: "Closed note",
            locator: [
              { root: "document", xpath: "/html[1]/body[1]/div[2]" },
              { root: "shadow-root", xpath: "/button[1]" },
            ],
          },
        ];
        await dispatchCommand(page, { type: "sync-annotations", showOutlines: true, annotations });
        expect((await getOverlayState(page))?.outlines.map((o) => o.id).sort()).toEqual(["closed-1", "open-1"]);

        // Toggle visibility:hidden inside open shadow root only (no light-DOM mutation, resize, or scroll).
        await page.evaluate(() => (window as unknown as { __setOpenVis: (v: string) => void }).__setOpenVis("hidden"));
        await page.waitForTimeout(80);
        expect((await getOverlayState(page))?.outlines.map((o) => o.id)).toEqual(["closed-1"]);

        // Toggle visibility:hidden inside closed shadow root only.
        await page.evaluate(() => (window as unknown as { __setClosedVis: (v: string) => void }).__setClosedVis("hidden"));
        await page.waitForTimeout(80);
        expect((await getOverlayState(page))?.outlines).toHaveLength(0);

        // Restore both -> observers remained attached so both outlines reappear.
        await page.evaluate(() => {
          (window as unknown as { __setOpenVis: (v: string) => void }).__setOpenVis("visible");
          (window as unknown as { __setClosedVis: (v: string) => void }).__setClosedVis("visible");
        });
        await page.waitForTimeout(80);
        expect((await getOverlayState(page))?.outlines.map((o) => o.id).sort()).toEqual(["closed-1", "open-1"]);
      },
    );
  });

  test("outlines and edit pencils reappear after removing and reinserting the sole annotated element in open and closed shadow roots", async () => {
    await withPage(
      "/shadow-unmount-remount",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:40px;display:flex;gap:40px;">
          <div id="open-host" style="width:160px;height:60px;"></div>
          <div id="closed-host" style="width:160px;height:60px;"></div>
          <script>
            const openRoot = document.getElementById("open-host").attachShadow({ mode: "open" });
            const openBtn = document.createElement("button");
            openBtn.id = "open-btn";
            openBtn.textContent = "Open Shadow";
            openBtn.style.cssText = "padding:12px 18px;";
            openRoot.append(openBtn);

            const closedRoot = document.getElementById("closed-host").attachShadow({ mode: "closed" });
            const closedBtn = document.createElement("button");
            closedBtn.id = "closed-btn";
            closedBtn.textContent = "Closed Shadow";
            closedBtn.style.cssText = "padding:12px 18px;";
            closedRoot.append(closedBtn);

            window.__removeBoth = () => {
              openBtn.remove();
              closedBtn.remove();
            };
            window.__reinsertBoth = () => {
              openRoot.append(openBtn);
              closedRoot.append(closedBtn);
            };
          </script>
        </body>
      </html>`,
      async (page) => {
        await injectContentScript(page);
        const annotations = [
          {
            id: "open-rm",
            note: "Open note",
            locator: [
              { root: "document", xpath: "/html[1]/body[1]/div[1]" },
              { root: "shadow-root", xpath: "/button[1]" },
            ],
          },
          {
            id: "closed-rm",
            note: "Closed note",
            locator: [
              { root: "document", xpath: "/html[1]/body[1]/div[2]" },
              { root: "shadow-root", xpath: "/button[1]" },
            ],
          },
        ];
        await dispatchCommand(page, { type: "sync-annotations", showOutlines: true, annotations });
        expect((await getOverlayState(page))?.outlines.map((o) => o.id).sort()).toEqual(["closed-rm", "open-rm"]);

        // Remove the sole annotated element from both shadow roots while hosts stay connected with fixed size.
        await page.evaluate(() => (window as unknown as { __removeBoth: () => void }).__removeBoth());
        await page.waitForTimeout(80);
        expect((await getOverlayState(page))?.outlines).toHaveLength(0);
        expect((await getOverlayState(page))?.editButtons).toHaveLength(0);

        // Reinsert at the same path without resizing or scrolling -> observers remained attached.
        await page.evaluate(() => (window as unknown as { __reinsertBoth: () => void }).__reinsertBoth());
        await page.waitForTimeout(80);
        const restored = await getOverlayState(page);
        expect(restored?.outlines.map((o) => o.id).sort()).toEqual(["closed-rm", "open-rm"]);
        expect(restored?.editButtons.map((b) => b.id).sort()).toEqual(["closed-rm", "open-rm"]);
      },
    );
  });

  test("stacked sibling native modal <dialog> outlines stay clickable on the topmost dialog in both A→B and B→A orders", async () => {
    await withPage(
      "/stacked-modal-outlines",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:40px;">
          <button id="bg-btn" style="padding:10px 14px;">Background</button>
          <dialog id="dlg-a" style="width:260px;height:140px;padding:16px;inset:40px auto auto 40px;">
            <button id="btn-a" style="padding:12px 18px;">Dialog A</button>
          </dialog>
          <dialog id="dlg-b" style="width:260px;height:140px;padding:16px;inset:120px auto auto 180px;">
            <button id="btn-b" style="padding:12px 18px;">Dialog B</button>
          </dialog>
        </body>
      </html>`,
      async (page) => {
        await injectContentScript(page);
        const annotations = [
          {
            id: "bg-1",
            note: "Background note",
            locator: [{ root: "document", xpath: "/html[1]/body[1]/button[1]" }],
          },
          {
            id: "a-1",
            note: "Note A",
            locator: [{ root: "document", xpath: "/html[1]/body[1]/dialog[1]/button[1]" }],
          },
          {
            id: "b-1",
            note: "Note B",
            locator: [{ root: "document", xpath: "/html[1]/body[1]/dialog[2]/button[1]" }],
          },
        ];
        await dispatchCommand(page, { type: "sync-annotations", showOutlines: true, annotations });

        // Order 1: A then B (B is topmost, A is inert).
        await page.evaluate(() => {
          (document.getElementById("dlg-a") as HTMLDialogElement).showModal();
          (document.getElementById("dlg-b") as HTMLDialogElement).showModal();
        });
        await page.waitForTimeout(80);
        expect((await getOverlayState(page))?.outlines.map((o) => o.id)).toEqual(["b-1"]);
        expect(await page.evaluate(() => document.getElementById("dlg-b")!.contains(document.querySelector("ui-annotator")))).toBe(true);

        const bBox = await getShadowBox(page, "[data-annotation-edit='b-1']");
        await page.mouse.click(bBox.x + bBox.width / 2, bBox.y + bBox.height / 2);
        await page.waitForTimeout(80);
        expect((await getOverlayState(page))?.textareaValue).toBe("Note B");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(80);

        // Closing B restores A's clickable outline.
        await page.evaluate(() => (document.getElementById("dlg-b") as HTMLDialogElement).close());
        await page.waitForTimeout(80);
        expect((await getOverlayState(page))?.outlines.map((o) => o.id)).toEqual(["a-1"]);
        expect(await page.evaluate(() => document.getElementById("dlg-a")!.contains(document.querySelector("ui-annotator")))).toBe(true);

        const aAfterBBox = await getShadowBox(page, "[data-annotation-edit='a-1']");
        await page.mouse.click(aAfterBBox.x + aAfterBBox.width / 2, aAfterBBox.y + aAfterBBox.height / 2);
        await page.waitForTimeout(80);
        expect((await getOverlayState(page))?.textareaValue).toBe("Note A");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(80);

        // Order 2: B then A (A is topmost, B is inert).
        await page.evaluate(() => {
          (document.getElementById("dlg-a") as HTMLDialogElement).close();
          (document.getElementById("dlg-b") as HTMLDialogElement).showModal();
          (document.getElementById("dlg-a") as HTMLDialogElement).showModal();
        });
        await page.waitForTimeout(80);
        expect((await getOverlayState(page))?.outlines.map((o) => o.id)).toEqual(["a-1"]);
        expect(await page.evaluate(() => document.getElementById("dlg-a")!.contains(document.querySelector("ui-annotator")))).toBe(true);

        const aBox = await getShadowBox(page, "[data-annotation-edit='a-1']");
        await page.mouse.click(aBox.x + aBox.width / 2, aBox.y + aBox.height / 2);
        await page.waitForTimeout(80);
        expect((await getOverlayState(page))?.textareaValue).toBe("Note A");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(80);

        // Closing A restores B's clickable outline.
        await page.evaluate(() => (document.getElementById("dlg-a") as HTMLDialogElement).close());
        await page.waitForTimeout(80);
        expect((await getOverlayState(page))?.outlines.map((o) => o.id)).toEqual(["b-1"]);
        expect(await page.evaluate(() => document.getElementById("dlg-b")!.contains(document.querySelector("ui-annotator")))).toBe(true);

        const bAfterABox = await getShadowBox(page, "[data-annotation-edit='b-1']");
        await page.mouse.click(bAfterABox.x + bAfterABox.width / 2, bAfterABox.y + bAfterABox.height / 2);
        await page.waitForTimeout(80);
        expect((await getOverlayState(page))?.textareaValue).toBe("Note B");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(80);

        // Closing the last dialog restores host to documentElement and shows the background outline again.
        await page.evaluate(() => (document.getElementById("dlg-b") as HTMLDialogElement).close());
        await page.waitForTimeout(80);
        expect(await page.evaluate(() => document.querySelector("ui-annotator")?.parentElement === document.documentElement)).toBe(true);
        expect((await getOverlayState(page))?.outlines.map((o) => o.id)).toEqual(["bg-1"]);
      },
    );
  });

  test("outline edit button inside an open native modal <dialog> is clickable and restores when dialog closes", async () => {
    await withPage(
      "/modal-outline-click",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:40px;">
          <button id="bg-btn" style="padding:10px 14px;">Background</button>
          <dialog id="modal" style="padding:40px;">
            <button id="modal-btn" style="padding:12px 18px;">Inside Modal</button>
          </dialog>
        </body>
      </html>`,
      async (page) => {
        await injectContentScript(page);
        const annotations = [
          {
            id: "bg-1",
            note: "Background note",
            locator: [{ root: "document", xpath: "/html[1]/body[1]/button[1]" }],
          },
          {
            id: "modal-1",
            note: "Modal note",
            locator: [{ root: "document", xpath: "/html[1]/body[1]/dialog[1]/button[1]" }],
          },
        ];
        await dispatchCommand(page, { type: "sync-annotations", showOutlines: true, annotations });
        // While the dialog is closed, only the background button is rendered.
        expect((await getOverlayState(page))?.outlines.map((o) => o.id)).toEqual(["bg-1"]);

        await page.evaluate(() => (document.getElementById("modal") as HTMLDialogElement).showModal());
        await page.waitForTimeout(80);

        // Only modal outline shows and host is mounted inside the active modal so it is not inert.
        expect((await getOverlayState(page))?.outlines.map((o) => o.id)).toEqual(["modal-1"]);
        expect(await page.evaluate(() => document.getElementById("modal")!.contains(document.querySelector("ui-annotator")))).toBe(true);

        const box = await getShadowBox(page, "[data-annotation-edit='modal-1']");
        await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
        await page.waitForTimeout(80);

        const editState = await getOverlayState(page);
        expect(editState?.hasForm).toBe(true);
        expect(editState?.hasModalDialog).toBe(true);
        expect(editState?.textareaValue).toBe("Modal note");

        await page.keyboard.press("Escape");
        await page.waitForTimeout(80);
        expect((await getOverlayState(page))?.outlines.map((o) => o.id)).toEqual(["modal-1"]);

        // Closing the page modal restores <ui-annotator> to documentElement and shows the background outline again.
        await page.evaluate(() => (document.getElementById("modal") as HTMLDialogElement).close());
        await page.waitForTimeout(80);
        expect(await page.evaluate(() => document.querySelector("ui-annotator")?.parentElement === document.documentElement)).toBe(true);
        expect((await getOverlayState(page))?.outlines.map((o) => o.id)).toEqual(["bg-1"]);
      },
    );
  });

  test("duplicate grabs on the same element offset colliding edit buttons so both are clickable", async () => {
    await withPage(
      "/overlapping-outline-buttons",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:80px;">
          <button id="dup-btn" style="padding:12px 18px;width:160px;">Shared Target</button>
        </body>
      </html>`,
      async (page) => {
        await injectContentScript(page);
        const annotations = [
          {
            id: "dup-1",
            note: "First note",
            locator: [{ root: "document", xpath: "/html[1]/body[1]/button[1]" }],
          },
          {
            id: "dup-2",
            note: "Second note",
            locator: [{ root: "document", xpath: "/html[1]/body[1]/button[1]" }],
          },
        ];
        await dispatchCommand(page, { type: "sync-annotations", showOutlines: true, annotations });

        const state = await getOverlayState(page);
        expect(state?.editButtons).toHaveLength(2);
        const [first, second] = state!.editButtons;
        const overlaps =
          first!.x < second!.right &&
          first!.right > second!.x &&
          first!.y < second!.bottom &&
          first!.bottom > second!.y;
        expect(overlaps).toBe(false);

        // Real pointer click opens first grab.
        const box1 = await getShadowBox(page, "[data-annotation-edit='dup-1']");
        await page.mouse.click(box1.x + box1.width / 2, box1.y + box1.height / 2);
        await page.waitForTimeout(80);
        expect((await getOverlayState(page))?.textareaValue).toBe("First note");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(80);

        // Real pointer click opens second grab.
        const box2 = await getShadowBox(page, "[data-annotation-edit='dup-2']");
        await page.mouse.click(box2.x + box2.width / 2, box2.y + box2.height / 2);
        await page.waitForTimeout(80);
        expect((await getOverlayState(page))?.textareaValue).toBe("Second note");
      },
    );
  });

  test("freezes running CSS, transition, and Web animations, blocks hover-leave and keyup events, and resumes on exit", async () => {
    await withPage(
      "/freeze-and-hover-leave",
      `<!doctype html>
      <html>
        <head>
          <style>
            @keyframes slide {
              from { transform: translateX(0px); }
              to { transform: translateX(200px); }
            }
            #css-run { animation: slide 2s linear infinite; width: 40px; height: 40px; background: #09f; }
            #css-paused { animation: slide 2s linear infinite paused; width: 40px; height: 40px; background: #999; }
            #fade-box { width: 80px; height: 40px; background: #f60; opacity: 1; transition: opacity 2s linear; }
            #waapi-box { width: 40px; height: 40px; background: #3c3; }
            #late-anim { width: 40px; height: 40px; background: #c3c; }
            #late-anim.go { animation: slide 2s linear infinite; }
            #hover-card { width: 160px; padding: 16px; border: 1px solid #333; margin-top: 20px; }
          </style>
        </head>
        <body style="margin:0;padding:24px;">
          <div id="css-run"></div>
          <div id="css-paused"></div>
          <div id="fade-box"></div>
          <div id="waapi-box"></div>
          <div id="late-anim"></div>
          <div id="hover-card">
            <button id="hover-btn">Hover Action</button>
          </div>
          <script>
            window.waapi = document.getElementById("waapi-box").animate(
              [{ transform: "translateX(0px)" }, { transform: "translateX(200px)" }],
              { duration: 2000, iterations: Infinity },
            );
            requestAnimationFrame(() => {
              document.getElementById("fade-box").style.opacity = "0";
            });
            window.hoverOpen = true;
            window.blockedEvents = [];
            const card = document.getElementById("hover-card");
            for (const type of ["pointerleave", "pointerout", "mouseleave", "mouseout"]) {
              card.addEventListener(type, () => {
                window.blockedEvents.push(type);
                window.hoverOpen = false;
              });
            }
            window.addEventListener("keyup", (e) => {
              window.blockedEvents.push("keyup:" + e.key);
              window.hoverOpen = false;
            });
          </script>
        </body>
      </html>`,
      async (page) => {
        await page.waitForTimeout(120);
        const beforeFadeOpacity = await page.evaluate(() => Number.parseFloat(getComputedStyle(document.getElementById("fade-box")!).opacity));
        expect(beforeFadeOpacity).toBeGreaterThan(0);
        expect(beforeFadeOpacity).toBeLessThan(1);

        await injectPicker(page);
        await page.waitForTimeout(80);

        const frozenStates = await page.evaluate(() => {
          const run = document.getElementById("css-run")!.getAnimations()[0];
          const prePaused = document.getElementById("css-paused")!.getAnimations()[0];
          const fade = document.getElementById("fade-box")!.getAnimations()[0];
          const waapi = (window as unknown as { waapi: Animation }).waapi;
          return {
            stylePresent: document.querySelector("style[data-ui-annotator-freeze]") !== null,
            runState: run?.playState,
            prePausedState: prePaused?.playState,
            fadeState: fade?.playState,
            fadeOpacity: Number.parseFloat(getComputedStyle(document.getElementById("fade-box")!).opacity),
            waapiState: waapi.playState,
          };
        });
        expect(frozenStates.stylePresent).toBe(true);
        expect(frozenStates.runState).toBe("paused");
        expect(frozenStates.prePausedState).toBe("paused");
        expect(frozenStates.fadeState).toBe("paused");
        expect(frozenStates.fadeOpacity).toBeGreaterThan(0);
        expect(frozenStates.fadeOpacity).toBeLessThan(1);
        expect(frozenStates.waapiState).toBe("paused");

        // Newly triggered CSS animation stays paused while picker is active.
        await page.evaluate(() => document.getElementById("late-anim")!.classList.add("go"));
        await page.waitForTimeout(60);
        expect(
          await page.evaluate(() => document.getElementById("late-anim")!.getAnimations()[0]?.playState),
        ).toBe("paused");

        // Moving pointer off hover card and firing trailing shortcut keyup does not dismiss it.
        const cardBox = (await page.locator("#hover-card").boundingBox())!;
        await page.mouse.move(cardBox.x + cardBox.width / 2, cardBox.y + cardBox.height / 2);
        await page.mouse.move(cardBox.x + cardBox.width + 120, cardBox.y + cardBox.height + 80);
        await page.evaluate(() => {
          document.getElementById("hover-card")!.dispatchEvent(new MouseEvent("mouseleave", { bubbles: false }));
          document.getElementById("hover-card")!.dispatchEvent(new MouseEvent("mouseout", { bubbles: true }));
          document.getElementById("hover-card")!.dispatchEvent(new PointerEvent("pointerleave", { bubbles: false }));
          document.getElementById("hover-card")!.dispatchEvent(new PointerEvent("pointerout", { bubbles: true }));
          document.body.dispatchEvent(new KeyboardEvent("keyup", { key: "Alt", bubbles: true }));
        });
        expect(await page.evaluate(() => (window as unknown as { hoverOpen: boolean }).hoverOpen)).toBe(true);
        expect(await page.evaluate(() => (window as unknown as { blockedEvents: Array<string> }).blockedEvents)).toEqual([]);

        // Exiting picker removes pause stylesheet and resumes only animations paused by the annotator.
        await page.keyboard.press("Escape");
        await page.waitForTimeout(80);
        const resumedStates = await page.evaluate(() => ({
          stylePresent: document.querySelector("style[data-ui-annotator-freeze]") !== null,
          runState: document.getElementById("css-run")!.getAnimations()[0]?.playState,
          prePausedState: document.getElementById("css-paused")!.getAnimations()[0]?.playState,
          fadeState: document.getElementById("fade-box")!.getAnimations()[0]?.playState,
          lateState: document.getElementById("late-anim")!.getAnimations()[0]?.playState,
          waapiState: (window as unknown as { waapi: Animation }).waapi.playState,
        }));
        expect(resumedStates.stylePresent).toBe(false);
        expect(resumedStates.runState).toBe("running");
        expect(resumedStates.prePausedState).toBe("paused");
        expect(resumedStates.fadeState).toBe("running");
        expect(resumedStates.lateState).toBe("running");
        expect(resumedStates.waapiState).toBe("running");
      },
    );
  });

  test("snapshots ephemeral element and React metadata on selection so Save succeeds after unmount and scroll", async () => {
    await withPage(
      "/ephemeral-snapshot",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:40px;height:1400px;">
          <button id="toast-btn" style="padding:12px 20px;">Dismissing Toast</button>
        </body>
      </html>`,
      async (page) => {
        await page.evaluate(() => {
          (window as unknown as Record<string, unknown>).__nextProbeReact = [
            { name: "ToastBanner", source: "src/ToastBanner.tsx:18:4" },
          ];
        });
        await injectPicker(page);
        await clickCenterOf(page, "#toast-btn");

        const probes = await page.evaluate(
          () => (window as unknown as { __probeCalls: Array<{ attribute: string; foundTarget: boolean }> }).__probeCalls,
        );
        expect(probes).toHaveLength(1);
        expect(probes[0]?.foundTarget).toBe(true);
        // Probe attribute is cleaned up after probing.
        expect(
          await page.evaluate((attr) => document.querySelector(`[${attr}]`), probes[0]!.attribute),
        ).toBeNull();

        // Ephemeral toast unmounts and page scrolls before the user finishes typing.
        await page.evaluate(() => {
          document.getElementById("toast-btn")?.remove();
          window.scrollTo(0, 300);
        });
        await page.mouse.wheel(0, 100);
        await page.waitForTimeout(60);

        const stateBeforeSave = await getOverlayState(page);
        expect(stateBeforeSave?.hasForm).toBe(true);
        expect(stateBeforeSave?.formText).toContain("button#toast-btn");
        expect(stateBeforeSave?.formText).not.toContain("0 × 0");

        await saveNote(page, "Too faint on light bg");
        const grabs = await waitForSavedCount(page, 1);
        expect(grabs).toHaveLength(1);
        expect(grabs[0]?.note).toBe("Too faint on light bg");
        expect(grabs[0]?.element.id).toBe("toast-btn");
        expect(grabs[0]?.element.text).toBe("Dismissing Toast");
        expect(grabs[0]?.react).toEqual([{ name: "ToastBanner", source: "src/ToastBanner.tsx:18:4" }]);
        expect((await getOverlayState(page))?.hasToast).toBe(true);
      },
    );
  });

  test("re-promotes note panel with draft, focus, and caret intact when removable toast container or sole popover unmounts", async () => {
    await withPage(
      "/ephemeral-div-toast",
      `<!doctype html>
      <html>
        <body style="margin:0;padding:40px;height:1400px;">
          <div id="toast-container">
            <div id="toast" role="status" style="width:260px;padding:12px 16px;background:#eef;">Archived item</div>
          </div>
          <div id="btn-toast-container">
            <div id="btn-toast" role="status" style="width:260px;padding:12px 16px;background:#efe;">Button focus toast</div>
          </div>
          <div id="solo-pop" popover="auto" style="margin:120px 0 0 40px;padding:16px;">
            <button id="pop-btn" type="button">Inside popover</button>
          </div>
        </body>
      </html>`,
      async (page) => {
        await injectPicker(page);
        await clickCenterOf(page, "#toast");
        await page.keyboard.type("hello world");
        // Double-click "world" via real user input (no synthetic select event) and replace it.
        const dblClickPoint = await page.evaluate(() => {
          const host = document.querySelector("ui-annotator")!;
          const shadow = (window as unknown as { __shadowRoot: (el: Element) => ShadowRoot | null }).__shadowRoot(host)!;
          const textarea = shadow.querySelector("textarea")!;
          const rect = textarea.getBoundingClientRect();
          const style = getComputedStyle(textarea);
          const canvas = document.createElement("canvas");
          const ctx = canvas.getContext("2d")!;
          ctx.font = style.font;
          const prefixWidth = ctx.measureText("hello wo").width;
          const paddingLeft = Number.parseFloat(style.paddingLeft) || 0;
          const paddingTop = Number.parseFloat(style.paddingTop) || 0;
          const lineHeight = Number.parseFloat(style.lineHeight) || 18;
          return { x: rect.x + paddingLeft + prefixWidth, y: rect.y + paddingTop + lineHeight / 2 };
        });
        await page.mouse.dblclick(dblClickPoint.x, dblClickPoint.y);
        const beforeReplace = await page.evaluate(() => {
          const host = document.querySelector("ui-annotator")!;
          const shadow = (window as unknown as { __shadowRoot: (el: Element) => ShadowRoot | null }).__shadowRoot(host)!;
          const textarea = shadow.querySelector("textarea")!;
          return { start: textarea.selectionStart, end: textarea.selectionEnd };
        });
        expect(beforeReplace).toEqual({ start: 6, end: 11 });

        await page.keyboard.type("X");
        const beforeRemove = await page.evaluate(() => {
          const host = document.querySelector("ui-annotator")!;
          const shadow = (window as unknown as { __shadowRoot: (el: Element) => ShadowRoot | null }).__shadowRoot(host)!;
          const textarea = shadow.querySelector("textarea")!;
          return { value: textarea.value, start: textarea.selectionStart, end: textarea.selectionEnd };
        });
        expect(beforeRemove).toEqual({ value: "hello X", start: 7, end: 7 });

        await page.evaluate(() => {
          document.getElementById("toast-container")!.remove();
        });
        await page.waitForTimeout(60);

        const afterRemove = await getOverlayState(page);
        const afterRemoveSelection = await page.evaluate(() => {
          const host = document.querySelector("ui-annotator")!;
          const shadow = (window as unknown as { __shadowRoot: (el: Element) => ShadowRoot | null }).__shadowRoot(host)!;
          const textarea = shadow.querySelector("textarea")!;
          return { start: textarea.selectionStart, end: textarea.selectionEnd };
        });
        expect(afterRemove?.popoverOpen).toBe(true);
        expect(afterRemove?.hasForm).toBe(true);
        expect(afterRemove?.textareaValue).toBe("hello X");
        expect(afterRemove?.activeTag).toBe("textarea");
        expect(afterRemoveSelection).toEqual({ start: 7, end: 7 });
        expect(afterRemove?.formText).toContain("div#toast");
        expect(afterRemove?.formText).not.toContain("0 × 0");
        const formBox = await getShadowBox(page, "form");
        expect(formBox.width).toBeGreaterThan(0);
        expect(formBox.height).toBeGreaterThan(0);

        await page.keyboard.type("Y");
        const saveBox = await getShadowBox(page, "button[type='submit']");
        await page.mouse.click(saveBox.x + saveBox.width / 2, saveBox.y + saveBox.height / 2);
        const grabs = await waitForSavedCount(page, 1);
        expect(grabs[0]?.note).toBe("hello XY");
        expect(grabs[0]?.element.id).toBe("toast");

        // Verify focus stays on a focused shadow button when its toast container unmounts.
        await dispatchCommand(page, { type: "toggle-picker" });
        await clickCenterOf(page, "#btn-toast");
        await page.keyboard.type("keep");
        await page.keyboard.press("Tab");
        const beforeButtonUnmount = await getOverlayState(page);
        expect(beforeButtonUnmount?.activeTag).toBe("button");
        expect(beforeButtonUnmount?.activeText).toBeTruthy();

        await page.evaluate(() => {
          document.getElementById("btn-toast-container")!.remove();
        });
        await page.waitForTimeout(60);

        const afterButtonUnmount = await getOverlayState(page);
        expect(afterButtonUnmount?.popoverOpen).toBe(true);
        expect(afterButtonUnmount?.textareaValue).toBe("keep");
        expect(afterButtonUnmount?.activeTag).toBe("button");
        expect(afterButtonUnmount?.activeText).toBe(beforeButtonUnmount?.activeText);
        await page.keyboard.press("Escape");
        await page.waitForTimeout(40);

        // Also cover a sole open popover="auto" ancestor being removed while typing.
        await dispatchCommand(page, { type: "toggle-picker" });
        await page.evaluate(() => (document.getElementById("solo-pop") as HTMLElement).showPopover());
        await page.waitForTimeout(40);
        await clickCenterOf(page, "#pop-btn");
        await page.keyboard.type("draft");
        await page.evaluate(() => document.getElementById("solo-pop")!.remove());
        await page.waitForTimeout(60);

        const afterPopoverRemove = await getOverlayState(page);
        expect(afterPopoverRemove?.popoverOpen).toBe(true);
        expect(afterPopoverRemove?.hasForm).toBe(true);
        expect(afterPopoverRemove?.textareaValue).toBe("draft");
        expect(afterPopoverRemove?.activeTag).toBe("textarea");
        const popFormBox = await getShadowBox(page, "form");
        expect(popFormBox.width).toBeGreaterThan(0);
        expect(popFormBox.height).toBeGreaterThan(0);

        await page.keyboard.type("!");
        const popSaveBox = await getShadowBox(page, "button[type='submit']");
        await page.mouse.click(popSaveBox.x + popSaveBox.width / 2, popSaveBox.y + popSaveBox.height / 2);
        const allGrabs = await waitForSavedCount(page, 2);
        expect(allGrabs[1]?.note).toBe("draft!");
        expect(allGrabs[1]?.element.id).toBe("pop-btn");
      },
    );
  });

  test("freezes newly mounted shadow-root toast animations and navigated same-origin iframe documents", async () => {
    pages.set(
      "/anim-frame-a",
      `<!doctype html><html><body><p id="a">Frame A</p></body></html>`,
    );
    pages.set(
      "/anim-frame-b",
      `<!doctype html>
      <html>
        <head>
          <style>
            @keyframes slide { from { transform: translateX(0); } to { transform: translateX(40px); } }
            #frame-anim { width: 40px; height: 20px; background: teal; animation: slide 4s linear infinite; }
          </style>
        </head>
        <body><div id="frame-anim"></div></body>
      </html>`,
    );
    try {
      await withPage(
        "/dynamic-freeze-roots",
        `<!doctype html>
      <html>
        <body style="margin:0;padding:40px;">
          <div id="existing-host"></div>
          <iframe id="child-frame" src="/anim-frame-a" style="width:300px;height:120px;border:1px solid #ccc;"></iframe>
        </body>
      </html>`,
        async (page) => {
          await injectPicker(page);
          await page.waitForTimeout(60);

          // Attach a closed shadow root with a running animation to an already connected host
          // AND append a new closed shadow-root toast after activation.
          await page.evaluate(() => {
            const existingHost = document.getElementById("existing-host")!;
            const existingRoot = existingHost.attachShadow({ mode: "closed" });
            const existingStyle = document.createElement("style");
            existingStyle.textContent = `
              @keyframes bob { from { transform: translateY(0); } to { transform: translateY(20px); } }
              #existing-anim { width: 100px; height: 30px; background: steelblue; animation: bob 4s linear infinite; }
            `;
            const existingInner = document.createElement("div");
            existingInner.id = "existing-anim";
            existingRoot.append(existingStyle, existingInner);

            const toastHost = document.createElement("dynamic-toast");
            toastHost.id = "dynamic-toast";
            const root = toastHost.attachShadow({ mode: "closed" });
            const style = document.createElement("style");
            style.textContent = `
              @keyframes pulse { from { opacity: 1; } to { opacity: 0.2; } }
              #toast-anim { width: 100px; height: 30px; background: coral; animation: pulse 4s linear infinite; }
            `;
            const inner = document.createElement("div");
            inner.id = "toast-anim";
            root.append(style, inner);
            document.body.append(toastHost);
          });

          // Wait for periodic discovery and assert BOTH shadow roots freeze BEFORE navigating the iframe.
          await page.waitForTimeout(250);
          const frozenBeforeNav = await page.evaluate(() => {
            const getShadow = (window as unknown as { __shadowRoot: (el: Element) => ShadowRoot | null }).__shadowRoot;
            const existingRoot = getShadow(document.getElementById("existing-host")!)!;
            const existingAnim = existingRoot.getElementById("existing-anim")!.getAnimations()[0];
            const toastRoot = getShadow(document.getElementById("dynamic-toast")!)!;
            const toastAnim = toastRoot.getElementById("toast-anim")!.getAnimations()[0];
            return {
              existingStylePresent: existingRoot.querySelector("style[data-ui-annotator-freeze]") !== null,
              existingState: existingAnim?.playState,
              toastStylePresent: toastRoot.querySelector("style[data-ui-annotator-freeze]") !== null,
              toastState: toastAnim?.playState,
            };
          });
          expect(frozenBeforeNav.existingStylePresent).toBe(true);
          expect(frozenBeforeNav.existingState).toBe("paused");
          expect(frozenBeforeNav.toastStylePresent).toBe(true);
          expect(frozenBeforeNav.toastState).toBe("paused");

          // Navigate the same-origin iframe to a document with a running CSS animation.
          const frame = page.locator("#child-frame");
          await page.evaluate(() => {
            (document.getElementById("child-frame") as HTMLIFrameElement).src = "/anim-frame-b";
          });
          await frame.evaluate(
            (el) =>
              new Promise<void>((resolve) => {
                const iframe = el as HTMLIFrameElement;
                if (iframe.contentDocument?.getElementById("frame-anim")) {
                  resolve();
                  return;
                }
                iframe.addEventListener("load", () => resolve(), { once: true });
              }),
          );
          await page.waitForTimeout(80);

          const frozenFrame = await page.evaluate(() => {
            const frameDoc = (document.getElementById("child-frame") as HTMLIFrameElement).contentDocument!;
            const frameAnim = frameDoc.getElementById("frame-anim")!.getAnimations()[0];
            return {
              frameStylePresent: frameDoc.querySelector("style[data-ui-annotator-freeze]") !== null,
              frameState: frameAnim?.playState,
            };
          });
          expect(frozenFrame.frameStylePresent).toBe(true);
          expect(frozenFrame.frameState).toBe("paused");

          // Exit cleans up dynamic shadow-root and navigated iframe stylesheets and resumes animations.
          await page.keyboard.press("Escape");
          await page.waitForTimeout(80);
          const resumed = await page.evaluate(() => {
            const getShadow = (window as unknown as { __shadowRoot: (el: Element) => ShadowRoot | null }).__shadowRoot;
            const existingRoot = getShadow(document.getElementById("existing-host")!)!;
            const existingAnim = existingRoot.getElementById("existing-anim")!.getAnimations()[0];
            const toastRoot = getShadow(document.getElementById("dynamic-toast")!)!;
            const toastAnim = toastRoot.getElementById("toast-anim")!.getAnimations()[0];
            const frameDoc = (document.getElementById("child-frame") as HTMLIFrameElement).contentDocument!;
            const frameAnim = frameDoc.getElementById("frame-anim")!.getAnimations()[0];
            return {
              existingStylePresent: existingRoot.querySelector("style[data-ui-annotator-freeze]") !== null,
              existingState: existingAnim?.playState,
              toastStylePresent: toastRoot.querySelector("style[data-ui-annotator-freeze]") !== null,
              toastState: toastAnim?.playState,
              frameStylePresent: frameDoc.querySelector("style[data-ui-annotator-freeze]") !== null,
              frameState: frameAnim?.playState,
            };
          });
          expect(resumed.existingStylePresent).toBe(false);
          expect(resumed.existingState).toBe("running");
          expect(resumed.toastStylePresent).toBe(false);
          expect(resumed.toastState).toBe("running");
          expect(resumed.frameStylePresent).toBe(false);
          expect(resumed.frameState).toBe("running");
        },
      );
    } finally {
      pages.delete("/anim-frame-a");
      pages.delete("/anim-frame-b");
    }
  });
});
