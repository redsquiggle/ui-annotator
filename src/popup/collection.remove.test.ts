import { expect, test } from "bun:test";
import { Effect } from "effect";

import { grabStorageKey } from "../grab/grab.models.ts";
import { chromeCollection } from "./collection.chrome.layer.ts";
import { sampleGrabs } from "./collection.stub.layer.ts";

const createMockLocks = () => {
  const queues = new Map<string, Promise<void>>();
  return {
    request: async <T>(
      name: string,
      _options: { mode?: "exclusive" | "shared" },
      callback: () => Promise<T> | T,
    ): Promise<T> => {
      const previous = queues.get(name) ?? Promise.resolve();
      let release!: () => void;
      const current = new Promise<void>((resolve) => {
        release = resolve;
      });
      queues.set(name, current);
      await previous;
      try {
        return await callback();
      } finally {
        release();
        if (queues.get(name) === current) queues.delete(name);
      }
    },
  };
};

test("Chrome deletes saved and archived grabs by local key without reading images", async () => {
  const environment = globalThis as unknown as { chrome?: typeof chrome };
  const original = environment.chrome;
  const originalLocks = Object.getOwnPropertyDescriptor(navigator, "locks");
  const entries = new Map(sampleGrabs.map((grab) => [
    grabStorageKey(grab.id),
    grab.archivedAt ? { ...grab, image: "data:image/webp;base64,UklGRg==" } : grab,
  ]));
  const remove = async (keys: ReadonlyArray<string>) => {
    for (const key of keys) entries.delete(key);
  };
  try {
    Object.defineProperty(navigator, "locks", { configurable: true, value: createMockLocks() });
    environment.chrome = { storage: { local: { remove } } } as unknown as typeof chrome;
    await Effect.runPromise(chromeCollection.remove([sampleGrabs[0]!.id, sampleGrabs[2]!.id]));
    expect([...entries.values()]).toEqual([sampleGrabs[1]!]);
  } finally {
    if (original === undefined) delete environment.chrome;
    else environment.chrome = original;
    if (originalLocks) Object.defineProperty(navigator, "locks", originalLocks);
    else Reflect.deleteProperty(navigator, "locks");
  }
});
