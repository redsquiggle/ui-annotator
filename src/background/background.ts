import { Effect, Layer, Option, Schema } from "effect";

import { Grab, GrabRequest, grabStorageKey, ReactComponents } from "../grab/grab.models.ts";
import { attempt, chromeCollection, readGrabs, setWithQuotaCompaction } from "../popup/collection.chrome.layer.ts";
import { Collection, copyGrabs } from "../popup/collection.service.ts";
import { originOf } from "../popup/popup.sites.ts";
import { probeReact } from "./react.probe.ts";

// Keeps saved notes and page details out of content scripts, which run inside web pages.
void chrome.storage.local.setAccessLevel({ accessLevel: "TRUSTED_CONTEXTS" });
void chrome.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => undefined);

const decodeRequest = Schema.decodeUnknownSync(GrabRequest);
const decodeReact = Schema.decodeUnknownOption(ReactComponents);

const offscreenUrl = "src/offscreen/offscreen.html";

const writeClipboardOffscreen = async (text: string) => {
  // A worker restart mid-copy can leave the page open, and Chrome allows only one.
  await chrome.offscreen.closeDocument().catch(() => undefined);
  await chrome.offscreen.createDocument({
    url: offscreenUrl,
    reasons: [chrome.offscreen.Reason.CLIPBOARD],
    justification: "Copy the grab prompt from a keyboard shortcut",
  });
  try {
    const reply: { ok?: boolean; message?: string } | undefined = await chrome.runtime.sendMessage({ type: "clipboard", text });
    if (!reply?.ok) throw new Error(reply?.message ?? "the clipboard page didn't answer");
  } finally {
    await chrome.offscreen.closeDocument();
  }
};

const workerCollection = Layer.succeed(Collection)({
  ...chromeCollection,
  writeClipboard: (text) => attempt(() => writeClipboardOffscreen(text), "Couldn't copy to the clipboard"),
});

const flashBadge = async (tabId: number, text: string) => {
  await chrome.action.setBadgeText({ tabId, text });
  setTimeout(() => void chrome.action.setBadgeText({ tabId, text: "" }), 3000);
};

const showError = async (tabId: number, title: string) => {
  await chrome.action.setBadgeText({ tabId, text: "!" });
  await chrome.action.setTitle({ tabId, title });
};

/** Copies the saved (not archived) grabs from the tab's site; the badge shows how many. */
const copySiteGrabs = async (tabId: number) => {
  // Re-read the tab: the activeTab grant from the shortcut is what exposes its URL.
  const { url } = await chrome.tabs.get(tabId);
  const origin = url === undefined ? undefined : originOf(url);
  const grabs = (await readGrabs()).filter(
    (grab) => grab.archivedAt === undefined && originOf(grab.page.url) === origin,
  );
  if (grabs.length === 0) return flashBadge(tabId, "0");
  await Effect.runPromise(copyGrabs(grabs).pipe(Effect.provide(workerCollection)));
  await flashBadge(tabId, String(grabs.length));
};

// Ignores repeat presses while a copy runs, so one prompt never races another for the clipboard.
let copying = false;

// The shortcut grants activeTab for this tab; restricted pages reject the injection.
chrome.commands.onCommand.addListener(async (command, tab) => {
  if (tab?.id === undefined) return;
  if (command === "toggle-selection") {
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
    } catch (error) {
      await showError(tab.id, `UI Annotator can't select on this page: ${String(error)}`);
    }
  }
  if (command === "copy-all" && !copying) {
    copying = true;
    try {
      await copySiteGrabs(tab.id);
    } catch (error) {
      await showError(tab.id, `UI Annotator couldn't copy: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      copying = false;
    }
  }
});

const saveGrab = async (message: unknown, sender: chrome.runtime.MessageSender) => {
  const tab = sender.tab;
  if (tab?.id === undefined || sender.frameId !== 0)
    throw new Error("Grabs can only be saved from a page's top frame.");
  const request = decodeRequest(message);

  // Enrichment only: a page without React, or a failed probe, still yields a grab.
  const probed = await chrome.scripting
    .executeScript({ target: { tabId: tab.id }, world: "MAIN", func: probeReact, args: [request.probeAttribute] })
    .then(([result]) => result?.result)
    .catch(() => undefined);
  const react = Option.getOrElse(decodeReact(probed), () => []);

  const grab: Grab = {
    id: crypto.randomUUID(),
    createdAt: Date.now(),
    note: request.note,
    page: request.page,
    element: request.element,
    locator: request.locator,
    react,
  };
  await setWithQuotaCompaction({ [grabStorageKey(grab.id)]: Schema.encodeSync(Grab)(grab) }).catch(() => {
    throw new Error("Couldn't save on this device. Try again.");
  });
};

chrome.runtime.onMessage.addListener((message: { type?: unknown; request?: unknown }, sender, respond) => {
  if (message.type !== "grab") return false;
  saveGrab(message.request, sender).then(
    () => respond({ ok: true }),
    (error: unknown) =>
      respond({
        ok: false,
        message: error instanceof Error ? error.message : String(error),
      }),
  );
  return true;
});
