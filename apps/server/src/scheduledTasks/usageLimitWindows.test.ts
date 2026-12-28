import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { ScheduledTaskUsageLimitWindows } from "./usageLimitRetry.ts";
import * as UsageLimitWindows from "./usageLimitWindows.ts";

it.effect("a slow read outlives the wait of the scheduled task that started it", () => {
  const old = { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 40 } as const;
  let windows = [old];
  const instance = {
    snapshot: {
      getSnapshot: Effect.sync(() => ({ usageLimits: { checkedAt: "", windows } })),
      refreshStaleUsage: () =>
        Effect.sleep("30 seconds").pipe(
          Effect.andThen(
            Effect.sync(() => {
              windows = [];
            }),
          ),
        ),
    },
  } as unknown as ProviderInstance;
  return Effect.gen(function* () {
    const read = yield* ScheduledTaskUsageLimitWindows;
    const waiting = yield* read(ProviderInstanceId.make("codex")).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    yield* TestClock.adjust("20 seconds");
    assert.deepStrictEqual(yield* Fiber.join(waiting), [old]);
    yield* TestClock.adjust("10 seconds");
    assert.deepStrictEqual(windows, []);
  }).pipe(
    Effect.provide(
      UsageLimitWindows.layer.pipe(
        Layer.provide(
          Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
            getInstance: () => Effect.succeed(instance),
          }),
        ),
      ),
    ),
  );
});
