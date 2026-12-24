import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ProviderUsageService from "../provider/ProviderUsageService.ts";
import { ScheduledTaskUsageLimitWindows } from "./usageLimitRetry.ts";

export const layer = Layer.effect(
  ScheduledTaskUsageLimitWindows,
  Effect.gen(function* () {
    const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
    const scope = yield* Effect.scope;
    return Effect.fn("ScheduledTaskUsageLimitWindows.read")(function* (instanceId) {
      const snapshot = (yield* instances.getInstance(instanceId))?.snapshot;
      if (!snapshot) return [];
      // The run just hit its limit, which the last reading may predate. This joins the read that
      // the failed turn started, or starts the one that read then joins.
      const reading = yield* (snapshot.refreshStaleUsage?.("read") ?? Effect.void).pipe(
        Effect.ignoreCause({ log: true }),
        Effect.forkIn(scope),
      );
      // Only the wait times out: stopping the read would take it from everyone who joined it.
      yield* Fiber.await(reading).pipe(Effect.timeoutOption(ProviderUsageService.USAGE_READ_WAIT));
      return (yield* snapshot.getSnapshot).usageLimits?.windows ?? [];
    });
  }),
);
