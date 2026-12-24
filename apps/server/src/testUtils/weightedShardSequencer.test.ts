import { expect, it } from "vite-plus/test";
import type { TestSpecification, Vitest } from "vite-plus/test/node";

import shardWeights from "./shardWeights.json" with { type: "json" };
import { WeightedShardSequencer } from "./weightedShardSequencer.ts";

it.each([1, 2, 6])("puts every file in exactly one of %i shards", async (count) => {
  const files = [...Object.keys(shardWeights.linux), "src/new.test.ts", "src/other.test.ts"];
  const specs = files.map((file) => ({ moduleId: `/server/${file}` }) as TestSpecification);
  const shards = await Promise.all(
    Array.from({ length: count }, (_, index) =>
      new WeightedShardSequencer({
        config: { root: "/server", shard: { index: index + 1, count } },
      } as Vitest).shard(specs),
    ),
  );
  expect(
    shards
      .flat()
      .map((spec) => spec.moduleId)
      .sort(),
  ).toEqual(specs.map((spec) => spec.moduleId).sort());
});
