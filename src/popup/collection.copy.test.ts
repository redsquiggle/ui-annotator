import { expect, test } from "bun:test";
import { Effect, Layer, Stream } from "effect";

import type { Settings } from "../settings/settings.models.ts";
import { collectionStubLayer, sampleGrabs } from "./collection.stub.layer.ts";
import { Collection, CollectionError, copyGrabs } from "./collection.service.ts";

test("copying archives the grabs and keeps an earlier archive time", async () => {
  const [saved, , archived] = sampleGrabs;
  const after = await Effect.gen(function* () {
    expect(yield* copyGrabs([saved!, archived!])).toEqual({ count: 2, archived: true });
    const collection = yield* Collection;
    return yield* Stream.runHead(collection.grabs);
  }).pipe(Effect.provide(collectionStubLayer()), Effect.runPromise);

  const byId = new Map(after._tag === "Some" ? after.value.map((grab) => [grab.id, grab.archivedAt]) : []);
  expect(byId.get(saved!.id)).toBeNumber();
  expect(byId.get(archived!.id)).toBe(archived!.archivedAt);
  expect(byId.get(sampleGrabs[1]!.id)).toBeUndefined();
});

test("a failed clipboard write archives nothing", async () => {
  const [saved] = sampleGrabs;
  const after = await Effect.gen(function* () {
    const failed = yield* copyGrabs([saved!]).pipe(Effect.flip);
    const collection = yield* Collection;
    return { failed, grabs: yield* Stream.runHead(collection.grabs) };
  }).pipe(Effect.provide(collectionStubLayer({ failCopy: true })), Effect.runPromise);

  expect(after.failed.message).toContain("Couldn't copy");
  expect(after.grabs._tag === "Some" && after.grabs.value.find(({ id }) => id === saved!.id)?.archivedAt).toBeUndefined();
});

test("copyGrabs respects custom templates and archiveOnCopy: false", async () => {
  const [saved] = sampleGrabs;
  let clipboard = "";
  let archiveCalls = 0;

  const baseLayer = collectionStubLayer({
    settings: {
      wrapperTemplate: "Review ({{count}}):\n{{grabs}}",
      itemTemplate: "- {{text}} ({{note}})",
      archiveOnCopy: false,
      showOutlines: true,
    },
  });
  const captureLayer = Layer.effect(Collection)(
    Effect.gen(function* () {
      const base = yield* Collection;
      return {
        ...base,
        writeClipboard: (text) =>
          Effect.sync(() => {
            clipboard = text;
          }),
        archive: () =>
          Effect.sync(() => {
            archiveCalls += 1;
          }),
      };
    }),
  ).pipe(Layer.provide(baseLayer));

  const outcome = await Effect.gen(function* () {
    const result = yield* copyGrabs([saved!]);
    const collection = yield* Collection;
    return { result, grabs: yield* Stream.runHead(collection.grabs) };
  }).pipe(Effect.provide(captureLayer), Effect.runPromise);

  expect(outcome.result).toEqual({ count: 1, archived: false });
  expect(clipboard).toBe("Review (1):\n- Place order (Make this button match the secondary style)");
  expect(archiveCalls).toBe(0);
  expect(outcome.grabs._tag === "Some" && outcome.grabs.value.find(({ id }) => id === saved!.id)?.archivedAt).toBeUndefined();
});

test("copyGrabs with archiveOnCopy: true writes custom prompt and ignores archive failures after clipboard success", async () => {
  const [saved, , archived] = sampleGrabs;
  let clipboard = "";
  let archiveCalls = 0;

  const baseLayer = collectionStubLayer({
    settings: {
      wrapperTemplate: "Batch {{count}}:\n{{grabs}}",
      itemTemplate: "* {{index}}: {{note}}{{^note}}(none){{/note}}",
      archiveOnCopy: true,
      showOutlines: true,
    },
  });
  const failingArchiveLayer = Layer.effect(Collection)(
    Effect.gen(function* () {
      const base = yield* Collection;
      return {
        ...base,
        writeClipboard: (text) =>
          Effect.sync(() => {
            clipboard = text;
          }),
        archive: () =>
          Effect.suspend(() => {
            archiveCalls += 1;
            return Effect.fail(new CollectionError({ message: "archive failed" }));
          }),
      };
    }),
  ).pipe(Layer.provide(baseLayer));

  const result = await Effect.runPromise(
    copyGrabs([saved!, archived!]).pipe(Effect.provide(failingArchiveLayer)),
  );

  expect(result).toEqual({ count: 2, archived: true });
  expect(archiveCalls).toBe(1);
  expect(clipboard).toBe(
    "Batch 2:\n* 1: Tighten the spacing between the price and the label\n\n* 2: Make this button match the secondary style",
  );
});

test("copyGrabs writes grabs oldest first without mutating newest-first input", async () => {
  const input = Object.freeze([sampleGrabs[0]!, sampleGrabs[1]!, sampleGrabs[2]!]);
  const snapshot = [...input];
  let clipboard = "";

  const baseLayer = collectionStubLayer();
  const captureLayer = Layer.effect(Collection)(
    Effect.gen(function* () {
      const base = yield* Collection;
      return {
        ...base,
        writeClipboard: (text) =>
          Effect.sync(() => {
            clipboard = text;
          }),
      };
    }),
  ).pipe(Layer.provide(baseLayer));

  await Effect.runPromise(copyGrabs(input).pipe(Effect.provide(captureLayer)));

  expect(input).toEqual(snapshot);
  expect(clipboard.indexOf("PriceRow")).toBeLessThan(clipboard.indexOf("Close"));
  expect(clipboard.indexOf("Close")).toBeLessThan(clipboard.indexOf("Place order"));
});

test("copyGrabs preserves input order when capture timestamps match", async () => {
  const createdAt = Date.UTC(2026, 9, 27, 10, 0);
  const first = { ...sampleGrabs[0]!, createdAt, note: "First captured" };
  const second = { ...sampleGrabs[1]!, createdAt, note: "Second captured" };
  let clipboard = "";

  const baseLayer = collectionStubLayer({
    settings: {
      wrapperTemplate: "{{grabs}}",
      itemTemplate: "{{index}}: {{note}}",
      archiveOnCopy: false,
      showOutlines: true,
    },
  });
  const captureLayer = Layer.effect(Collection)(
    Effect.gen(function* () {
      const base = yield* Collection;
      return {
        ...base,
        writeClipboard: (text) =>
          Effect.sync(() => {
            clipboard = text;
          }),
      };
    }),
  ).pipe(Layer.provide(baseLayer));

  await Effect.runPromise(copyGrabs([first, second]).pipe(Effect.provide(captureLayer)));

  expect(clipboard).toBe("1: First captured\n\n2: Second captured");
});

test("workerCollection-style clipboard override respects updated settings", async () => {
  const [saved] = sampleGrabs;
  let clipboard = "";
  const customSettings: Settings = {
    wrapperTemplate: "Worker ({{count}}):\n{{grabs}}",
    itemTemplate: "{{tag}} -> {{note}}",
    archiveOnCopy: false,
    showOutlines: true,
  };

  const baseLayer = collectionStubLayer();
  const workerLayer = Layer.effect(Collection)(
    Effect.gen(function* () {
      const base = yield* Collection;
      return {
        ...base,
        writeClipboard: (text) =>
          Effect.sync(() => {
            clipboard = text;
          }),
      };
    }),
  ).pipe(Layer.provide(baseLayer));

  const outcome = await Effect.gen(function* () {
    const collection = yield* Collection;
    yield* collection.saveSettings(customSettings);
    const result = yield* copyGrabs([saved!]);
    return { result, grabs: yield* Stream.runHead(collection.grabs) };
  }).pipe(Effect.provide(workerLayer), Effect.runPromise);

  expect(outcome.result).toEqual({ count: 1, archived: false });
  expect(clipboard).toBe("Worker (1):\nbutton -> Make this button match the secondary style");
  expect(outcome.grabs._tag === "Some" && outcome.grabs.value.find(({ id }) => id === saved!.id)?.archivedAt).toBeUndefined();
});
