import { makeLazySessionAdapter } from "@t3tools/provider-core/server/lazySessionAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  ProviderAdapterDriverCreateError,
  type ProviderAdapterDriver,
  type ProviderAdapterDriverCreateInput,
} from "@t3tools/provider-core/server/adapterDriver";

import { PiSettings } from "../settings.ts";
import { PiProviderCapabilitiesV2 } from "./capabilities.ts";
import { PI_FLAVOR, type PiFlavor } from "./flavor.ts";
import { makePiGatewaySource } from "./gateway.ts";

const DEFAULT_PI_SETTINGS = Schema.decodeSync(PiSettings)({});

export type PiAdapterV2DriverEnv =
  | ChildProcessSpawner.ChildProcessSpawner
  | FileSystem.FileSystem
  | Path.Path
  | IdAllocator.IdAllocatorV2
  | McpProviderSessions.McpProviderSessions
  | ProviderHost.ProviderHost;

export function createPiAdapterV2Driver(options: {
  readonly flavor: PiFlavor;
  readonly configSchema: typeof PiSettings;
  readonly defaultConfig: () => PiSettings;
}): ProviderAdapterDriver<PiSettings, PiAdapterV2DriverEnv> {
  const { flavor, configSchema, defaultConfig } = options;
  return {
    driverKind: flavor.driverKind,
    configSchema,
    defaultConfig,
    create: Effect.fn(`${flavor.displayName}AdapterV2Driver.create`)(
      function* (input: ProviderAdapterDriverCreateInput<PiSettings>) {
        const hostEnvironment = yield* HostProcess.Environment;
        const continuationRequests =
          yield* ProviderContinuationRequests.ProviderContinuationRequests;
        const host = yield* ProviderHost.ProviderHost;
        const adapterOptions = {
          instanceId: input.instanceId,
          gateway: yield* makePiGatewaySource(input.instanceId, host.paths.providerStatusCacheDir),
          settings: { ...input.config, enabled: input.enabled },
          environment: yield* mergeProviderInstanceEnvironment(input.environment, hostEnvironment),
          linkedToInferenceServer: input.inferenceServerId !== undefined,
          driverKind: flavor.driverKind,
          defaultBinary: flavor.binaryName,
          continuationRequests,
        };
        return yield* makeLazySessionAdapter({
          instanceId: input.instanceId,
          driver: flavor.driverKind,
          capabilities: PiProviderCapabilitiesV2,
          load: () => import("./adapter.ts"),
          make: ({ makePiAdapterV2 }) => makePiAdapterV2(adapterOptions),
        });
      },
      (effect, input) =>
        effect.pipe(
          Effect.mapError(
            (cause) =>
              new ProviderAdapterDriverCreateError({
                driver: flavor.driverKind,
                instanceId: input.instanceId,
                detail: `Failed to create ${flavor.displayName} adapter.`,
                cause,
              }),
          ),
        ),
    ),
  };
}

export const PiAdapterV2Driver: ProviderAdapterDriver<PiSettings, PiAdapterV2DriverEnv> =
  createPiAdapterV2Driver({
    flavor: PI_FLAVOR,
    configSchema: PiSettings,
    defaultConfig: () => DEFAULT_PI_SETTINGS,
  });
