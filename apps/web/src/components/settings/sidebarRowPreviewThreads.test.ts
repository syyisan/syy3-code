import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { mFallback } from "gt-react";
import { expect, it } from "vite-plus/test";

import { previewThreads } from "./sidebarRowPreviewThreads";

/** mulberry32: a repeatable stand-in for Math.random. */
function seededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

it("puts every sample title first about equally often across seeds", () => {
  const seeds = 1600;
  const firstCounts = new Map<string, number>();
  for (let seed = 0; seed < seeds; seed += 1) {
    const [first] = previewThreads({
      environmentId: EnvironmentId.make("environment-1"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      resolve: mFallback,
      now: 0,
      random: seededRandom(seed),
    });
    firstCounts.set(first!.thread.title, (firstCounts.get(first!.thread.title) ?? 0) + 1);
  }
  const expected = seeds / firstCounts.size;
  expect(firstCounts.size).toBe(8);
  for (const count of firstCounts.values()) {
    expect(Math.abs(count - expected)).toBeLessThan(expected * 0.25);
  }
});
