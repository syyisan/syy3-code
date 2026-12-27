import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderInstanceId,
  type ServerSettingsPatch,
  ThreadId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpStartupFailureCleanup from "./McpStartupFailureCleanup.ts";

const nodeLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
const instance = ProviderInstanceId.make("codex");
const projectId = ProjectId.make("project");
const threadId = ThreadId.make("thread");
const server = (command: string, enabled = true) => ({
  enabled,
  transport: { type: "stdio" as const, command, args: [], env: [] },
});
const settingsBefore = {
  mcpServers: { docs: server("docs"), notes: server("notes") },
  projectSettingsOverrides: { [projectId]: { mcpServers: { tracker: server("tracker") } } },
};

/** A thread whose agent has `figma` of its own, with all four servers failed. */
const failing = Effect.gen(function* () {
  const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const services = yield* Layer.build(
    McpStartupFailureCleanup.layer.pipe(
      Layer.provideMerge(McpProviderSessions.layer),
      // Saved before the watch starts, as on a server that has run before.
      Layer.provideMerge(
        Layer.effectDiscard(
          Effect.flatMap(ServerSettings.ServerSettingsService, (settings) =>
            settings.updateSettings(settingsBefore),
          ),
        ).pipe(Layer.provideMerge(ServerSettings.layer)),
      ),
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ManagedPolicy.layerTest()),
      Layer.provide(Layer.fresh(SqlitePersistence.layerMemory)),
      Layer.provide(
        Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-failures-test-" })),
      ),
      Layer.provide(
        Layer.mock(ThreadManagementService.ThreadManagementService)({
          streamReactorEvents: () => Stream.fromQueue(events) as never,
        }),
      ),
    ),
  );
  const sessions = yield* McpProviderSessions.McpProviderSessions.pipe(Effect.provide(services));
  const settings = yield* ServerSettings.ServerSettingsService.pipe(Effect.provide(services));
  yield* sessions.set({
    environmentId: EnvironmentId.make("environment"),
    threadId,
    providerSessionId: "session",
    providerInstanceId: instance,
    endpoint: "http://127.0.0.1/mcp",
    authorizationHeader: "Bearer token",
    browserToolsAvailable: false,
    mcpProject: { id: projectId, servers: new Set(["tracker"]) },
    tools: {
      servers: ["docs", "notes", "tracker"].map((name) => ({ name, ...server(name) })),
      disabledSkills: [],
    },
  });
  for (const name of ["docs", "notes", "tracker", "figma"]) {
    yield* sessions.reportStartup(threadId, instance, name, { canDisable: true });
  }
  /** What is still listed once `count` failures have gone. */
  const listedWith = (count: number) =>
    sessions.startupFailureChanges.pipe(
      Stream.map((failures) => failures.map(({ name }) => name)),
      Stream.filter((names) => names.length === count),
      Stream.runHead,
      Effect.map((names) => (names._tag === "Some" ? names.value : [])),
    );
  return { events, listedWith, settings };
});

it.live.each<{
  readonly change: string;
  readonly patch: ServerSettingsPatch;
  readonly left: ReadonlyArray<string>;
}>([
  {
    change: "an agent's own server is turned off",
    patch: { setAgentMcpServerOff: { name: "figma", off: true } },
    left: ["docs", "notes", "tracker"],
  },
  {
    change: "a server is turned off",
    patch: { mcpServers: { docs: server("docs", false) } },
    left: ["notes", "tracker", "figma"],
  },
  {
    change: "a server is removed",
    patch: { mcpServers: { docs: null } },
    left: ["notes", "tracker", "figma"],
  },
  {
    change: "a server is changed",
    patch: { mcpServers: { docs: server("docs-2") } },
    left: ["notes", "tracker", "figma"],
  },
  {
    change: "a project's server is removed",
    patch: { removeProjectMcpServer: { projectId, name: "tracker" } },
    left: ["docs", "notes", "figma"],
  },
])("lists $left once $change", ({ patch, left }) =>
  Effect.gen(function* () {
    const { listedWith, settings } = yield* failing;
    yield* settings.updateSettings({ threadTitleInstructions: "Short." });
    yield* settings.updateSettings(patch);
    assert.deepEqual(yield* listedWith(3), left);
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);

it.live.each([
  { type: "thread.deleted", payload: {} },
  { type: "thread.archived", payload: {} },
  { type: "thread.metadata-updated", payload: { handoff: { state: "departed" } } },
])("forgets what a thread reported on $type", (event) =>
  Effect.gen(function* () {
    const { events, listedWith } = yield* failing;
    yield* Queue.offer(events, { ...event, threadId } as never);
    assert.deepEqual(yield* listedWith(0), []);
  }).pipe(Effect.scoped, Effect.provide(nodeLayer)),
);
