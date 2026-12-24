import { expect, test } from "bun:test";
import { Schema } from "effect";

import { GrabRequest } from "../grab/grab.models.ts";
import { probeAttribute, saveGrab } from "./content.dom.ts";

const withGlobals = async (overrides: Record<string, unknown>, run: () => Promise<void>) => {
  const previous = Object.entries(overrides).map(([key]) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  for (const [key, value] of Object.entries(overrides)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  try {
    await run();
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
};

const makeElement = () => {
  const attributes = new Map<string, string>();
  const removed: Array<string> = [];
  const doc = { title: "LAN App", defaultView: null };
  const element = {
    isConnected: true,
    localName: "button",
    id: "submit",
    classList: ["primary"],
    namespaceURI: "http://www.w3.org/1999/xhtml",
    parentElement: null,
    parentNode: null,
    innerText: "Submit",
    ownerDocument: doc,
    getRootNode: () => doc,
    getAttribute: () => null,
    setAttribute: (name: string, value: string) => attributes.set(name, value),
    removeAttribute: (name: string) => {
      removed.push(name);
      attributes.delete(name);
    },
  } as unknown as Element;
  return { element, doc, attributes, removed };
};

test("generates probe attributes and saves without crypto.randomUUID", async () => {
  const { element, doc, attributes, removed } = makeElement();
  const events: Array<string> = [];
  const sent: Array<{ type: string; request: unknown }> = [];
  const state = { saving: false, error: undefined as string | undefined };

  await withGlobals(
    {
      crypto: {
        randomUUID: undefined,
        getRandomValues: (bytes: Uint8Array) => {
          bytes.set([0x0a, 0x1b, 0x2c, 0x3d, 0x4e, 0x5f]);
          return bytes;
        },
      },
      document: doc,
      location: { href: "http://192.168.1.20:3000/settings" },
      chrome: {
        runtime: {
          sendMessage: async (message: { type: string; request: unknown }) => {
            sent.push(message);
            const { probeAttribute: attr } = Schema.decodeUnknownSync(GrabRequest)(message.request);
            expect(attributes.get(attr)).toBe("target");
            return { ok: true };
          },
        },
      },
    },
    async () => {
      expect(probeAttribute()).toBe("data-ui-grab-0a1b2c3d4e5f");
      await saveGrab(element, "  Check spacing  ", {
        onStart: () => {
          state.saving = true;
          state.error = undefined;
          events.push("start");
        },
        onSaved: () => {
          state.saving = false;
          events.push("saved");
        },
        onError: (message) => {
          state.saving = false;
          state.error = message;
          events.push("error");
        },
      });
    },
  );

  expect(events).toEqual(["start", "saved"]);
  expect(state).toEqual({ saving: false, error: undefined });
  expect(sent).toHaveLength(1);
  const decoded = Schema.decodeUnknownSync(GrabRequest)(sent[0]!.request);
  expect(decoded.probeAttribute).toMatch(/^data-ui-grab-[a-z0-9]+$/);
  expect(decoded.probeAttribute).toBe("data-ui-grab-0a1b2c3d4e5f");
  expect(removed).toEqual(["data-ui-grab-0a1b2c3d4e5f"]);
  expect(attributes.size).toBe(0);
});

test("catches save-path failures before attribute assignment and resets saving", async () => {
  const { element, doc, removed } = makeElement();
  const state = { saving: false, error: undefined as string | undefined };
  let saved = false;
  let sentCount = 0;

  await withGlobals(
    {
      crypto: {
        randomUUID: undefined,
        getRandomValues: () => {
          throw new Error("Entropy unavailable");
        },
      },
      document: doc,
      location: { href: "http://192.168.1.20:3000/settings" },
      chrome: {
        runtime: {
          sendMessage: async () => {
            sentCount += 1;
            return { ok: true };
          },
        },
      },
    },
    async () => {
      await saveGrab(element, "Keep my note", {
        onStart: () => {
          state.saving = true;
          state.error = undefined;
        },
        onSaved: () => {
          saved = true;
        },
        onError: (message) => {
          state.saving = false;
          state.error = message;
        },
      });
    },
  );

  expect(saved).toBe(false);
  expect(sentCount).toBe(0);
  expect(state.saving).toBe(false);
  expect(state.error).toBe("Not saved: Entropy unavailable");
  expect(removed).toEqual([]);
});
