import { expect, test } from "bun:test";
import { Effect, Stream } from "effect";

import { collectionStubLayer, sampleGrabs } from "./collection.stub.layer.ts";
import { Collection, copyGrabs } from "./collection.service.ts";

test("copying archives the grabs and keeps an earlier archive time", async () => {
  const [saved, , archived] = sampleGrabs;
  const after = await Effect.gen(function* () {
    expect(yield* copyGrabs([saved!, archived!])).toEqual({ count: 2 });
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
