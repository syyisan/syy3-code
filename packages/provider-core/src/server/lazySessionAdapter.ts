import type {
  OrchestrationV2ProviderCapabilities,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";

import { ProviderAdapterOpenSessionError, ProviderAdapterV2 } from "./ProviderAdapter.ts";
import { turnScopedSelectionTransition } from "./selectionTransition.ts";

class ProviderAdapterModuleLoadError extends Schema.TaggedError<ProviderAdapterModuleLoadError>()(
  "ProviderAdapterModuleLoadError",
  { cause: Schema.Defect() },
) {}

export const makeLazySessionAdapter = Effect.fn("ProviderAdapterV2.makeLazySessionAdapter")(
  function* <Module, E, R>(options: {
    readonly instanceId: ProviderInstanceId;
    readonly driver: ProviderDriverKind;
    readonly capabilities: OrchestrationV2ProviderCapabilities;
    readonly load: () => Promise<Module>;
    readonly make: (module: Module) => Effect.Effect<ProviderAdapterV2["Service"], E, R>;
  }) {
    const services = yield* Effect.context<R>();
    const adapter = yield* Cache.makeWith(
      (_key: "adapter") =>
        Effect.tryPromise({
          try: options.load,
          catch: (cause) => new ProviderAdapterModuleLoadError({ cause }),
        }).pipe(Effect.flatMap(options.make), Effect.provide(services)),
      {
        capacity: 1,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
      },
    );

    return ProviderAdapterV2.of({
      instanceId: options.instanceId,
      driver: options.driver,
      getCapabilities: Effect.fn("ProviderAdapterV2.lazyGetCapabilities")(() =>
        Effect.succeed(options.capabilities),
      ),
      planSelectionTransition: Effect.fn("ProviderAdapterV2.lazyPlanSelectionTransition")(() =>
        Effect.succeed(turnScopedSelectionTransition()),
      ),
      openSession: Effect.fn("ProviderAdapterV2.lazyOpenSession")(function* (input) {
        const loaded = yield* Cache.get(adapter, "adapter").pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapterOpenSessionError({
                driver: options.driver,
                providerSessionId: input.providerSessionId,
                cause,
              }),
          ),
        );
        return yield* loaded.openSession(input);
      }),
    });
  },
);
