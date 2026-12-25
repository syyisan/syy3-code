import {
  AuthOrchestrationReadScope,
  EnvironmentId,
  ProviderInstanceId,
  WS_METHODS,
  type AuthSessionState,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { EnvironmentCacheStore } from "../platform/persistence.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createServerEnvironmentAtoms } from "./server.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({
    sessionStateAtom: () =>
      Atom.make(
        AsyncResult.success({
          authenticated: true,
          scopes: [AuthOrchestrationReadScope],
          permissions: [AuthOrchestrationReadScope],
        } as unknown as AuthSessionState),
      ),
  }),
}));

it.effect("leaves providers out of a machine refresh unless its caller reads the reply", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("target");
    const requests: Array<unknown> = [];
    const session = {
      client: {
        [WS_METHODS.serverRefreshProviders]: (input: unknown) =>
          Effect.sync(() => {
            requests.push(input);
            return { providers: [] };
          }),
      },
    } as unknown as RpcSession;
    const supervisor = {
      target: { environmentId, label: "Target" },
      session: yield* SubscriptionRef.make(Option.some(session)),
    } as unknown as EnvironmentSupervisor["Service"];
    const runtime = Atom.runtime(
      Layer.merge(
        Layer.succeed(EnvironmentRegistry, {
          run: (_id: EnvironmentId, effect: Effect.Effect<unknown>) =>
            Effect.provideService(effect, EnvironmentSupervisor, supervisor),
          followStream: () => Stream.never,
        } as unknown as EnvironmentRegistry["Service"]),
        Layer.succeed(EnvironmentCacheStore, {} as EnvironmentCacheStore["Service"]),
      ),
    );
    const atoms = createServerEnvironmentAtoms(runtime, {
      initialConfigValueAtom: () => Atom.make(null),
      omitRefreshedProviders: true,
    });
    const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
      Effect.sync(() => value.dispose()),
    );
    const input = { instanceId: ProviderInstanceId.make("codex"), refreshModels: true };
    yield* atoms.refreshProviders.run(registry, { environmentId, input });
    yield* atoms.refreshProviders.run(registry, {
      environmentId,
      input: { ...input, omitProviders: false },
    });
    expect(requests).toEqual([
      { ...input, workspaceSnapshotsOnDemand: true, omitProviders: true },
      { ...input, workspaceSnapshotsOnDemand: true, omitProviders: false },
    ]);
  }),
);
