import { expect, test } from "bun:test";

import { sampleGrabs } from "./collection.stub.layer.ts";
import { sites } from "./popup.sites.ts";

test("keeps the chosen site listed after its last grab is removed", () => {
  const [checkout, storybook] = sampleGrabs;
  const active = "http://localhost:5173";
  const chosen = "http://localhost:6006";

  expect(sites([checkout!, storybook!], chosen, active).visible).toEqual([storybook!]);

  const afterRemove = sites([checkout!], chosen, active);
  expect(afterRemove.visible).toEqual([]);
  expect(afterRemove.options).toEqual([
    { origin: active, count: 1 },
    { origin: chosen, count: 0 },
  ]);
});
