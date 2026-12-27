import {
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  McpServerName,
  ProjectId,
  type ServerConfig,
  type ServerSettings,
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

import { AVAILABLE_CONNECTION_STATE } from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { EnvironmentCacheStore } from "../platform/persistence.ts";
import type { RpcSession } from "../rpc/session.ts";
import { bumpMcpGatewayRevision } from "./mcpGatewayRevision.ts";
import { createServerEnvironmentAtoms } from "./server.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({
    sessionStateAtom: () =>
      Atom.make(
        AsyncResult.success({
          authenticated: true,
          scopes: [AuthOrchestrationReadScope, AuthProvidersManageScope],
          permissions: [AuthOrchestrationReadScope, AuthProvidersManageScope],
        } as unknown as AuthSessionState),
      ),
  }),
}));

const environmentId = EnvironmentId.make("target");
const projectId = ProjectId.make("project");

const setup = Effect.gen(function* () {
  const listed: Array<string> = [];
  const session = {
    client: {
      [WS_METHODS.subscribeServerConfig]: () => Stream.never,
      [WS_METHODS.mcpGatewayServers]: (input: { readonly projectId?: string }) =>
        Effect.sync(() => {
          listed.push(input.projectId ?? "environment");
          return { servers: [] };
        }),
      [WS_METHODS.mcpGatewaySignInStart]: () =>
        Effect.succeed({ authorizationUrl: "https://sign-in.example/authorize" }),
      [WS_METHODS.mcpGatewaySignInComplete]: () => Effect.succeed({}),
      [WS_METHODS.mcpGatewaySignOut]: () => Effect.succeed({}),
    },
  } as unknown as RpcSession;
  const supervisor = {
    target: { environmentId, label: "Target" },
    state: yield* SubscriptionRef.make({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected" as const,
      stage: "synchronizing" as const,
      generation: 1,
    }),
    session: yield* SubscriptionRef.make(Option.some(session)),
  } as unknown as EnvironmentSupervisor["Service"];
  const runtime = Atom.runtime(
    Layer.merge(
      Layer.succeed(EnvironmentRegistry, {
        run: (_id: EnvironmentId, effect: Effect.Effect<unknown>) =>
          Effect.provideService(effect, EnvironmentSupervisor, supervisor),
        followStream: (_id: EnvironmentId, stream: Stream.Stream<unknown>) =>
          Stream.provideService(stream, EnvironmentSupervisor, supervisor),
      } as unknown as EnvironmentRegistry["Service"]),
      Layer.succeed(EnvironmentCacheStore, {} as EnvironmentCacheStore["Service"]),
    ),
  );
  const settings = Atom.make<ServerSettings>(DEFAULT_SERVER_SETTINGS);
  const atoms = createServerEnvironmentAtoms(runtime, {
    initialConfigValueAtom: () =>
      Atom.make((get) => ({ settings: get(settings) }) as unknown as ServerConfig),
  });
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
    Effect.sync(() => value.dispose()),
  );
  const show = Effect.fn(function* (input: { readonly projectId?: ProjectId }) {
    const servers = atoms.mcpGatewayServers({ environmentId, input });
    yield* Effect.acquireRelease(
      Effect.sync(() => registry.mount(servers)),
      (unmount) => Effect.sync(unmount),
    );
    yield* AtomRegistry.getResult(registry, servers);
  });
  yield* show({});
  yield* show({ projectId });
  /** What was listed again since the last call. */
  const relisted = Effect.gen(function* () {
    for (const input of [{}, { projectId }]) {
      yield* AtomRegistry.getResult(registry, atoms.mcpGatewayServers({ environmentId, input }), {
        suspendOnWaiting: true,
      });
    }
    return listed.splice(0).sort();
  });
  expect(yield* relisted).toEqual(["environment", "project"]);
  return { atoms, registry, settings, relisted };
});

const docs = {
  docs: {
    enabled: true,
    transport: { type: "http", url: "https://docs.example/mcp", headers: [] },
  },
} as const;

it.effect("lists servers again after a sign-in finishes or is signed out, not when it starts", () =>
  Effect.gen(function* () {
    const { atoms, registry, relisted } = yield* setup;
    const target = { server: McpServerName.make("docs") };

    yield* atoms.mcpGatewaySignInStart.run(registry, {
      environmentId,
      input: target,
    });
    expect(yield* relisted).toEqual([]);

    yield* atoms.mcpGatewaySignInComplete.run(registry, {
      environmentId,
      input: { ...target, callbackUrl: "https://app.example/callback?code=c&state=s" },
    });
    expect(yield* relisted).toEqual(["environment", "project"]);

    yield* atoms.mcpGatewaySignOut.run(registry, { environmentId, input: target });
    expect(yield* relisted).toEqual(["environment", "project"]);

    bumpMcpGatewayRevision(registry, EnvironmentId.make("other"));
    expect(yield* relisted).toEqual([]);
  }),
);

it.effect("lists servers again only when their own settings change", () =>
  Effect.gen(function* () {
    const { registry, settings, relisted } = yield* setup;
    const save = (change: Partial<ServerSettings>) =>
      registry.set(settings, { ...registry.get(settings), ...change });

    save({ threadGroupsEnabled: true });
    expect(yield* relisted).toEqual([]);

    save({ projectSettingsOverrides: { [projectId]: { mcpServers: docs } } });
    expect(yield* relisted).toEqual(["project"]);

    save({ mcpServers: docs });
    expect(yield* relisted).toEqual(["environment", "project"]);

    // The same servers in a new object, as every settings event brings.
    save({ mcpServers: structuredClone(docs) });
    expect(yield* relisted).toEqual([]);
  }),
);
