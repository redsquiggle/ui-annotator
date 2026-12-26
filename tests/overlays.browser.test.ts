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
};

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
    (window as unknown as Record<string, unknown>).__savedGrabs = saved;
    (window as unknown as Record<string, unknown>).__shadowRoot = (el: Element) => roots.get(el) ?? null;
    (window as unknown as Record<string, unknown>).chrome = {
      dom: {
        openOrClosedShadowRoot: (el: Element) => roots.get(el) ?? null,
      },
      runtime: {
        sendMessage: async (message: { type?: string; request?: unknown }) => {
          if (message?.type === "grab") {
            saved.push(message.request);
            return { ok: true };
          }
          return { ok: false, message: "Unexpected message" };
        },
      },
    };
  });
};

const injectPicker = async (page: Page) => {
  await page.addScriptTag({ path: contentScriptPath });
  await page.waitForTimeout(80);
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
    const dialog = shadow.querySelector("dialog");
    const shieldCount = shadow.querySelectorAll("[data-frame-shield]").length;
    const status = shadow.querySelector("[role='status']");
    const activeEl = shadow.activeElement;
    return {
      popoverOpen: host.matches(":popover-open"),
      popoverMode: (host as HTMLElement).popover,
      shieldCount,
      hasModalDialog: dialog !== null && dialog.matches(":modal"),
      hasForm: form !== null,
      formText: form?.textContent ?? "",
      textareaValue: textarea?.value ?? "",
      activeTag: activeEl?.localName ?? null,
      activeText: activeEl?.textContent?.trim() ?? null,
      statusText: status?.textContent?.trim() ?? "",
      hintPresent: shadow.textContent?.includes("Click an element") ?? false,
      saveDisabled: saveButton?.disabled ?? false,
      hasToast: shadow.textContent?.includes("Grab saved.") ?? false,
    };
  });

const getSavedGrabs = async (page: Page) =>
  page.evaluate(() => (window as unknown as { __savedGrabs: Array<SavedGrab> }).__savedGrabs);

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

const saveNote = async (page: Page, note: string, method: "click" | "enter" = "click") => {
  await page.evaluate((value) => {
    const host = document.querySelector("ui-annotator")!;
    const shadow = (window as unknown as { __shadowRoot: (el: Element) => ShadowRoot | null }).__shadowRoot(host)!;
    const textarea = shadow.querySelector("textarea")!;
    textarea.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    setter.call(textarea, value);
    textarea.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
  }, note);
  if (method === "enter") {
    await page.keyboard.press("Enter");
  } else {
    await page.evaluate(() => {
      const host = document.querySelector("ui-annotator")!;
      const shadow = (window as unknown as { __shadowRoot: (el: Element) => ShadowRoot | null }).__shadowRoot(host)!;
      shadow.querySelector<HTMLButtonElement>("button[type='submit']")!.click();
    });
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
          <iframe id="sandbox-frame" sandbox="" srcdoc="<button>Sandboxed</button>" style="width:120px;height:60px;border:1px solid #999;"></iframe>
          <dialog id="frame-dlg" style="width:320px;height:160px;padding:16px;">
            <iframe id="dlg-frame" src="/frame-inner" style="width:260px;height:100px;border:2px solid #555;"></iframe>
          </dialog>
        </body>
      </html>`,
      async (page) => {
        await page.locator("#solo-frame").waitFor();
        await page.waitForTimeout(80);
        await injectPicker(page);
        // Cross-origin/sandboxed frame gets a transparent shield; same-origin frames use capture listeners.
        expect((await getOverlayState(page))?.shieldCount).toBe(1);

        // Standalone same-origin iframe (intercepted by data-layer).
        await clickCenterOf(page, "#frame-btn", "#solo-frame");
        expect(
          await page.frameLocator("#solo-frame").locator("body").evaluate(() => (window as unknown as { frameClicks: number }).frameClicks),
        ).toBe(0);
        expect((await getOverlayState(page))?.formText).toContain("button#frame-btn");
        await saveNote(page, "Solo iframe note");
        let grabs = await waitForSavedCount(page, 1);
        expect(grabs[0]?.locator.some((hop) => hop.root === "frame")).toBe(true);
        expect(grabs[0]?.element.id).toBe("frame-btn");

        // Same-origin iframe inside a native modal <dialog> (host outside dialog is inert, intercepted by frame listener).
        await page.evaluate(() => (document.getElementById("frame-dlg") as HTMLDialogElement).showModal());
        await page.waitForTimeout(60);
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
});
