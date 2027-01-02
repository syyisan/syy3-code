// @effect-diagnostics nodeBuiltinImport:off - Tests run the native status fixture on a loopback HTTP server.
import * as NodeHttp from "node:http";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ChatFileAttachment,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  NodeId,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import {
  compactDynamicToolOutput,
  htmlRenderFromToolItem,
  previewRecordingIdFromToolItem,
  sentMessageFromToolItem,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { type AcpAdapterV2Flavor, makeAcpAdapterV2 } from "@t3tools/provider-acp/server/adapter";
import { makeAntigravityAcpRuntime } from "../../provider/acp/AntigravityAcpSupport.ts";
import { normalizeAntigravitySessionUpdate } from "../../provider/acp/AntigravityProtocol.ts";
import { ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE } from "../../provider/antigravityAuthSupport.ts";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ServerConfig from "../../config.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as EventSink from "../EventSink.ts";
import * as EventStore from "../EventStore.ts";
import * as ProjectionStore from "../ProjectionStore.ts";
import * as ProviderEventIngestor from "../ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "../ThreadCommandExecutor.ts";
import { makeTurnInput } from "./AcpAdapterV2.testkit.ts";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  type AntigravityAdapterV2Options,
  type AntigravityAdapterV2RuntimeInput,
  makeAntigravityAcpAdapterFlavor,
  makeAntigravityAdapterV2,
} from "./AntigravityAdapterV2.ts";

const flavorOptions: Parameters<typeof makeAntigravityAcpAdapterFlavor>[0] = {
  instanceId: ProviderInstanceId.make("antigravity-test"),
  random: undefined as never,
  fileSystem: undefined as never,
  path: undefined as never,
  host: undefined as never,
  selfInvocation: undefined as never,
  makeRuntime: () => Effect.die("not spawned in this test"),
  withProcess: (_stop, task) => task,
  defaultModel: Effect.undefined,
};
const flavor = makeAntigravityAcpAdapterFlavor(flavorOptions);

function permissionRequest(
  toolCallId: string,
  options: ReadonlyArray<EffectAcpSchema.PermissionOption>,
): EffectAcpSchema.RequestPermissionRequest {
  return {
    sessionId: "session-1",
    options,
    toolCall: { toolCallId, title: "Which branch?" },
  };
}

describe("AntigravityAdapterV2 flavor", () => {
  // regression: agy keeps the session's level when only the model is set
  it.effect("runs at the catalog's default thinking level when the thread picked none", () =>
    Effect.gen(function* () {
      const levels = ["medium", "high"];
      let level = "high";
      const writes: Array<unknown> = [];
      const runtime = {
        getConfigOptions: Effect.sync(() => [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select" as const,
            currentValue: "gemini-test-low",
            options: [{ value: "gemini-test-low", name: "Gemini Test Low" }],
          },
          {
            id: "thought_level",
            name: "Thinking",
            category: "thought_level",
            type: "select" as const,
            currentValue: level,
            options: levels.map((value) => ({ value, name: value })),
          },
        ]),
        setConfigOption: (id: string, value: string) =>
          Effect.sync(() => {
            if (id !== "thought_level") return;
            writes.push(value);
            level = value;
          }),
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
      const { applyModelSelection } = makeAntigravityAcpAdapterFlavor({
        ...flavorOptions,
        models: Effect.succeed([
          {
            slug: "gemini-test-low",
            name: "Gemini Test Low",
            isCustom: false,
            capabilities: {
              optionDescriptors: [
                {
                  id: "thought_level",
                  label: "Thinking",
                  type: "select",
                  role: "reasoning",
                  currentValue: "medium",
                  options: levels.map((id) => ({ id, label: id })),
                },
              ],
            },
          },
        ]),
      });
      const apply = (options?: ModelSelection["options"]) =>
        applyModelSelection!({
          runtime,
          startResult: undefined as never,
          modelSelection: {
            instanceId: flavorOptions.instanceId,
            model: "gemini-test-low",
            ...(options === undefined ? {} : { options }),
          },
        });
      yield* apply();
      yield* apply([{ id: "thought_level", value: "high" }]);
      yield* apply();
      assert.deepEqual(writes, ["medium", "high", "medium"]);
    }),
  );

  it("keeps an idle session open for 30 minutes so agy is not reopened", () => {
    assert.equal(flavor.idleTimeoutMs, 30 * 60_000);
  });

  it("keeps a successful subagent launch running until the parent turn becomes idle", () => {
    const batch = flavor.extractSubagentUpdate?.({
      toolCallId: "trajectory:4",
      title: "Running start_subagent",
      kind: "other",
      status: "completed",
      data: { rawOutput: "Started two agents." },
    });
    assert.equal(batch?.status, "running");
    assert.equal(batch?.prompt, "Started two agents.");
    assert.isNull(batch?.result);
    assert.isTrue(flavor.subagentsIdleOnTurnCompletion);

    // Permission prompts carry the launch; later updates for the same call do not.
    const launch = flavor.extractSubagentUpdate?.({
      toolCallId: "35bea692fa95447fbdae6333fec5515f",
      title: "Run invoke_subagent?",
      kind: "other",
      status: "pending",
      data: {
        rawInput: {
          Subagents: [{ TypeName: "research", Role: "Readme Reader", Prompt: "Read README.md" }],
        },
      },
    });
    assert.equal(launch?.title, "Readme Reader");
    assert.equal(launch?.prompt, "Read README.md");

    // agy 1.5.x auto-approves one subagent per call with a flat input.
    const single = flavor.extractSubagentUpdate?.({
      toolCallId: "call_16976942396429577770",
      title: "Run invoke_subagent",
      kind: "other",
      status: "completed",
      data: {
        rawInput: { TypeName: "research", Role: "Codebase Researcher", Prompt: "Read README.md" },
      },
    });
    assert.equal(single?.status, "running");
    assert.equal(single?.title, "Codebase Researcher");
    assert.equal(single?.prompt, "Read README.md");
  });

  it("routes interaction_* permission requests to the question card", () => {
    const question = flavor.extractPermissionQuestion?.(
      permissionRequest("interaction_1", [
        { optionId: "main", name: "main", kind: "allow_once" },
        { optionId: "dev", name: "dev", kind: "allow_once" },
      ]),
    );
    assert.isDefined(question);
    assert.deepEqual(
      question?.question.options.map((option) => option.label),
      ["main", "dev"],
    );
    assert.deepEqual(question?.respond({ interaction_1: "dev" }), {
      outcome: { outcome: "selected", optionId: "dev" },
    });
    assert.isUndefined(question?.respond({ interaction_1: "nope" }));
    assert.isUndefined(
      flavor.extractPermissionQuestion?.(
        permissionRequest("tool_1", [{ optionId: "allow", name: "Allow", kind: "allow_once" }]),
      ),
    );
  });

  it("keeps the question card to the agent's own options so a typed answer cannot be sent", () => {
    const question = flavor.extractPermissionQuestion?.(
      permissionRequest("interaction_2", [
        { optionId: "opt-main", name: "main", kind: "allow_once" },
        { optionId: "opt-dev", name: "dev", kind: "allow_once" },
      ]),
    );
    assert.strictEqual(question?.question.allowCustomAnswer, false);
    assert.deepEqual(
      question?.question.options.map((option) => option.value),
      ["opt-main", "opt-dev"],
    );
    assert.deepEqual(question?.respond({ interaction_2: "opt-dev" }), {
      outcome: { outcome: "selected", optionId: "opt-dev" },
    });
  });

  it("shows each ask_question question as the question body, not the generic form message", () => {
    // agy's ask_question puts each question in its field's title, with no description,
    // and a generic count in the form message.
    const choice = (title: string) => ({
      type: "string",
      title,
      oneOf: [
        { const: "npm", title: "npm" },
        { const: "pnpm", title: "pnpm" },
      ],
    });
    const form = flavor.extractElicitationForm?.({
      sessionId: "session-1",
      mode: "form",
      message: "The agent has 2 questions.",
      requestedSchema: {
        type: "object",
        properties: {
          q0: choice("Which package manager should this new TypeScript project use?"),
          q0_other: { type: "string", title: "Other" },
          q1: choice("Which package manager should the docs site use?"),
          q1_other: { type: "string", title: "Other" },
        },
      },
    } as EffectAcpSchema.CreateElicitationRequest);
    assert.deepEqual(
      form?.questions.map((question) => question.question),
      [
        "Which package manager should this new TypeScript project use?",
        "Which package manager should the docs site use?",
      ],
    );
    for (const question of form?.questions ?? []) {
      assert.notStrictEqual(question.header, question.question);
    }
  });
});

const layerSession = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  TestProviderHost.layer().pipe(
    Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  ),
);

describe("AntigravityAdapterV2 compaction", () => {
  it.live.each([
    { nativeGoals: false, compact: false },
    { nativeGoals: true, compact: false },
    { nativeGoals: false, compact: true },
  ])(
    "negotiates native goals ($nativeGoals) and advertised compaction ($compact)",
    ({ nativeGoals, compact }) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-compact-" });
        const requestLog = path.join(logs, "requests.ndjson");
        const instanceId = ProviderInstanceId.make("antigravity-compaction-test");
        const goalSupport = yield* Ref.make(false);
        const startupMilestone = yield* Deferred.make<void>();
        const consumeStartupCommands = yield* Deferred.make<void>();
        const workspaceCommands = yield* Ref.make<{
          readonly names: ReadonlyArray<string>;
          readonly cwd: string;
        } | null>(null);
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: {
                  T3_ACP_ANTIGRAVITY: "1",
                  T3_ACP_AVAILABLE_COMMANDS: compact ? "compact" : "",
                  T3_ACP_REQUEST_LOG_PATH: requestLog,
                },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime) => ({
                ...runtime,
                drainEvents: Deferred.succeed(startupMilestone, undefined).pipe(
                  Effect.andThen(runtime.drainEvents),
                ),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          supportsNativeGoals: Ref.get(goalSupport).pipe(
            Effect.tap(() => Deferred.succeed(startupMilestone, undefined)),
          ),
          onSessionEvent: (event, cwd) =>
            event._tag === "AvailableCommandsUpdated"
              ? Deferred.await(consumeStartupCommands).pipe(
                  Effect.andThen(Ref.set(goalSupport, nativeGoals)),
                  Effect.andThen(
                    Ref.set(workspaceCommands, {
                      names: event.availableCommands.map((command) => command.name),
                      cwd,
                    }),
                  ),
                )
              : Effect.void,
        });
        const threadId = ThreadId.make("thread-antigravity-compaction");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const opening = yield* adapter
          .openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("provider-session-antigravity-compaction"),
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(startupMilestone);
        yield* Deferred.succeed(consumeStartupCommands, undefined);
        const session = yield* Fiber.join(opening);
        assert.isTrue(session.runsQuotedSlashCommands);
        assert.deepEqual(yield* Ref.get(workspaceCommands), {
          names: compact ? ["compact"] : ["plan", "logout"],
          cwd: process.cwd(),
        });
        const compactThread = session.compactThread;
        assert.isDefined(compactThread);
        assert.equal(session.providerSession.capabilities.turns.supportsNativeGoals, nativeGoals);
        assert.equal((yield* adapter.getCapabilities()).turns.supportsNativeGoals, nativeGoals);
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const turnInput = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          modelSelection,
          runtimePolicy,
          now: yield* DateTime.now,
          messageText: "Compact the conversation.",
        });
        if (compact) {
          yield* compactThread!(turnInput);
          const events = yield* session.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          );
          assert.isTrue(
            events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "compaction" &&
                event.turnItem.status === "completed",
            ),
          );
        } else {
          const error = yield* compactThread!(turnInput).pipe(Effect.flip);
          assert.instanceOf(error, ProviderAdapter.ProviderAdapterTurnStartError);
          assert.instanceOf(error.cause, ProviderAdapter.ProviderCompactionUnsupportedError);
        }
        const prompts = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method?: string; params?: { prompt?: unknown } })
          .filter((request) => request.method === "session/prompt")
          .map((request) => request.params?.prompt);
        assert.deepEqual(prompts, compact ? [[{ type: "text", text: "/compact" }]] : []);

        const goalEvents = yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* session.startTurn({
          ...turnInput,
          message: { ...turnInput.message, text: "/goal Count to 3" },
        });
        const goals = Array.from(yield* Fiber.join(goalEvents)).flatMap((event) =>
          event.type === "provider_thread.updated" && event.providerThread.goal !== undefined
            ? [event.providerThread.goal]
            : [],
        );
        assert.deepEqual(
          goals,
          nativeGoals ? [{ objective: "Count to 3", status: "active" }, null] : [],
        );
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 profile MCP wait", () => {
  it.live.each(["ready", "stopped"] as const)(
    "keeps another process's cache from releasing a prompt that is $0",
    (outcome) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const random = yield* SecureRandom.SecureRandom;
        const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
        yield* fileSystem.makeDirectory(path.join(profileDirectory, "config"));
        yield* fileSystem.writeFileString(
          path.join(profileDirectory, "config", "mcp_config.json"),
          '{"mcpServers":{"slow":{"command":"x"},"disabled":{"disabled":true}}}',
        );
        yield* fileSystem.makeDirectory(
          path.join(profileDirectory, "antigravity-acp", "mcp", "slow"),
          { recursive: true },
        );
        const checked = Promise.withResolvers<void>();
        let serverReady = false;
        const requests: Array<string | undefined> = [];
        const server = yield* Effect.acquireRelease(
          Effect.promise(
            () =>
              new Promise<NodeHttp.Server>((resolve) => {
                const server = NodeHttp.createServer((request, response) => {
                  requests.push(request.url);
                  response.setHeader("Content-Type", "application/json");
                  response.end(
                    JSON.stringify({
                      states: [
                        {
                          spec: { serverName: "slow" },
                          status: serverReady
                            ? "MCP_SERVER_STATUS_READY"
                            : "MCP_SERVER_STATUS_PENDING",
                        },
                      ],
                    }),
                  );
                  checked.resolve();
                });
                server.listen(0, "127.0.0.1", () => resolve(server));
              }),
          ),
          (server) =>
            Effect.sync(() => {
              server.close();
              server.closeAllConnections();
            }),
        );
        const address = server.address();
        assert.isObject(address);
        if (!address || typeof address === "string") throw new Error("Expected an HTTP listener");

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        const calls: Array<string> = [];
        const inner = {
          prompt: () =>
            Effect.sync(() => calls.push("prompt")).pipe(Effect.as({ stopReason: "end_turn" })),
          cancel: Effect.sync(() => void calls.push("cancel")),
        } as unknown as RuntimeService;
        const flavor = makeAntigravityAcpAdapterFlavor({
          instanceId: ProviderInstanceId.make("antigravity-mcp-wait-test"),
          random,
          fileSystem,
          path,
          host: undefined as never,
          selfInvocation: undefined as never,
          makeRuntime: ({ profileMcpLogFile }) =>
            Effect.gen(function* () {
              assert.isDefined(profileMcpLogFile);
              yield* fileSystem.makeDirectory(path.dirname(profileMcpLogFile!), {
                recursive: true,
              });
              yield* fileSystem.writeFileString(
                profileMcpLogFile!,
                `I1207 12:00:00.000000      50 server.go:1427] Language server listening on random port at ${address.port} for HTTP\n`,
              );
              return inner;
            }).pipe(Effect.orDie),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          profileDirectory,
        });
        const runtime = yield* flavor.makeRuntime({
          cwd: profileDirectory,
          mcpServers: [],
        } as unknown as Parameters<typeof flavor.makeRuntime>[0]);
        const dispatched = yield* Deferred.make<void>();
        const prompt = yield* Effect.forkChild(runtime.prompt({ prompt: [] }, { dispatched }), {
          startImmediately: true,
        });

        yield* Effect.promise(() => checked.promise);
        assert.deepEqual(calls, []);
        assert.deepEqual(requests, [
          "/exa.language_server_pb.LanguageServerService/GetMcpServerStates",
        ]);

        if (outcome === "stopped") {
          yield* runtime.cancel;
          assert.deepEqual(yield* Fiber.join(prompt), { stopReason: "cancelled" });
          assert.isTrue(yield* Deferred.isDone(dispatched));
          assert.deepEqual(calls, ["cancel"]);
        } else {
          serverReady = true;
          assert.deepEqual(yield* Fiber.join(prompt), { stopReason: "end_turn" });
          assert.lengthOf(requests, 2);
          assert.deepEqual(calls, ["prompt"]);
        }
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // regression: upstream issue `57798` a steer sent while the first prompt waits on profile MCP overtook it
  it.live("sends a steer after the prompt that was already waiting on profile MCP", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
      yield* fileSystem.makeDirectory(path.join(profileDirectory, "config"));
      yield* fileSystem.writeFileString(
        path.join(profileDirectory, "config", "mcp_config.json"),
        '{"mcpServers":{"slow":{"command":"x"}}}',
      );
      const checked = Promise.withResolvers<void>();
      let serverReady = false;
      const server = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeHttp.Server>((resolve) => {
              const srv = NodeHttp.createServer((_request, response) => {
                response.setHeader("Content-Type", "application/json");
                response.end(
                  JSON.stringify({
                    states: [
                      {
                        spec: { serverName: "slow" },
                        status: serverReady
                          ? "MCP_SERVER_STATUS_READY"
                          : "MCP_SERVER_STATUS_PENDING",
                      },
                    ],
                  }),
                );
                checked.resolve();
              });
              srv.listen(0, "127.0.0.1", () => resolve(srv));
            }),
        ),
        (srv) =>
          Effect.sync(() => {
            srv.close();
            srv.closeAllConnections();
          }),
      );
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected an HTTP listener");

      const sent: Array<string> = [];
      const inner = {
        prompt: (payload: { prompt: ReadonlyArray<{ text?: string }> }) =>
          Effect.sync(() => sent.push(payload.prompt[0]?.text ?? "")).pipe(
            Effect.as({ stopReason: "end_turn" as const }),
          ),
        cancel: Effect.void,
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
      const flavor = makeAntigravityAcpAdapterFlavor({
        instanceId: ProviderInstanceId.make("antigravity-mcp-order-test"),
        random,
        fileSystem,
        path,
        host: undefined as never,
        selfInvocation: undefined as never,
        makeRuntime: ({ profileMcpLogFile }) =>
          Effect.gen(function* () {
            yield* fileSystem.makeDirectory(path.dirname(profileMcpLogFile!), {
              recursive: true,
            });
            yield* fileSystem.writeFileString(
              profileMcpLogFile!,
              `I1207 12:00:00.000000      50 server.go:1427] Language server listening on random port at ${address.port} for HTTP\n`,
            );
            return inner;
          }).pipe(Effect.orDie),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        profileDirectory,
      });
      const runtime = yield* flavor.makeRuntime({
        cwd: profileDirectory,
        mcpServers: [],
      } as unknown as Parameters<typeof flavor.makeRuntime>[0]);

      const first = yield* Effect.forkChild(
        runtime.prompt({ prompt: [{ type: "text", text: "A: the original prompt" }] }),
        { startImmediately: true },
      );
      yield* Effect.promise(() => checked.promise);
      // The profile MCP server settles between the first prompt's polls, as the steer arrives.
      serverReady = true;
      const steer = yield* Effect.forkChild(
        runtime.prompt({ prompt: [{ type: "text", text: "B: a steer about A" }] }),
        { startImmediately: true },
      );
      yield* Fiber.join(first);
      yield* Fiber.join(steer);

      assert.deepEqual(sent, ["A: the original prompt", "B: a steer about A"]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  // regression: upstream issue `57798` agy takes concurrent prompts in any order, so dispatch alone was too early
  it.effect("holds a steer until agy works on the prompt before it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
      const log: Array<string> = [];
      const firstArrived = yield* Deferred.make<void>();
      const finishFirst = yield* Deferred.make<void>();
      let emit: Parameters<
        AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]
      >[0] = () => Effect.void;
      const inner = {
        prompt: (
          payload: { prompt: ReadonlyArray<{ text?: string }> },
          options?: { dispatched?: Deferred.Deferred<void> },
        ) =>
          Effect.gen(function* () {
            const text = payload.prompt[0]?.text ?? "";
            if (text === "A") {
              yield* Deferred.succeed(firstArrived, undefined);
              // TestClock.adjust waits for everything this wake sets off, B included.
              yield* Effect.sleep("1 second");
            }
            log.push(text);
            if (options?.dispatched) yield* Deferred.succeed(options.dispatched, undefined);
            if (text === "A") yield* Deferred.await(finishFirst);
            return { stopReason: "end_turn" as const };
          }),
        cancel: Effect.void,
        handleSessionUpdate: (handler: typeof emit) => Effect.sync(() => void (emit = handler)),
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
      const flavor = makeAntigravityAcpAdapterFlavor({
        instanceId: ProviderInstanceId.make("antigravity-steer-order-test"),
        random,
        fileSystem,
        path,
        host: undefined as never,
        selfInvocation: undefined as never,
        makeRuntime: () => Effect.succeed(inner),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        profileDirectory,
      });
      const runtime = yield* flavor.makeRuntime({
        cwd: profileDirectory,
        mcpServers: [],
      } as unknown as Parameters<typeof flavor.makeRuntime>[0]);
      yield* runtime.handleSessionUpdate(() => Effect.void);

      const first = yield* Effect.forkChild(
        runtime.prompt({ prompt: [{ type: "text", text: "A" }] }),
        { startImmediately: true },
      );
      yield* Deferred.await(firstArrived);
      const steer = yield* Effect.forkChild(
        runtime.prompt({ prompt: [{ type: "text", text: "B" }] }),
        { startImmediately: true },
      );
      yield* TestClock.adjust("1 second");
      log.push("agy works on A");
      yield* emit({
        sessionId: "antigravity-steer-order",
        update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "..." } },
      });
      yield* Fiber.join(steer);
      yield* Deferred.succeed(finishFirst, undefined);
      yield* Fiber.join(first);

      assert.deepEqual(log, ["A", "agy works on A", "B"]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
  it.effect("drops a steer still waiting for its turn when Stop comes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
      const sent: Array<string> = [];
      const firstSent = yield* Deferred.make<void>();
      const stopFirst = yield* Deferred.make<void>();
      const inner = {
        prompt: (
          payload: { prompt: ReadonlyArray<{ text?: string }> },
          options?: { dispatched?: Deferred.Deferred<void> },
        ) =>
          Effect.gen(function* () {
            const text = payload.prompt[0]?.text ?? "";
            sent.push(text);
            if (options?.dispatched) yield* Deferred.succeed(options.dispatched, undefined);
            if (text !== "A") return { stopReason: "end_turn" as const };
            yield* Deferred.succeed(firstSent, undefined);
            yield* Deferred.await(stopFirst);
            return { stopReason: "cancelled" as const };
          }),
        cancel: Deferred.succeed(stopFirst, undefined),
        handleSessionUpdate: () => Effect.void,
      } as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
      const flavor = makeAntigravityAcpAdapterFlavor({
        instanceId: ProviderInstanceId.make("antigravity-steer-stop-test"),
        random,
        fileSystem,
        path,
        host: undefined as never,
        selfInvocation: undefined as never,
        makeRuntime: () => Effect.succeed(inner),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        profileDirectory,
      });
      const runtime = yield* flavor.makeRuntime({
        cwd: profileDirectory,
        mcpServers: [],
      } as unknown as Parameters<typeof flavor.makeRuntime>[0]);

      const first = yield* Effect.forkChild(
        runtime.prompt({ prompt: [{ type: "text", text: "A" }] }),
        { startImmediately: true },
      );
      yield* Deferred.await(firstSent);
      const steerDispatched = yield* Deferred.make<void>();
      const steer = yield* Effect.forkChild(
        runtime.prompt({ prompt: [{ type: "text", text: "B" }] }, { dispatched: steerDispatched }),
        { startImmediately: true },
      );
      yield* runtime.cancel;

      assert.deepEqual(yield* Fiber.join(steer), { stopReason: "cancelled" });
      assert.isTrue(yield* Deferred.isDone(steerDispatched));
      assert.deepEqual(yield* Fiber.join(first), { stopReason: "cancelled" });
      assert.deepEqual(sent, ["A"]);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("AntigravityAdapterV2 profile MCP log cleanup", () => {
  it.live("removes its own log when the session closes and sweeps only old leftovers", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
      const logDirectory = path.join(profileDirectory, "antigravity-acp", "log");
      yield* fileSystem.makeDirectory(logDirectory, { recursive: true });
      const oldLog = path.join(logDirectory, "acp-server-t3-old.log");
      const freshLog = path.join(logDirectory, "acp-server-t3-fresh.log");
      const unrelated = path.join(logDirectory, "other.log");
      for (const file of [oldLog, freshLog, unrelated]) {
        yield* fileSystem.writeFileString(file, "x");
      }
      const longAgo = DateTime.toDate(DateTime.makeUnsafe(0));
      yield* fileSystem.utimes(oldLog, longAgo, longAgo);
      yield* fileSystem.utimes(unrelated, longAgo, longAgo);

      let ownLog: string | undefined;
      const flavor = makeAntigravityAcpAdapterFlavor({
        instanceId: ProviderInstanceId.make("antigravity-log-cleanup-test"),
        random,
        fileSystem,
        path,
        host: undefined as never,
        selfInvocation: undefined as never,
        makeRuntime: ({ profileMcpLogFile }) =>
          Effect.gen(function* () {
            ownLog = profileMcpLogFile;
            yield* fileSystem.writeFileString(profileMcpLogFile!, "log");
            return {} as unknown as AcpSessionRuntime.AcpSessionRuntime["Service"];
          }).pipe(Effect.orDie),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        profileDirectory,
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* flavor.makeRuntime({
            cwd: profileDirectory,
            mcpServers: [],
          } as unknown as Parameters<typeof flavor.makeRuntime>[0]);
          assert.isTrue(yield* fileSystem.exists(ownLog!));
          assert.isFalse(yield* fileSystem.exists(oldLog));
          assert.isTrue(yield* fileSystem.exists(freshLog));
          assert.isTrue(yield* fileSystem.exists(unrelated));
        }),
      );
      assert.isFalse(yield* fileSystem.exists(ownLog!));
      assert.isTrue(yield* fileSystem.exists(freshLog));
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("AntigravityAdapterV2 profile MCP servers", () => {
  it.effect(
    "leaves out of every session a server the profile's mcp_config.json already loads",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-profile-mcp-" });
        const requestLog = path.join(logs, "requests.ndjson");
        const t3 = { name: "t3-code", command: "t3", args: [], env: [] };
        const echoes = { name: "echoes", command: "node", args: ["echoes.mjs"], env: [] };
        const other = { name: "other", command: "node", args: ["other.mjs"], env: [] };
        const runtime = yield* makeAntigravityAcpRuntime({
          cwd: logs,
          childProcessSpawner,
          spawn: {
            command: process.execPath,
            args: [mockAgentPath],
            cwd: logs,
            env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_REQUEST_LOG_PATH: requestLog },
          },
          mcpServers: [t3, echoes, other],
          profileMcpNames: ["echoes"],
        });
        yield* runtime.start();
        yield* runtime.resumeSession("mock-session-1", { mcpServers: [t3, echoes, other] });
        yield* runtime.newSession({ mcpServers: [t3, echoes, other] });
        const sessionNews = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map(
            (line) =>
              JSON.parse(line) as {
                method?: string;
                params?: { mcpServers?: ReadonlyArray<{ name: string }> };
              },
          )
          .filter(
            (request) => request.method === "session/new" || request.method === "session/resume",
          )
          .map((request) => request.params?.mcpServers?.map((server) => server.name));
        // agy keeps both copies of a same-named server and renames the second `echoes_<hash>`.
        assert.deepEqual(sessionNews, [
          ["t3-code", "other"],
          ["t3-code", "other"],
          ["t3-code", "other"],
        ]);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("AntigravityAdapterV2 plugin MCP wait", () => {
  it.live("holds the first prompt until a profile plugin's MCP server is ready", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const random = yield* SecureRandom.SecureRandom;
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped();
      const pluginDirectory = path.join(profileDirectory, "config", "plugins", "slowprobe");
      yield* fileSystem.makeDirectory(pluginDirectory, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(pluginDirectory, "plugin.json"),
        '{"name":"slowprobe"}',
      );
      yield* fileSystem.writeFileString(
        path.join(pluginDirectory, "mcp_config.json"),
        '{"mcpServers":{"srv":{"command":"x"}}}',
      );
      const checked = Promise.withResolvers<void>();
      const server = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeHttp.Server>((resolve) => {
              const server = NodeHttp.createServer((_request, response) => {
                response.setHeader("Content-Type", "application/json");
                // agy names a plugin's server `<plugin>_<server>` in its MCP states.
                response.end(
                  JSON.stringify({
                    states: [
                      {
                        spec: { serverName: "slowprobe_srv" },
                        status: "MCP_SERVER_STATUS_PENDING",
                      },
                    ],
                  }),
                );
                checked.resolve();
              });
              server.listen(0, "127.0.0.1", () => resolve(server));
            }),
        ),
        (server) =>
          Effect.sync(() => {
            server.close();
            server.closeAllConnections();
          }),
      );
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Expected an HTTP listener");

      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const calls: Array<string> = [];
      const inner = {
        prompt: () =>
          Effect.sync(() => calls.push("prompt")).pipe(Effect.as({ stopReason: "end_turn" })),
        cancel: Effect.sync(() => void calls.push("cancel")),
      } as unknown as RuntimeService;
      const flavor = makeAntigravityAcpAdapterFlavor({
        instanceId: ProviderInstanceId.make("antigravity-plugin-mcp-wait-test"),
        random,
        fileSystem,
        path,
        host: undefined as never,
        selfInvocation: undefined as never,
        makeRuntime: ({ profileMcpLogFile }) =>
          Effect.gen(function* () {
            assert.isDefined(profileMcpLogFile);
            yield* fileSystem.makeDirectory(path.dirname(profileMcpLogFile!), {
              recursive: true,
            });
            yield* fileSystem.writeFileString(
              profileMcpLogFile!,
              `I1207 12:00:00.000000      50 server.go:1427] Language server listening on random port at ${address.port} for HTTP\n`,
            );
            return inner;
          }).pipe(Effect.orDie),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        profileDirectory,
      });
      const runtime = yield* flavor.makeRuntime({
        cwd: profileDirectory,
        mcpServers: [],
      } as unknown as Parameters<typeof flavor.makeRuntime>[0]);
      const prompt = yield* Effect.forkChild(runtime.prompt({ prompt: [] }), {
        startImmediately: true,
      });

      yield* Effect.raceFirst(
        Effect.promise(() => checked.promise),
        Fiber.await(prompt),
      );
      assert.deepEqual(calls, []);
      yield* runtime.cancel;
      yield* Fiber.join(prompt);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );
});

describe("AntigravityAdapterV2 session open", () => {
  it.effect.each([
    {
      name: "browser sign-in",
      cause: new EffectAcpErrors.AcpTransportError({
        detail: ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE,
        cause: undefined,
      }),
      requiresSignIn: true,
    },
    {
      name: "ACP authentication required",
      cause: EffectAcpErrors.AcpRequestError.authRequired(),
      requiresSignIn: true,
    },
    {
      name: "transport failure",
      cause: new EffectAcpErrors.AcpTransportError({
        detail: "Connection closed",
        cause: undefined,
      }),
      requiresSignIn: undefined,
    },
  ] as const)("classifies $name during session open", ({ cause, requiresSignIn }) =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("antigravity-sign-in-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: () => Effect.fail(cause),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const threadId = ThreadId.make("thread-antigravity-sign-in");
      const error = yield* adapter
        .openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-sign-in"),
          modelSelection: { instanceId, model: "gemini-test-low" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          }),
        })
        .pipe(Effect.flip);

      assert.equal(error._tag, "ProviderAdapterOpenSessionError");
      assert.equal(
        error._tag === "ProviderAdapterOpenSessionError" && error.requiresSignIn,
        requiresSignIn,
      );
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 client file system", () => {
  it.effect("serves confined reads and leaves edits to the agent's diff tools", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const host = yield* ProviderHost.ProviderHost;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      // effect-acp keeps the last handler registered per method; so does this.
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      let writeTextFile: Parameters<RuntimeService["handleWriteTextFile"]>[0] | undefined;
      const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-log-" });
      const requestLog = path.join(logs, "requests.ndjson");
      const crypto = yield* SecureRandom.SecureRandom;
      const instanceId = ProviderInstanceId.make("antigravity-containment-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_REQUEST_LOG_PATH: requestLog },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
              handleWriteTextFile: (handler) =>
                Effect.sync(() => {
                  writeTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleWriteTextFile(handler))),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-workspace-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-outside-",
      });
      const outsideFile = path.join(outside, "secret.txt");
      yield* fileSystem.writeFileString(outsideFile, "secret");
      const attachment = path.join(host.paths.attachmentsDir, "pasted.txt");
      yield* fileSystem.writeFileString(attachment, "pasted");

      const threadId = ThreadId.make("thread-antigravity-containment");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-containment"),
        modelSelection,
        runtimePolicy,
      });
      yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
      const requests = (yield* fileSystem.readFileString(requestLog))
        .trim()
        .split("\n")
        .map(
          (line) =>
            JSON.parse(line) as {
              method?: string;
              params?: {
                clientCapabilities?: { fs?: unknown };
                clientInfo?: { name?: string };
                additionalDirectories?: unknown;
              };
            },
        );
      const initialize = requests.find((request) => request.method === "initialize");
      // agy runs shell commands from its lexicographically first root, so attachments
      // must reach it through client reads, never as an extra workspace root.
      assert.isUndefined(
        requests.find((request) => request.method === "session/new")?.params?.additionalDirectories,
      );
      assert.deepEqual(initialize?.params?.clientCapabilities?.fs, {
        readTextFile: true,
        writeTextFile: false,
      });
      assert.equal(initialize?.params?.clientInfo?.name, "t3-code");
      assert.isUndefined(writeTextFile);
      if (readTextFile === undefined) {
        return yield* Effect.die("Antigravity sessions must serve client file reads");
      }
      const context = (method: string) => ({ requestId: `test-${method}`, method });

      const insidePath = path.join(workspace, "src", "inside.ts");
      yield* fileSystem.makeDirectory(path.dirname(insidePath), { recursive: true });
      yield* fileSystem.writeFileString(insidePath, "inside");
      const pasted = yield* readTextFile(
        { sessionId: "mock-session-1", path: attachment },
        context("fs/read_text_file"),
      );
      assert.equal(pasted.content, "pasted");
      yield* fileSystem.writeFileString(insidePath, "\uFEFFfirst\né中🙂\nlast");
      const sliced = yield* readTextFile(
        { sessionId: "mock-session-1", path: insidePath, line: 2, limit: 1 },
        context("fs/read_text_file"),
      );
      assert.equal(sliced.content, "é中🙂");
      yield* fileSystem.writeFileString(insidePath, "inside");
      for (const [name, bytes] of [
        ["image.png", new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
        ["data.bin", new Uint8Array([0x61, 0, 0x62])],
      ] as const) {
        const binaryPath = path.join(workspace, name);
        yield* fileSystem.writeFile(binaryPath, bytes);
        const binaryRead = yield* readTextFile(
          { sessionId: "mock-session-1", path: binaryPath },
          context("fs/read_text_file"),
        ).pipe(Effect.flip);
        assert.propertyVal(binaryRead, "code", -32602, `${name} is refused as binary`);
      }

      const outsideRead = yield* readTextFile(
        { sessionId: "mock-session-1", path: outsideFile },
        context("fs/read_text_file"),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(outsideRead));
      const linkPath = path.join(workspace, "linked-secret.txt");
      yield* fileSystem.symlink(outsideFile, linkPath);
      const linkedRead = yield* readTextFile(
        { sessionId: "mock-session-1", path: linkPath },
        context("fs/read_text_file"),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(linkedRead), "a read through an escaping symlink is denied");
      const insideLink = path.join(workspace, "inside-link.ts");
      yield* fileSystem.symlink(insidePath, insideLink);
      const viaInsideLink = yield* readTextFile(
        { sessionId: "mock-session-1", path: insideLink },
        context("fs/read_text_file"),
      );
      assert.equal(viaInsideLink.content, "inside");
      const relativeInside = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.join("src", "inside.ts") },
        context("fs/read_text_file"),
      );
      assert.equal(relativeInside.content, "inside");
      const dotDotFile = path.join(workspace, "..notes.txt");
      yield* fileSystem.writeFileString(dotDotFile, "dotdot");
      const dotDotRead = yield* readTextFile(
        { sessionId: "mock-session-1", path: dotDotFile },
        context("fs/read_text_file"),
      );
      assert.equal(dotDotRead.content, "dotdot");
      const relativeEscape = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.relative(workspace, outsideFile) },
        context("fs/read_text_file"),
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(relativeEscape), "a relative path escaping cwd is denied");
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 workspace changes", () => {
  it.effect("confines file requests to the workspace of the turn in progress", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const promptReceived = yield* Deferred.make<Parameters<RuntimeService["prompt"]>[0]>();
      const host = yield* ProviderHost.ProviderHost;
      const document = ChatFileAttachment.make({
        type: "file",
        id: "native-pdf",
        name: "diagram.pdf",
        mimeType: "application/pdf",
        sizeBytes: 9,
      });
      const documentPath = host.resolveAttachmentPath(document)!;
      yield* fileSystem.writeFileString(documentPath, "%PDF-1.7");
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-workspace-change-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_HANG_PROMPT_FOREVER: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              prompt: (request) =>
                Deferred.succeed(promptReceived, request).pipe(
                  Effect.andThen(runtime.prompt(request)),
                ),
              start: () =>
                runtime.start().pipe(
                  Effect.map((started) => ({
                    ...started,
                    initializeResult: {
                      ...started.initializeResult,
                      agentCapabilities: {
                        ...started.initializeResult.agentCapabilities,
                        promptCapabilities: { image: true, audio: true, embeddedContext: true },
                      },
                    },
                  })),
                ),
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const workspaceA = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-a-" });
      const workspaceB = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-b-" });
      yield* fileSystem.writeFileString(path.join(workspaceA, "a.txt"), "from a");
      yield* fileSystem.writeFileString(path.join(workspaceB, "b.txt"), "from b");
      const policyFor = (cwd: string) =>
        ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd,
        });
      const threadId = ThreadId.make("thread-antigravity-workspace-change");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-workspace-change"),
        modelSelection,
        runtimePolicy: policyFor(workspaceA),
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: policyFor(workspaceA),
      });
      const now = yield* DateTime.now;
      yield* session
        .startTurn({
          appThread: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make("project-antigravity-workspace-change"),
            title: "Antigravity workspace change",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: workspaceB,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          threadId,
          runId: RunId.make("run-antigravity-workspace-change"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("attempt-antigravity-workspace-change"),
          rootNodeId: NodeId.make("node-antigravity-workspace-change"),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("message-antigravity-workspace-change"),
            text: "read b.txt",
            attachments: [document],
          },
          modelSelection,
          runtimePolicy: policyFor(workspaceB),
        })
        .pipe(Effect.forkScoped);
      yield* session.events.pipe(
        Stream.filter((event) => event.type === "provider_turn.updated"),
        Stream.runHead,
      );
      const sent = yield* Deferred.await(promptReceived);
      assert.deepEqual(
        sent.prompt.filter((block) => block.type === "resource_link"),
        [
          {
            type: "resource_link",
            uri: (yield* path.toFileUrl(documentPath)).href,
            name: "diagram.pdf",
            mimeType: "application/pdf",
            size: 8,
          },
        ],
      );
      assert.include(JSON.stringify(sent.prompt), JSON.stringify(documentPath).slice(1, -1));
      if (readTextFile === undefined) {
        return yield* Effect.die("Antigravity sessions must serve client file requests");
      }
      const context = { requestId: "test-read", method: "fs/read_text_file" };
      const fromB = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.join(workspaceB, "b.txt") },
        context,
      );
      assert.equal(fromB.content, "from b");
      const fromA = yield* readTextFile(
        { sessionId: "mock-session-1", path: path.join(workspaceA, "a.txt") },
        context,
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(fromA), "the previous workspace is no longer readable");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("reads the folders the policy adds until they change or are removed", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-added-folders-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const folderWith = Effect.fn(function* (name: string) {
        const folder = yield* fileSystem.makeTempDirectoryScoped({ prefix: `t3-ag-${name}-` });
        const file = path.join(folder, "note.txt");
        yield* fileSystem.writeFileString(file, `from ${name}`);
        return { folder, file };
      });
      const primary = yield* folderWith("primary");
      const added = yield* folderWith("added");
      const replacement = yield* folderWith("replacement");
      const linkTarget = yield* folderWith("link-target");
      const unrelated = yield* folderWith("unrelated");
      // The user added this folder by a path that is a link to it.
      const linkedFolder = path.join(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-links-" }),
        "linked",
      );
      yield* fileSystem.symlink(linkTarget.folder, linkedFolder);
      const escapingLink = path.join(added.folder, "escape.txt");
      yield* fileSystem.symlink(unrelated.file, escapingLink);

      const policyFor = (extraRoots: ReadonlyArray<string>) =>
        ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: primary.folder,
          ...(extraRoots.length === 0
            ? {}
            : {
                workspace: {
                  folders: extraRoots.map((folder) => ({
                    name: path.basename(folder),
                    path: folder,
                    isGitRepository: false,
                  })),
                  extraRoots,
                },
              }),
        });
      const threadId = ThreadId.make("thread-antigravity-added-folders");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const openPolicy = policyFor([added.folder, linkedFolder]);
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-added-folders"),
        modelSelection,
        runtimePolicy: openPolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: openPolicy,
      });
      const handleRead = readTextFile;
      if (handleRead === undefined) {
        return yield* Effect.die("Antigravity sessions must serve client file requests");
      }
      const read = (filePath: string) =>
        handleRead(
          { sessionId: "mock-session-1", path: filePath },
          { requestId: "test-read", method: "fs/read_text_file" },
        ).pipe(
          Effect.match({
            onFailure: (error) => error.message,
            onSuccess: (response) => response.content,
          }),
        );
      const outside = (filePath: string) => `Path '${filePath}' is outside the session workspace.`;
      const settleTurnWith = Effect.fn(function* (
        ordinal: number,
        extraRoots: ReadonlyArray<string>,
      ) {
        const terminal = yield* session.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
          Effect.forkScoped,
        );
        yield* session
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              modelSelection,
              runtimePolicy: policyFor(extraRoots),
              now: yield* DateTime.now,
              ordinal,
            }),
          )
          .pipe(Effect.forkScoped);
        yield* Fiber.join(terminal);
      });

      assert.equal(yield* read(added.file), "from added");
      const viaLinkedFolder = path.join(linkedFolder, "note.txt");
      assert.equal(yield* read(viaLinkedFolder), "from link-target");
      assert.equal(yield* read(linkTarget.file), "from link-target");
      assert.equal(yield* read(escapingLink), outside(escapingLink));
      assert.equal(yield* read(unrelated.file), outside(unrelated.file));
      assert.equal(yield* read(replacement.file), outside(replacement.file));

      yield* settleTurnWith(1, [replacement.folder]);
      assert.equal(yield* read(replacement.file), "from replacement");
      assert.equal(yield* read(added.file), outside(added.file));
      assert.equal(yield* read(viaLinkedFolder), outside(viaLinkedFolder));
      assert.equal(yield* read(linkTarget.file), outside(linkTarget.file));

      yield* settleTurnWith(2, []);
      assert.equal(yield* read(replacement.file), outside(replacement.file));
      assert.equal(yield* read(primary.file), "from primary");
    }).pipe(Effect.provide(layerSession)),
  );
});

// regression: `58400` agy ignores the cwd sent with session/resume
describe("AntigravityAdapterV2 workspace change", () => {
  const NATIVE_SESSION_ID = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";
  const openAfterMove = Effect.fn("openAfterMove")(function* (recordedCwd: "old" | "new") {
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const crypto = yield* SecureRandom.SecureRandom;
    const mockAgentPath = yield* path.fromFileUrl(
      new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
    );
    const profileDirectory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-move-" });
    const checkout = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-checkout-" });
    const worktree = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-worktree-" });
    const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
    yield* fileSystem.makeDirectory(conversations, { recursive: true });
    yield* fileSystem.writeFileString(
      path.join(conversations, `${NATIVE_SESSION_ID}.meta`),
      JSON.stringify({ cwd: recordedCwd === "old" ? checkout : worktree }),
    );
    const resumeSessionIds: Array<string | undefined> = [];
    const instanceId = ProviderInstanceId.make("antigravity-move-test");
    const adapter = yield* makeAntigravityAdapterV2({
      instanceId,
      profileDirectory,
      selfInvocation: yield* resolveSelfInvocation(),
      makeRuntime: (input) => {
        resumeSessionIds.push(input.resumeSessionId);
        return makeAntigravityAcpRuntime({
          ...input,
          childProcessSpawner,
          spawn: {
            command: process.execPath,
            args: [mockAgentPath],
            cwd: input.cwd,
            env: { T3_ACP_ANTIGRAVITY: "1" },
          },
        }).pipe(Effect.provideService(SecureRandom.SecureRandom, crypto));
      },
      withProcess: (_stop, task) => task,
      defaultModel: Effect.undefined,
    });
    yield* adapter.openSession({
      threadId: ThreadId.make("thread-antigravity-move"),
      providerSessionId: ProviderSessionId.make("provider-session-antigravity-move"),
      modelSelection: { instanceId, model: "gemini-test-low" },
      initialNativeThreadId: NATIVE_SESSION_ID,
      runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: worktree,
      }),
    });
    return resumeSessionIds;
  });

  it.effect("starts a fresh session when the native session belongs to another checkout", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* openAfterMove("old"), [NATIVE_SESSION_ID, undefined]);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("resumes the native session recorded for the same checkout", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* openAfterMove("new"), [NATIVE_SESSION_ID]);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 silent prompts", () => {
  // regression: #44286 agy finished the reply but never answered session/prompt
  it.effect("completes a silent prompt whose session log already records the finished reply", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-silent-",
      });
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fileSystem.makeDirectory(conversations, { recursive: true });
      const appendStep = (type: number, status: number, payload: string) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations, "mock-session-1.db"));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          database
            .prepare("INSERT INTO steps (step_type, status, step_payload) VALUES (?, ?, ?)")
            .run(type, status, Buffer.from(payload));
        } finally {
          database.close();
        }
      };
      // USER_INPUT before the prompt, so the outcome check reads only this turn's steps.
      appendStep(14, 3, "Summarize the README.");
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const replied = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("antigravity-silent-reply-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        profileDirectory,
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1", T3_ACP_HANG_PROMPT_FOREVER: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              // The reply streams and the session log records it DONE; session/prompt never answers.
              prompt: (request, promptOptions) =>
                Effect.gen(function* () {
                  const fiber = yield* runtime
                    .prompt(request, promptOptions)
                    .pipe(Effect.forkChild);
                  yield* Deferred.await(promptOptions!.dispatched!);
                  yield* sessionUpdate!(
                    normalizeAntigravitySessionUpdate({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "The README describes T3 Code." },
                      },
                    }),
                  );
                  appendStep(15, 3, "The README describes T3 Code.");
                  yield* Deferred.succeed(replied, undefined);
                  return yield* Fiber.join(fiber);
                }),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const threadId = ThreadId.make("thread-antigravity-silent-reply");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-silent-reply"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const terminal = yield* session.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
        Effect.forkScoped,
      );
      const now = yield* DateTime.now;
      yield* session
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            modelSelection,
            runtimePolicy,
            now,
          }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(replied);
      // Exactly the deadline: a longer jump would also fire the outcome check's own timeout.
      yield* TestClock.adjust("15 minutes");
      const ended = Option.getOrUndefined(yield* Fiber.join(terminal));
      assert.equal(
        ended?.type === "turn.terminal" && ended.status,
        "completed",
        ended?.type === "turn.terminal" ? ended.failure?.message : undefined,
      );
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 prompt exits", () => {
  const abortAfter = (reason: string) =>
    `E1218 09:20:17.230196  80 errorreport.go:271] write /private/session: ${reason}\nSIGABRT: abort\n` +
    "x".repeat(180000);
  it.effect.each([
    { name: "no space left on device", log: abortAfter("no space left on device"), full: true },
    { name: "database or disk is full", log: abortAfter("database or disk is full"), full: true },
    { name: "permission denied", log: abortAfter("permission denied"), full: false },
    {
      name: "a log cut off by the full disk",
      log:
        "E1218 21:12:33.076844  656 dbtrajectory.go:653] TRAJ_STORAGE_V1_DISK_FULL: failed to save step 2: database or disk is full\n" +
        "E1218 21:12:33.079191  656 errorreport.go:271] write /private/sess",
      full: true,
    },
  ])("classifies an agy exit after $name", ({ log, full }) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-exit-",
      });
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const instanceId = ProviderInstanceId.make("antigravity-exit-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        profileDirectory,
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              prompt: () =>
                Effect.gen(function* () {
                  const logFile = input.profileMcpLogFile!;
                  yield* fileSystem
                    .makeDirectory(path.dirname(logFile), { recursive: true })
                    .pipe(Effect.orDie);
                  yield* fileSystem.writeFileString(logFile, log).pipe(Effect.orDie);
                  return yield* new EffectAcpErrors.AcpProcessExitedError({ code: 2 });
                }),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const threadId = ThreadId.make("thread-antigravity-exit");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-exit"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const terminal = yield* session.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
        Effect.forkScoped,
      );
      yield* session
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            modelSelection,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        )
        .pipe(Effect.forkScoped);
      const ended = Option.getOrUndefined(yield* Fiber.join(terminal));
      const failure = ended?.type === "turn.terminal" ? ended.failure : undefined;
      assert.equal(failure?.code, full ? "provider_storage_full" : null, failure?.message);
      assert.notInclude(failure?.message ?? "", "/private/sess");
      if (full) {
        assert.equal(failure?.retryable, false);
        assert.include(failure?.message ?? "", "Check free space");
      }
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 html_render pages", () => {
  it.effect("shows the page html_render published when the agent reports only a summary", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-html-render-test");
      const threadId = ThreadId.make("thread-antigravity-html-render");
      yield* mcpSessions.set({
        environmentId: EnvironmentId.make("env-antigravity-html-render"),
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-html-render"),
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:3773/mcp",
        authorizationHeader: "Bearer antigravity-html-render-token",
        browserToolsAvailable: true,
      });
      const page = (name: string) => ({
        attachmentId: `${threadId}-${name}-html`,
        title: "Revenue",
        height: 240,
      });
      // Long enough that Antigravity bounds the html the adapter sees.
      const rows = Array.from({ length: 500 }, (_, row) => `<tr><td>Row ${row}</td></tr>`);
      const report = { html: `<table>${rows.join("")}</table>`, title: "Revenue", height: 240 };
      const failed = { ...report, html: "<p>Revenue</p>" };
      const errored = { ...report, html: "<p>Revenue error</p>" };
      const renderDoc = {
        html: `<ul>${rows.join("").replaceAll("tr", "li")}</ul>`,
        title: "Render",
        height: 411,
      };
      const proxied = {
        html: "<p>Proxied chart</p>",
        title: "Proxied",
        height: 300,
      };
      let capturedMcpServers:
        | {
            readonly stdio: ReadonlyArray<EffectAcpSchema.McpServer>;
            readonly http: ReadonlyArray<EffectAcpSchema.McpServer>;
          }
        | undefined;
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) => {
          capturedMcpServers = {
            stdio: input.mcpServers ?? [],
            http: input.httpMcpServers ?? [],
          };
          return makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              // agy_acp_server 1.3/1.4 without a permission prompt: the call is
              // titled "Running <tool>" and completes with the step's summary
              // in place of the MCP result.
              prompt: () =>
                Effect.gen(function* () {
                  const send = (update: EffectAcpSchema.SessionUpdate) =>
                    sessionUpdate === undefined
                      ? Effect.die("the adapter must handle session updates")
                      : sessionUpdate(
                          normalizeAntigravitySessionUpdate({
                            sessionId: "mock-session-1",
                            update,
                          }),
                        );
                  const calls = [
                    ["published", report],
                    ["unpublished", { ...report, html: "<p>Costs</p>" }],
                    ["failed", failed],
                    ["error", errored],
                  ] as const;
                  for (const [toolCallId, rawInput] of calls) {
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title: "Running html_render",
                      kind: "other",
                      status: "in_progress",
                      rawInput,
                    });
                  }
                  yield* mcpSessions.recordHtmlRender(threadId, report, page("report"));
                  yield* mcpSessions.recordHtmlRender(threadId, failed, page("failed"));
                  yield* mcpSessions.recordHtmlRender(threadId, errored, page("error"));
                  for (const [toolCallId, status] of [
                    ["unpublished", "completed"],
                    ["failed", "failed"],
                    ["published", "completed"],
                    ["published", "completed"],
                  ] as const) {
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status,
                      rawOutput: `Summary of ${toolCallId}`,
                    });
                  }
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "error",
                    status: "completed",
                    rawOutput: { result: { isError: true, content: [] } },
                  });
                  for (const [name, rawInput] of [
                    ["failed", failed],
                    ["error", errored],
                  ] as const) {
                    const toolCallId = `${name}-retry`;
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title: "Running html_render",
                      kind: "other",
                      status: "in_progress",
                      rawInput,
                    });
                    yield* mcpSessions.recordHtmlRender(threadId, rawInput, page(toolCallId));
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId: name,
                      status: name === "failed" ? "failed" : "completed",
                      rawOutput:
                        name === "failed"
                          ? "Summary of failed"
                          : { result: { isError: true, content: [] } },
                    });
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status: "completed",
                      rawOutput: `Summary of ${toolCallId}`,
                    });
                  }
                  yield* mcpSessions.recordHtmlRender(threadId, report, page("replacement"));
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "published",
                    status: "completed",
                    rawOutput: { htmlRender: page("replacement") },
                  });
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "published",
                    status: "completed",
                    rawOutput: "Summary of published",
                  });
                  // agy 1.5.8 titles the call with its MCP name and completes without any output.
                  yield* send({
                    sessionUpdate: "tool_call",
                    toolCallId: "agy-1.5.8",
                    title: "Run mcp_t3-code_html_render",
                    kind: "other",
                    status: "in_progress",
                    rawInput: { ...renderDoc, toolSummary: "Render" },
                  });
                  yield* mcpSessions.recordHtmlRender(threadId, renderDoc, page("agy-1.5.8"));
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "agy-1.5.8",
                    status: "completed",
                  });
                  // Deferred-proxy calls wrap html_render inside `tool_call`.
                  yield* send({
                    sessionUpdate: "tool_call",
                    toolCallId: "tool-call-proxy",
                    title: "Run mcp_t3-code_tool_call",
                    kind: "other",
                    status: "in_progress",
                    rawInput: {
                      name: "html_render",
                      arguments: proxied,
                      toolSummary: "Render proxied",
                    },
                  });
                  yield* mcpSessions.recordHtmlRender(threadId, proxied, page("tool-call-proxy"));
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "tool-call-proxy",
                    status: "completed",
                  });
                  return { stopReason: "end_turn" as const };
                }),
            })),
          );
        },
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-html-render"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn({
        appThread: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project-antigravity-html-render"),
          title: "Antigravity html_render",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        threadId,
        runId: RunId.make("run-antigravity-html-render"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-antigravity-html-render"),
        rootNodeId: NodeId.make("node-antigravity-html-render"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-antigravity-html-render"),
          text: "chart the revenue",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const events = Array.from(
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const tool = (nativeId: string) => {
        const event = events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId,
        );
        if (event?.type !== "turn_item.updated" || event.turnItem.type !== "dynamic_tool") {
          return undefined;
        }
        const item = event.turnItem;
        return {
          status: item.status,
          toolName: item.toolName,
          page: htmlRenderFromToolItem(item),
          output: item.output,
        };
      };

      assert.deepEqual(tool("published"), {
        status: "completed",
        toolName: "t3-code.html_render",
        page: page("replacement"),
        output: { htmlRender: page("replacement") },
      });
      assert.deepEqual(tool("unpublished"), {
        status: "completed",
        toolName: "t3-code.html_render",
        page: undefined,
        output: "Summary of unpublished",
      });
      assert.deepEqual(tool("failed"), {
        status: "failed",
        toolName: "t3-code.html_render",
        page: undefined,
        output: "Summary of failed",
      });
      assert.deepEqual(tool("error"), {
        status: "completed",
        toolName: "t3-code.html_render",
        page: undefined,
        output: [],
      });
      assert.deepEqual(
        events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.nativeItemRef?.nativeId === "published" &&
          event.turnItem.status === "completed"
            ? [htmlRenderFromToolItem(event.turnItem)]
            : [],
        ),
        [page("report"), page("report"), page("replacement"), page("replacement")],
      );
      for (const name of ["failed-retry", "error-retry", "agy-1.5.8", "tool-call-proxy"]) {
        assert.deepEqual(tool(name), {
          status: "completed",
          toolName: "t3-code.html_render",
          page: page(name),
          output: { htmlRender: page(name) },
        });
      }
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, report), undefined);
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, failed), undefined);
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, errored), undefined);
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, renderDoc), undefined);
      assert.strictEqual(yield* mcpSessions.takeHtmlRender(threadId, proxied), undefined);
      assert.isDefined(capturedMcpServers);
      const stdioServer = capturedMcpServers!.stdio[0];
      const httpServer = capturedMcpServers!.http[0];
      const stdioEnv =
        stdioServer !== undefined && !("type" in stdioServer) ? (stdioServer.env ?? []) : [];
      const httpHeaders =
        httpServer !== undefined &&
        "type" in httpServer &&
        httpServer.type === "http" &&
        Array.isArray(httpServer.headers)
          ? httpServer.headers
          : [];
      assert.isTrue(
        stdioEnv.some(
          (entry) => entry.name === "T3_ACP_MCP_TOOL_EXPOSURE" && entry.value === "deferred-proxy",
        ),
      );
      assert.isTrue(
        httpHeaders.some(
          (entry) =>
            typeof entry === "object" &&
            entry !== null &&
            "name" in entry &&
            entry.name === "t3-tool-exposure" &&
            "value" in entry &&
            entry.value === "deferred-proxy",
        ),
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "recovers T3 MCP tool results across omitted outputs, replays, errors, and turn boundaries",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let promptIndex = 0;
        let turn1Epoch = 0;
        const instanceId = ProviderInstanceId.make("antigravity-mcp-result-test");
        const threadId = ThreadId.make("thread-antigravity-mcp-result");
        const statusUpdate = "### Current Status\n\nAll checks are passing.";
        const inProgressText = "Streamed while running.";
        const lateText = "Confirmed on a later completion.";
        const lateErrorText = "Late explicit error.";
        const unfinishedText = "Still running when turn ended.";
        const largeShot = "A".repeat(12 * 1024 * 1024);
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: () =>
                  Effect.gen(function* () {
                    promptIndex += 1;
                    const send = (update: EffectAcpSchema.SessionUpdate) =>
                      sessionUpdate === undefined
                        ? Effect.die("the adapter must handle session updates")
                        : sessionUpdate(
                            normalizeAntigravitySessionUpdate({
                              sessionId: "mock-session-1",
                              update,
                            }),
                          );
                    const startTool = (
                      toolCallId: string,
                      toolName: string,
                      rawInput: Record<string, unknown>,
                    ) =>
                      send({
                        sessionUpdate: "tool_call",
                        toolCallId,
                        title: `Run mcp_t3-code_${toolName}`,
                        kind: "other",
                        status: "in_progress",
                        rawInput,
                      });
                    const updateTool = (
                      toolCallId: string,
                      status: "in_progress" | "completed" | "failed",
                      rawOutput?: unknown,
                    ) =>
                      send({
                        sessionUpdate: "tool_call_update",
                        toolCallId,
                        status,
                        ...(rawOutput === undefined ? {} : { rawOutput }),
                      });
                    const recordSend = (message: string) =>
                      mcpSessions.recordToolResult(
                        threadId,
                        "send_to_user",
                        { message },
                        { sentMessage: message },
                      );

                    if (promptIndex === 2) {
                      // A Turn 1 handler finishing after Turn 1 closed must be rejected by epoch.
                      yield* mcpSessions.recordToolResult(
                        threadId,
                        "send_to_user",
                        { message: unfinishedText },
                        { sentMessage: unfinishedText },
                        { epoch: turn1Epoch },
                      );
                      yield* startTool("turn2-leaked-check", "send_to_user", {
                        message: unfinishedText,
                      });
                      yield* updateTool("turn2-leaked-check", "completed", "Summary of turn 2");
                      return { stopReason: "end_turn" as const };
                    }

                    turn1Epoch = yield* mcpSessions.toolResultEpoch(threadId);

                    // agy 1.5.x adds toolSummary and omits output on completion, then may replay.
                    yield* startTool("send-empty", "send_to_user", {
                      message: statusUpdate,
                      toolSummary: "Send status update",
                    });
                    yield* recordSend(statusUpdate);
                    yield* updateTool("send-empty", "completed");
                    yield* updateTool("send-empty", "in_progress");
                    yield* updateTool("send-empty", "completed", "Summary replay");

                    // Streaming output during in_progress still drains on completion.
                    yield* startTool("send-streaming", "send_to_user", { message: inProgressText });
                    yield* recordSend(inProgressText);
                    yield* updateTool("send-streaming", "in_progress", {
                      sentMessage: inProgressText,
                    });
                    yield* updateTool("send-streaming", "completed", {
                      sentMessage: inProgressText,
                    });
                    yield* startTool("send-streaming-unpublished", "send_to_user", {
                      message: inProgressText,
                    });
                    yield* updateTool("send-streaming-unpublished", "completed");

                    // Explicit MCP error preserves diagnostic content across summary replays.
                    yield* startTool("send-errored", "send_to_user", { message: "Denied" });
                    yield* updateTool("send-errored", "completed", {
                      result: {
                        isError: true,
                        structuredContent: { sentMessage: "Denied" },
                        content: [{ type: "text", text: "Denied by policy" }],
                      },
                    });
                    yield* updateTool("send-errored", "completed", "Summary of denied");

                    // Initial miss -> late explicit success or error still drains its new record.
                    yield* startTool("send-late", "send_to_user", { message: lateText });
                    yield* updateTool("send-late", "completed");
                    yield* recordSend(lateText);
                    yield* updateTool("send-late", "completed", { sentMessage: lateText });
                    yield* startTool("send-late-unpublished", "send_to_user", {
                      message: lateText,
                    });
                    yield* updateTool("send-late-unpublished", "completed");

                    yield* startTool("send-late-error", "send_to_user", { message: lateErrorText });
                    yield* updateTool("send-late-error", "completed");
                    yield* mcpSessions.recordToolResult(
                      threadId,
                      "send_to_user",
                      { message: lateErrorText },
                      { isError: true },
                    );
                    yield* updateTool("send-late-error", "completed", {
                      result: { isError: true, content: [{ type: "text", text: "Denied late" }] },
                    });
                    yield* startTool("send-late-error-sibling", "send_to_user", {
                      message: lateErrorText,
                    });
                    yield* updateTool("send-late-error-sibling", "completed");

                    // Empty-input completion that misses still recovers once a later completion brings arguments,
                    // and replacing arguments on the same call ID re-matches against the new arguments.
                    yield* startTool("send-late-args", "send_to_user", {});
                    yield* recordSend("First args");
                    yield* updateTool("send-late-args", "completed");
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId: "send-late-args",
                      status: "completed",
                      rawInput: { message: "First args" },
                    });
                    yield* recordSend("Second args");
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId: "send-late-args",
                      status: "completed",
                      rawInput: { message: "Second args" },
                      rawOutput: "Summary of second",
                    });

                    // Bare failure without reported output must not consume a sibling call's cached result.
                    yield* startTool("send-bare-fail", "send_to_user", { message: "Shared ready" });
                    yield* startTool("send-bare-fail-sibling", "send_to_user", {
                      message: "Shared ready",
                    });
                    yield* recordSend("Shared ready");
                    yield* updateTool("send-bare-fail", "failed");
                    yield* updateTool("send-bare-fail-sibling", "completed");

                    // preview_recording_stop recovers its recording id.
                    yield* startTool("recording-stop", "preview_recording_stop", {
                      toolSummary: "Stop preview recording",
                    });
                    yield* mcpSessions.recordToolResult(
                      threadId,
                      "preview_recording_stop",
                      {},
                      { id: `${threadId}-rec-1` },
                    );
                    yield* updateTool("recording-stop", "completed");

                    // The agent offloads a screenshot and completes the call with no result.
                    yield* startTool("snapshot", "preview_snapshot", { includeImage: true });
                    yield* mcpSessions.recordToolResult(
                      threadId,
                      "preview_snapshot",
                      { includeImage: true },
                      { content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] },
                    );
                    yield* updateTool("snapshot", "completed");

                    // Recovered screenshots stay with the turn, so their bytes are bounded.
                    for (const tabId of ["tab-1", "tab-2", "tab-3"]) {
                      yield* startTool(`large-${tabId}`, "preview_snapshot", { tabId });
                      yield* mcpSessions.recordToolResult(
                        threadId,
                        "preview_snapshot",
                        { tabId },
                        { content: [{ type: "image", mimeType: "image/png", data: largeShot }] },
                      );
                      yield* updateTool(`large-${tabId}`, "completed");
                    }

                    // Unfinished call projected at turn end must not claim or leak to Turn 2.
                    yield* startTool("send-unfinished", "send_to_user", {
                      message: unfinishedText,
                    });
                    yield* recordSend(unfinishedText);

                    return { stopReason: "end_turn" as const };
                  }),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-mcp-result"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        const runTurn = (ordinal: number) =>
          Effect.gen(function* () {
            yield* session.startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now,
                ordinal,
                modelSelection,
              }),
            );
            return Array.from(
              yield* session.events.pipe(
                Stream.takeUntil((event) => event.type === "turn.terminal"),
                Stream.runCollect,
              ),
            );
          });
        const turn1Events = yield* runTurn(1);
        const turn2Events = yield* runTurn(2);
        const toolIn = (events: ReadonlyArray<(typeof turn1Events)[number]>, nativeId: string) => {
          const event = events.findLast(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === nativeId,
          );
          return event?.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
            ? event.turnItem
            : undefined;
        };
        const tool = (nativeId: string) => toolIn(turn1Events, nativeId);

        const sendEmptyUpdates = turn1Events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.nativeItemRef?.nativeId === "send-empty" &&
          event.turnItem.status === "completed"
            ? [event.turnItem]
            : [],
        );
        assert.deepEqual(
          sendEmptyUpdates.map((update) => sentMessageFromToolItem(update)),
          [statusUpdate, statusUpdate],
        );
        assert.strictEqual(sentMessageFromToolItem(tool("send-streaming")!), inProgressText);
        assert.strictEqual(sentMessageFromToolItem(tool("send-streaming-unpublished")!), undefined);
        const erroredUpdates = turn1Events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "dynamic_tool" &&
          event.turnItem.nativeItemRef?.nativeId === "send-errored" &&
          event.turnItem.status === "completed"
            ? [event.turnItem]
            : [],
        );
        assert.strictEqual(erroredUpdates.length, 2);
        for (const update of erroredUpdates) {
          assert.strictEqual(compactDynamicToolOutput(update.output)?.isError, true);
          assert.include(JSON.stringify(update.output), "Denied by policy");
          assert.strictEqual(sentMessageFromToolItem(update), undefined);
        }
        assert.strictEqual(sentMessageFromToolItem(tool("send-late")!), lateText);
        assert.strictEqual(sentMessageFromToolItem(tool("send-late-unpublished")!), undefined);
        const lateErrorSibling = tool("send-late-error-sibling");
        assert.isDefined(lateErrorSibling);
        assert.strictEqual(lateErrorSibling.status, "completed");
        assert.strictEqual(lateErrorSibling.output, undefined);
        assert.strictEqual(sentMessageFromToolItem(tool("send-late-args")!), "Second args");
        assert.strictEqual(
          sentMessageFromToolItem(tool("send-bare-fail-sibling")!),
          "Shared ready",
        );
        assert.strictEqual(sentMessageFromToolItem(tool("send-unfinished")!), undefined);
        assert.strictEqual(
          sentMessageFromToolItem(toolIn(turn2Events, "turn2-leaked-check")!),
          undefined,
        );
        assert.strictEqual(
          previewRecordingIdFromToolItem(tool("recording-stop")!),
          `${threadId}-rec-1`,
        );
        assert.deepEqual(toolOutputImages(tool("snapshot")?.output), [
          { mimeType: "image/png", data: "AAAA" },
        ]);
        assert.isTrue(yield* mcpSessions.areToolResultImagesRecovered(instanceId));
        assert.deepEqual(
          ["tab-1", "tab-2", "tab-3"].map((tabId) =>
            toolOutputImages(tool(`large-${tabId}`)?.output).map((image) => image.data?.length),
          ),
          [[largeShot.length], [largeShot.length], [undefined]],
        );
      }).pipe(Effect.provide(layerSession)),
  );
});

/**
 * A session whose prompt reports one running command and returns end_turn, as agy 1.5.11 does
 * for `run_command` once `WaitMsBeforeAsync` passes. The test sends every later frame.
 */
const openSessionWithRunningCommand = Effect.fn("openSessionWithRunningCommand")(function* (
  commandInput: Record<string, unknown>,
  /** The prompt launches one agy 1.5 subagent instead; its records live below this profile. */
  detachedChildProfile?: string,
  /** agy 1.5.11 answers a steered prompt once the next one arrives, which runs to `releaseSteer`. */
  steering?: { readonly agentVersion: string; readonly holdsFirstPrompt: boolean },
  options?: {
    readonly profileDirectory?: string;
    readonly initialToolCalls?: ReadonlyArray<EffectAcpSchema.SessionUpdate>;
    readonly skipInitialReply?: boolean;
    readonly skipInitialUsage?: boolean;
    /** Turn 1 sets this native goal. */
    readonly goal?: string;
    /** Another thread delegated this one and waits for its result. */
    readonly delegated?: boolean;
    readonly runtimeMode?: "full-access" | "approval-required";
    readonly hasPendingReply?: () => Effect.Effect<boolean>;
    readonly flavorOverrides?: Partial<AcpAdapterV2Flavor>;
    readonly beforeFirstPromptEnds?: Effect.Effect<void>;
    readonly onSteerPrompt?: (input: {
      readonly attempt: number;
      readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
      readonly send: (
        update: EffectAcpSchema.SessionUpdate,
      ) => Effect.Effect<void, EffectAcpErrors.AcpError>;
    }) => Effect.Effect<EffectAcpSchema.PromptResponse | undefined, EffectAcpErrors.AcpError>;
    readonly steerDispatchGate?: {
      readonly reached: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
    };
    /** Trailing transcript reads pause here while holding transcriptDrainPermit. */
    readonly trailingTranscriptGate?: {
      readonly armed: Ref.Ref<boolean>;
      readonly reached: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
      readonly reconcileChecked: Deferred.Deferred<void>;
    };
    /** Finalization pauses here between marking the turn finalized and clearing it. */
    readonly finalizeGate?: {
      readonly reached: Deferred.Deferred<void>;
      readonly release: Deferred.Deferred<void>;
    };
  },
) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const crypto = yield* SecureRandom.SecureRandom;
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
  let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
  let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
  const send = (update: EffectAcpSchema.SessionUpdate) =>
    sessionUpdate === undefined
      ? Effect.die("the adapter must handle session updates")
      : sessionUpdate(normalizeAntigravitySessionUpdate({ sessionId: "mock-session-1", update }));
  const command = {
    toolCallId: "call_fetch",
    kind: "execute",
    title: "node fetch_throughput.mjs",
    rawInput: { CommandLine: "node fetch_throughput.mjs", ...commandInput },
  } as const;
  let cancels = 0;
  let spawns = 0;
  const prompts: Array<{
    readonly prompt: ReadonlyArray<EffectAcpSchema.ContentBlock>;
    readonly released: Deferred.Deferred<void> | undefined;
    readonly claimSend: (() => boolean) | undefined;
  }> = [];
  let sentSteers = 0;
  const cancelled = yield* Deferred.make<void>();
  const steered = yield* Deferred.make<void>();
  const releaseSteer = yield* Deferred.make<void>();
  let terminate: AntigravityAdapterV2RuntimeInput["onTermination"];
  const usage = { sessionUpdate: "usage_update", used: 9000, size: 1048576 } as const;
  const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const scheduledFinalizes = yield* Queue.unbounded<Duration.Input>();
  const promptSettledWithBackgroundWork = yield* Queue.unbounded<void>();
  const offered = yield* Queue.unbounded<void>();
  const parkedPollerAsleep = yield* Latch.make(false);
  const instanceId = ProviderInstanceId.make("antigravity-wake-test");
  const threadId = ThreadId.make("thread-antigravity-wake");
  const selfInvocation = yield* resolveSelfInvocation();
  const profileDirectory = options?.profileDirectory ?? detachedChildProfile;
  const adapterOptions: AntigravityAdapterV2Options = {
    instanceId,
    selfInvocation,
    continuationRequests: {
      offer: (request) =>
        Effect.sync(() => void offers.push(request)).pipe(
          Effect.andThen(Queue.offer(offered, undefined)),
          Effect.asVoid,
        ),
    },
    makeRuntime: (input) => {
      terminate = input.onTermination;
      spawns += 1;
      return makeAntigravityAcpRuntime({
        ...input,
        childProcessSpawner,
        spawn: {
          command: process.execPath,
          args: [mockAgentPath],
          cwd: input.cwd,
          env: {
            T3_ACP_ANTIGRAVITY: "1",
            ...(steering === undefined ? {} : { T3_ACP_AGENT_VERSION: steering.agentVersion }),
          },
        },
      }).pipe(
        Effect.provideService(SecureRandom.SecureRandom, crypto),
        Effect.map((runtime): RuntimeService => ({
          ...runtime,
          cancel: Effect.sync(() => {
            cancels += 1;
          }).pipe(Effect.andThen(Deferred.succeed(cancelled, undefined)), Effect.asVoid),
          handleSessionUpdate: (handler) =>
            Effect.sync(() => {
              sessionUpdate = handler;
            }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
          handleRequestPermission: (handler) =>
            Effect.sync(() => {
              requestPermission = handler;
            }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
          prompt: (payload, promptOptions) =>
            Effect.gen(function* () {
              prompts.push({
                prompt: payload.prompt,
                released: promptOptions?.released,
                claimSend: promptOptions?.claimSend,
              });
              if (prompts.length > 1 && options?.steerDispatchGate !== undefined) {
                yield* Deferred.succeed(options.steerDispatchGate.reached, undefined);
                yield* Deferred.await(options.steerDispatchGate.release);
              }
              if (promptOptions?.claimSend?.() === false) {
                return yield* new EffectAcpErrors.AcpTransportError({
                  method: "session/prompt",
                  detail: "The prompt was withdrawn before it was sent.",
                  cause: undefined,
                });
              }
              if (prompts.length > 1) sentSteers += 1;
              if (promptOptions?.dispatched !== undefined) {
                yield* Deferred.succeed(promptOptions.dispatched, undefined);
              }
              if (prompts.length > 1) {
                yield* Deferred.succeed(steered, undefined);
                if (options?.onSteerPrompt !== undefined) {
                  const handled = yield* options.onSteerPrompt({
                    attempt: prompts.length - 1,
                    prompt: payload.prompt,
                    send,
                  });
                  if (handled !== undefined) return handled;
                }
                yield* Deferred.await(releaseSteer);
                return { stopReason: "end_turn" as const };
              }
              if (options?.initialToolCalls !== undefined) {
                for (const toolUpdate of options.initialToolCalls) {
                  yield* send(toolUpdate);
                }
              } else {
                yield* send(
                  detachedChildProfile === undefined
                    ? { sessionUpdate: "tool_call", ...command, status: "in_progress" }
                    : {
                        sessionUpdate: "tool_call",
                        toolCallId: "call_research",
                        kind: "other",
                        title: "Run invoke_subagent",
                        status: "completed",
                        rawInput: { TypeName: "research", Role: "Researcher", Prompt: "Read it" },
                      },
                );
              }
              if (options?.skipInitialReply !== true) {
                yield* send({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "I'll render once the fetch finishes." },
                });
              }
              if (options?.skipInitialUsage !== true) yield* send(usage);
              if (steering?.holdsFirstPrompt === true) yield* Deferred.await(steered);
              if (options?.beforeFirstPromptEnds !== undefined)
                yield* options.beforeFirstPromptEnds;
              return { stopReason: "end_turn" as const };
            }),
        })),
      );
    },
    withProcess: (_stop, task) => task,
    defaultModel: Effect.undefined,
    ...(options?.goal === undefined ? {} : { supportsNativeGoals: Effect.succeed(true) }),
    ...(profileDirectory === undefined ? {} : { profileDirectory }),
  };
  const trailingTranscriptGate = options?.trailingTranscriptGate;
  const finalizeGate = options?.finalizeGate;
  const baseFlavor =
    options === undefined
      ? undefined
      : makeAntigravityAcpAdapterFlavor({
          ...adapterOptions,
          random: crypto,
          fileSystem: yield* FileSystem.FileSystem,
          path,
          host: yield* ProviderHost.ProviderHost,
        });
  const adapter =
    baseFlavor === undefined
      ? yield* makeAntigravityAdapterV2(adapterOptions)
      : yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            ...baseFlavor,
            ...options?.flavorOverrides,
            ...(options?.hasPendingReply === undefined
              ? {}
              : { hasPendingReply: () => options.hasPendingReply!() }),
            ...(finalizeGate === undefined
              ? {}
              : {
                  executedModel: () =>
                    Deferred.succeed(finalizeGate.reached, undefined).pipe(
                      Effect.andThen(Deferred.await(finalizeGate.release)),
                      Effect.as(undefined),
                    ),
                }),
            ...(trailingTranscriptGate === undefined
              ? {}
              : {
                  ...(baseFlavor.readSubagentTranscript === undefined
                    ? {}
                    : {
                        readSubagentTranscript: (readInput) =>
                          Effect.gen(function* () {
                            if (
                              readInput.finalize &&
                              (yield* Ref.get(trailingTranscriptGate.armed))
                            ) {
                              yield* Ref.set(trailingTranscriptGate.armed, false);
                              yield* Deferred.succeed(trailingTranscriptGate.reached, undefined);
                              yield* Deferred.await(trailingTranscriptGate.release);
                            }
                            return yield* baseFlavor.readSubagentTranscript!(readInput);
                          }),
                      }),
                  ...(baseFlavor.subagentsOutlivingPrompt === undefined
                    ? {}
                    : {
                        subagentsOutlivingPrompt: (queryInput) =>
                          baseFlavor.subagentsOutlivingPrompt!(queryInput).pipe(
                            Effect.tap(({ atWork }) =>
                              Effect.gen(function* () {
                                if (
                                  atWork.length > 0 &&
                                  (yield* Deferred.isDone(trailingTranscriptGate.reached))
                                ) {
                                  yield* Deferred.succeed(
                                    trailingTranscriptGate.reconcileChecked,
                                    undefined,
                                  );
                                }
                              }),
                            ),
                          ),
                      }),
                }),
          },
          selfInvocation,
          ...(adapterOptions.continuationRequests === undefined
            ? {}
            : { continuationRequests: adapterOptions.continuationRequests }),
          testHooks: {
            onDeferredFinalizeScheduled: (debounce) => Queue.offer(scheduledFinalizes, debounce),
            afterPromptSettledWithBackgroundWork: () =>
              Queue.offer(promptSettledWithBackgroundWork, undefined),
            onParkedSubagentPollSleep: (asleep) =>
              Effect.asVoid(asleep ? parkedPollerAsleep.open : parkedPollerAsleep.close),
          },
        });
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: options?.runtimeMode ?? "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "gemini-test-low" } as const;
  const session = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-antigravity-wake"),
    modelSelection,
    runtimePolicy,
  });
  const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
  yield* session.events.pipe(
    Stream.runForEach((event) => Queue.offer(events, event)),
    Effect.forkScoped,
  );
  const until = (done: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
    Effect.gen(function* () {
      const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      while (true) {
        const event = yield* Queue.take(events);
        seen.push(event);
        if (done(event)) return seen;
      }
    });
  const providerThread = yield* session.ensureThread({
    threadId,
    modelSelection,
    runtimePolicy,
  });
  const now = yield* DateTime.now;
  const startTurn = (ordinal: number, continuation: boolean) =>
    session.startTurn({
      appThread: {
        createdBy: "user",
        creationSource: "web",
        id: threadId,
        projectId: ProjectId.make("project-antigravity-wake"),
        title: "Antigravity wake",
        providerInstanceId: instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: process.cwd(),
        activeProviderThreadId: providerThread.id,
        lineage:
          options?.delegated === true
            ? {
                parentThreadId: ThreadId.make("thread-delegating"),
                relationshipToParent: "subagent",
                rootThreadId: ThreadId.make("thread-delegating"),
              }
            : { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      threadId,
      runId: RunId.make(`run-antigravity-wake-${ordinal}`),
      runOrdinal: ordinal,
      providerTurnOrdinal: ordinal,
      attemptId: RunAttemptId.make(`attempt-antigravity-wake-${ordinal}`),
      rootNodeId: NodeId.make(`node-antigravity-wake-${ordinal}`),
      providerThread,
      message: {
        ...(continuation
          ? { createdBy: "agent" as const, creationSource: "provider" as const }
          : { createdBy: "user" as const, creationSource: "web" as const }),
        messageId: MessageId.make(`message-antigravity-wake-${ordinal}`),
        text:
          options?.goal !== undefined && ordinal === 1
            ? `/goal ${options.goal}`
            : "chart the throughput",
        attachments: [],
      },
      modelSelection,
      runtimePolicy,
    });

  return {
    session,
    providerThread,
    threadId,
    command,
    usage,
    offers,
    offered,
    scheduledFinalizes,
    promptSettledWithBackgroundWork,
    /** Runs the parked-subagent poller's next read; advancing during a real file read would skip it. */
    pollParkedSubagents: Effect.andThen(parkedPollerAsleep.await, TestClock.adjust("3 seconds")),
    send,
    events,
    startTurn,
    until,
    throughTerminal: until((event) => event.type === "turn.terminal"),
    // The reply before end_turn closes when the prompt settles, held open or not.
    throughPromptSettled: until(
      (event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "assistant_message" &&
        event.turnItem.status === "completed",
    ),
    requestPermission: (...args: Parameters<NonNullable<typeof requestPermission>>) =>
      requestPermission === undefined
        ? Effect.die("the adapter must handle permission requests")
        : requestPermission(...args),
    cancels: () => cancels,
    cancelled: Deferred.await(cancelled),
    /** Steers that reached the agent; `prompts` also lists those still waiting to go out. */
    sentSteers: () => sentSteers,
    spawns: () => spawns,
    prompts,
    releaseSteer: Deferred.succeed(releaseSteer, undefined),
    secondPromptSent: Deferred.await(steered),
    runtimeDies: Effect.suspend(
      () =>
        terminate?.(
          new EffectAcpErrors.AcpTransportError({ detail: "agent exited", cause: "exit" }),
        ) ?? Effect.die("the adapter must watch its runtime"),
    ),
  };
});

/** Appends a step to agy's native session log: 14 is a user input, 15 a planner response. */
const writeAntigravityStep = (
  databasePath: string,
  index: number,
  step: {
    readonly type: number;
    readonly text: string;
    readonly status?: number;
    readonly withToolCall?: boolean;
  },
) => {
  // Length-delimited protobuf fields; every length here fits one varint byte.
  const planner = Buffer.concat([
    Buffer.from([(1 << 3) | 2, Buffer.byteLength(step.text)]),
    Buffer.from(step.text),
    // Field 7 holds a tool call, whose field 1 is its id.
    ...(step.withToolCall === true
      ? [Buffer.from([(7 << 3) | 2, 8, (1 << 3) | 2, 6]), Buffer.from("call_1")]
      : []),
  ]);
  const payload =
    step.type === 15
      ? Buffer.concat([Buffer.from([0xa2, 0x01, planner.length]), planner])
      : Buffer.from(step.text);
  insertAntigravityStep(databasePath, index, step.type, step.status ?? 3, payload);
};

/** agy 1.6.4's `run_command` step: metadata{4: tool call{1: id}}. */
const writeAntigravityCommandStep = (databasePath: string, index: number, toolCallId: string) => {
  const field = (number: number, body: Uint8Array) =>
    Buffer.concat([Buffer.from([(number << 3) | 2, body.length]), body]);
  const payload = field(5, field(4, field(1, Buffer.from(toolCallId))));
  insertAntigravityStep(databasePath, index, 132, 6, payload);
};

const insertAntigravityStep = (
  databasePath: string,
  index: number,
  type: number,
  status: number,
  payload: Uint8Array,
) => {
  const database = new NodeSqlite.DatabaseSync(databasePath);
  try {
    database.exec(
      "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_format INTEGER, step_payload BLOB)",
    );
    database
      .prepare("INSERT INTO steps VALUES (?, ?, ?, ?, ?)")
      .run(index, type, status, 0, payload);
  } finally {
    database.close();
  }
};

/** Records of one swarm worker, `worker-1`, that `mock-session-1` launched. */
const makeSwarmWorkerProfile = Effect.fn("makeSwarmWorkerProfile")(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const profile = yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3-antigravity-swarm-adopt-",
  });
  const write = (conversationId: string, kind: string, name: string, body: string) => {
    const directory = path.join(
      profile,
      "antigravity-acp",
      "brain",
      conversationId,
      ".system_generated",
      kind,
    );
    return fileSystem
      .makeDirectory(directory, { recursive: true })
      .pipe(Effect.andThen(fileSystem.writeFileString(path.join(directory, name), body)));
  };
  const writeTranscript = (replies: ReadonlyArray<string>) =>
    write(
      "worker-1",
      "logs",
      "transcript.jsonl",
      [
        { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Write" },
        ...replies.map((content, index) => ({
          step_index: index + 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content,
        })),
      ]
        .map((step) => `${JSON.stringify(step)}\n`)
        .join(""),
    );
  const writeMember = (member: Record<string, unknown>) =>
    write(
      "mock-session-1",
      "swarm",
      "members.json",
      JSON.stringify({
        members: { author: { conversation_id: "worker-1", role: "worker", ...member } },
      }),
    );
  yield* write(
    "mock-session-1",
    "subagents",
    "worker-1.json",
    JSON.stringify({
      conversationId: "worker-1",
      subagentDescriptor: { typeName: "self", role: "Swarm Worker (author)" },
      state: "SUBAGENT_STATE_ALIVE",
    }),
  );
  yield* write(
    "worker-1",
    "messages",
    "launch.json",
    JSON.stringify({
      sender: "mock-session-1",
      content: "Write",
      sourceMetadata: {
        tool: {
          conversationId: "mock-session-1",
          toolCall: {
            id: "call_swarm_author",
            name: "swarm",
            argumentsJson: JSON.stringify({ action: "add", name: "author", brief: "Write" }),
          },
        },
      },
    }),
  );
  return { profile, writeTranscript, writeMember };
});

describe("AntigravityAdapterV2 work after the prompt ends", () => {
  // agy sets `IsDaemon` on a command it does not wait for. When it exits, the agent replies
  // with no prompt open.
  it.effect("continues in one run when a finished daemon wakes the agent", () =>
    Effect.gen(function* () {
      const { command, usage, offers, send, startTurn, throughTerminal, requestPermission } =
        yield* openSessionWithRunningCommand({ IsDaemon: true, WaitMsBeforeAsync: 500 });
      yield* startTurn(1, false);
      const promptTerminal = (yield* throughTerminal).at(-1);
      assert.equal(promptTerminal?.type === "turn.terminal" && promptTerminal.status, "completed");

      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      assert.lengthOf(offers, 1, "the finished daemon must wake the thread");
      // The agent can ask before the app has started the continuation run.
      const followUp = { toolCallId: "call_analyze", kind: "execute", title: "node analyze.mjs" };
      const permission = yield* requestPermission(
        {
          sessionId: "mock-session-1",
          toolCall: { ...followUp, status: "pending" },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        },
        { requestId: "permission-1", method: "session/request_permission" },
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* startTurn(2, true);
      assert.deepEqual(yield* Fiber.join(permission), {
        outcome: { outcome: "selected", optionId: "allow" },
      });

      // The model took 6.7 s to answer the finished command; the run must outlast that silence.
      yield* TestClock.adjust("10 seconds");
      yield* send({ sessionUpdate: "tool_call", ...followUp, status: "completed" });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Here is the chart." },
      });
      yield* TestClock.adjust("10 seconds");
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const continued = yield* throughTerminal;
      const continuedTerminal = continued.at(-1);
      assert.equal(
        continuedTerminal?.type === "turn.terminal" && continuedTerminal.status,
        "completed",
      );
      assert.isTrue(
        continued.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.runId === RunId.make("run-antigravity-wake-2"),
        ),
        "the reply belongs to the continuation run",
      );
      const finished = continued.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.equal(finished?.type === "turn_item.updated" && finished.turnItem.status, "completed");
      assert.lengthOf(offers, 1, "one wake is one run");
    }).pipe(Effect.provide(layerSession)),
  );

  // Frames as agy 1.5.11 sent them for `run_command` with `WaitMsBeforeAsync`: the prompt returns
  // end_turn while the command runs, and the agent replies when the command finishes.
  it.effect("keeps the run open while a command the agent waits for still runs", () =>
    Effect.gen(function* () {
      const { command, usage, offers, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      // Progress keeps a command past the post-settle hold bound, which counts silence only.
      for (const minute of [10, 20, 30]) {
        yield* TestClock.adjust("10 minutes");
        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "in_progress",
          rawOutput: { output: `fetched ${minute} pages` },
        });
      }
      yield* TestClock.adjust("10 minutes");
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      yield* TestClock.adjust("10 seconds");
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Here is the chart." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const run = yield* until((event) => event.type === "turn.terminal");
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.include(JSON.stringify(run), "Here is the chart.", "the reply is part of the run");
      assert.lengthOf(offers, 0, "the open run needs no continuation");
    }).pipe(Effect.provide(layerSession)),
  );

  // A command whose terminal update never arrives would hold the run in Working forever with
  // an empty pending list and a finished reply above Stop.
  it.effect("settles a silent background command after the post-settle hold timeout", () =>
    Effect.gen(function* () {
      const { session, command, offers, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      const prompt = yield* throughPromptSettled;

      // A running tool keeps the inactivity watchdog re-armed, so 20 silent minutes do not
      // settle this run on their own.
      yield* TestClock.adjust("20 minutes");
      yield* TestClock.adjust("11 minutes");
      const run = yield* until((event) => event.type === "turn.terminal");
      const terminal = run.at(-1);
      assert.equal(
        terminal?.type === "turn.terminal" && terminal.status,
        "completed",
        "the bounded hold finalizes the turn instead of leaving it running forever",
      );
      assert.equal(terminal?.type === "turn.terminal" && terminal.failure, null);
      assert.lengthOf(offers, 0, "a silent command produces no wake on its own");
      const commandItem = [...prompt, ...run].findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.isTrue(
        commandItem?.type === "turn_item.updated" && commandItem.turnItem.status === "running",
        "the command still runs in agy; its own exit settles the row",
      );
      assert.isFalse(
        yield* session.hasPendingBackgroundWork!,
        "an exit that may never come must not pin the session",
      );
      assert.isTrue(yield* session.hasRunningDetachedCommand!);
    }).pipe(Effect.provide(layerSession)),
  );

  /** One settled run whose silent commands outlived the hold. */
  const openHoldExpired = Effect.fn("openHoldExpired")(function* (
    initialToolCalls?: ReadonlyArray<EffectAcpSchema.SessionUpdate>,
  ) {
    const agy = yield* openSessionWithRunningCommand(
      { WaitMsBeforeAsync: 10000 },
      undefined,
      undefined,
      initialToolCalls === undefined ? undefined : { initialToolCalls },
    );
    yield* agy.startTurn(1, false);
    yield* agy.throughPromptSettled;
    yield* TestClock.adjust("31 minutes");
    const terminal = (yield* agy.throughTerminal).at(-1);
    const firstTurnId = terminal?.type === "turn.terminal" ? terminal.providerTurnId : undefined;
    const startSecondTurn = Effect.gen(function* () {
      yield* agy.startTurn(2, false).pipe(Effect.forkScoped);
      const started = (yield* agy.until((event) => event.type === "provider_turn.updated")).at(-1);
      yield* agy.secondPromptSent;
      return started?.type === "provider_turn.updated" ? started.providerTurn.id : undefined;
    });
    const exited = {
      sessionUpdate: "tool_call_update",
      ...agy.command,
      status: "completed",
      rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
    } as const;
    /** The command rows sent since the last read, as `run:id:status`. */
    const rows = Effect.gen(function* () {
      yield* TestClock.adjust("1 millis");
      return (yield* Queue.clear(agy.events)).flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "command_execution"
          ? [
              `${event.turnItem.runId?.split("-").at(-1)}:${event.turnItem.nativeItemRef?.nativeId}:${event.turnItem.status}`,
            ]
          : [],
      );
    });
    return { ...agy, exited, rows, firstTurnId: firstTurnId!, startSecondTurn };
  });

  it.effect("reports a command that exits after its hold expired once, on its own row", () =>
    Effect.gen(function* () {
      const agy = yield* openHoldExpired();
      yield* agy.send(agy.exited);
      assert.deepEqual(yield* agy.rows, ["1:call_fetch:completed"]);
      assert.isFalse(yield* agy.session.hasRunningDetachedCommand!);
      yield* agy.send(agy.exited);
      yield* agy.rows;
      assert.lengthOf(agy.offers, 1, "one exit is one wake");

      yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* agy.startTurn(2, true);
      // The model answers after the short finalize debounce.
      yield* TestClock.adjust("10 seconds");
      yield* agy.send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Here is the chart." },
      });
      yield* agy.send(agy.usage);
      yield* TestClock.adjust("3 seconds");
      const wake = yield* agy.throughTerminal;
      assert.include(JSON.stringify(wake), "Here is the chart.", "the reply is part of the wake");
      assert.isFalse(
        wake.some(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "command_execution",
        ),
        "the wake must not list the command again",
      );
      assert.lengthOf(agy.offers, 1);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps a late exit off the turn that runs when it arrives", () =>
    Effect.gen(function* () {
      const agy = yield* openHoldExpired();
      yield* agy.startSecondTurn;
      yield* agy.send(agy.exited);
      assert.deepEqual(yield* agy.rows, ["1:call_fetch:completed"]);
      assert.lengthOf(agy.offers, 0, "the running turn hears about the exit");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each(["Stop", "a later turn's Stop", "agent exit"] as const)(
    "ends the row of a command that never reports back on %s",
    (ending) =>
      Effect.gen(function* () {
        const agy = yield* openHoldExpired();
        const stop = (providerTurnId: typeof agy.firstTurnId) =>
          agy.session.interruptTurn({
            providerThread: agy.providerThread,
            providerTurnId,
            requestRuntimeRestart: true,
          });
        if (ending === "Stop") {
          yield* stop(agy.firstTurnId);
        } else if (ending === "a later turn's Stop") {
          const stopping = yield* stop((yield* agy.startSecondTurn)!).pipe(
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* agy.releaseSteer;
          yield* Fiber.join(stopping);
        } else {
          yield* agy.runtimeDies;
        }
        assert.deepEqual(yield* agy.rows, [
          `1:call_fetch:${ending === "agent exit" ? "failed" : "interrupted"}`,
        ]);
        assert.isFalse(yield* agy.session.hasRunningDetachedCommand!);
        yield* agy.send(agy.exited);
        assert.deepEqual(yield* agy.rows, [], "a report after the end changes nothing");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps a silent scheduled wake in its run past the command hold bound", () =>
    Effect.gen(function* () {
      const { usage, offers, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          initialToolCalls: [
            {
              sessionUpdate: "tool_call",
              toolCallId: "call_schedule",
              kind: "other",
              title: "Run schedule",
              status: "in_progress",
              rawInput: { DurationSeconds: 3600, Prompt: "Continue the task" },
            },
          ],
        });
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      yield* TestClock.adjust("61 minutes");
      yield* send({
        sessionUpdate: "tool_call_update",
        toolCallId: "call_schedule",
        status: "completed",
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Picked the task back up." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const run = yield* until((event) => event.type === "turn.terminal");
      assert.include(
        JSON.stringify(run),
        "Picked the task back up.",
        "the wake reply stays in the run",
      );
      assert.lengthOf(offers, 0);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps an unanswered question open past the command hold bound", () =>
    Effect.gen(function* () {
      const { command, usage, send, startTurn, until, throughPromptSettled, requestPermission } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      const question = yield* requestPermission(
        {
          sessionId: "mock-session-1",
          toolCall: { toolCallId: "interaction_1", kind: "other", title: "Which port?" },
          options: [
            { optionId: "3000", name: "3000", kind: "allow_once" },
            { optionId: "8080", name: "8080", kind: "allow_once" },
          ],
        },
        { requestId: "question-1", method: "session/request_permission" },
      ).pipe(Effect.forkScoped({ startImmediately: true }));
      yield* TestClock.adjust("31 minutes");
      yield* Fiber.interrupt(question);
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Here is the chart." },
      });
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      const run = yield* until((event) => event.type === "turn.terminal");
      assert.include(JSON.stringify(run), "Here is the chart.", "the question kept the run open");
    }).pipe(Effect.provide(layerSession)),
  );

  // Command 2 finishes during reply 1; agy dequeues command 2 after reply 1's usage_update and
  // needs >3 s before streaming reply 2. Wait for reply 2 (bounded by the 2-minute quiet limit),
  // but still finalize at 3 s when both commands were batched into reply 1.
  it.effect.each([
    { case: "separate second wake", batched: false, stalls: false },
    { case: "batched into one wake reply", batched: true, stalls: false },
    { case: "stalled second wake hits quiet limit", batched: false, stalls: true },
  ])(
    "handles two parallel background commands finishing 500 ms apart ($case)",
    ({ batched, stalls }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-race-" });
        const generated = (kind: string) =>
          path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            kind,
          );
        const writeFile = (directory: string, name: string, body: string) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(Effect.andThen(fileSystem.writeFileString(path.join(directory, name), body)));
        const cmd1 = {
          toolCallId: "call_gates",
          kind: "execute",
          title: "bin/gates back",
          rawInput: { CommandLine: "bin/gates back", WaitMsBeforeAsync: 10000 },
        } as const;
        const cmd2 = {
          toolCallId: "call_tests",
          kind: "execute",
          title: "bin/session test",
          rawInput: { CommandLine: "bin/session test", WaitMsBeforeAsync: 10000 },
        } as const;
        const { usage, offers, scheduledFinalizes, send, startTurn, until, throughPromptSettled } =
          yield* openSessionWithRunningCommand({}, undefined, undefined, {
            profileDirectory: profile,
            initialToolCalls: [
              { sessionUpdate: "tool_call", ...cmd1, status: "in_progress" },
              { sessionUpdate: "tool_call", ...cmd2, status: "in_progress" },
            ],
          });
        yield* startTurn(1, false);
        yield* throughPromptSettled;

        // Command 1 finishes and wakes the model.
        yield* writeFile(
          generated("messages"),
          "msg-1.json",
          JSON.stringify({
            id: "msg-1",
            priority: "MESSAGE_PRIORITY_HIGH",
            sender: "mock-session-1/task-1",
          }),
        );
        yield* writeFile(generated("messages"), "read.json", JSON.stringify({ "msg-1": true }));
        yield* writeFile(
          generated("logs"),
          "transcript.jsonl",
          `${JSON.stringify({ step_index: 1, type: "SYSTEM_MESSAGE", status: "DONE", content: "priority=MESSAGE_PRIORITY_HIGH task-1" })}\n`,
        );
        yield* send({
          sessionUpdate: "tool_call_update",
          ...cmd1,
          status: "completed",
          rawOutput: { output: "ok larastan", exit_code: 0 },
        });

        // 500 ms later, command 2 also finishes while reply 1 is still in flight.
        yield* TestClock.adjust("500 millis");
        yield* writeFile(
          generated("messages"),
          "msg-2.json",
          JSON.stringify({
            id: "msg-2",
            priority: "MESSAGE_PRIORITY_HIGH",
            sender: "mock-session-1/task-2",
          }),
        );
        yield* send({
          sessionUpdate: "tool_call_update",
          ...cmd2,
          status: "completed",
          rawOutput: { output: "34 passed", exit_code: 0 },
        });
        assert.equal((yield* Queue.takeAll(scheduledFinalizes)).at(-1), "2 minutes");

        // Reply 1 streams and ends with usage_update #1.
        yield* TestClock.adjust("8 seconds");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text: batched ? "gates and tests both passed." : "gates passed; waiting for tests.",
          },
        });
        assert.equal((yield* Queue.takeAll(scheduledFinalizes)).at(-1), "2 minutes");
        yield* writeFile(
          generated("messages"),
          "read.json",
          JSON.stringify({ "msg-1": true, "msg-2": true }),
        );
        yield* writeFile(
          generated("logs"),
          "transcript.jsonl",
          (batched
            ? [
                JSON.stringify({
                  step_index: 1,
                  type: "SYSTEM_MESSAGE",
                  status: "DONE",
                  content: "priority=MESSAGE_PRIORITY_HIGH task-1 + task-2",
                }),
                JSON.stringify({
                  step_index: 2,
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  content: "gates and tests both passed.",
                }),
              ]
            : [
                JSON.stringify({
                  step_index: 1,
                  type: "SYSTEM_MESSAGE",
                  status: "DONE",
                  content: "priority=MESSAGE_PRIORITY_HIGH task-1",
                }),
                JSON.stringify({
                  step_index: 2,
                  type: "PLANNER_RESPONSE",
                  status: "DONE",
                  content: "gates passed; waiting for tests.",
                }),
                JSON.stringify({
                  step_index: 3,
                  type: "SYSTEM_MESSAGE",
                  status: "DONE",
                  content: "priority=MESSAGE_PRIORITY_HIGH task-2",
                }),
              ]
          ).join("\n") + "\n",
        );
        yield* send(usage);
        assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");

        // Advance past the 3-second debounce.
        yield* TestClock.adjust("3 seconds");
        if (batched) {
          const run = yield* until((event) => event.type === "turn.terminal");
          const terminal = run.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
          assert.include(JSON.stringify(run), "gates and tests both passed.");
          assert.lengthOf(offers, 0);
          return;
        }

        // Pending wake for command 2 must extend into the 2-minute quiet window before finalizing.
        assert.equal(yield* Queue.take(scheduledFinalizes), "2 minutes");
        if (stalls) {
          yield* TestClock.adjust("2 minutes");
          const run = yield* until((event) => event.type === "turn.terminal");
          const terminal = run.at(-1);
          assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
          assert.lengthOf(offers, 0);
          return;
        }

        // Reply 2 arrives 6 seconds later (9 seconds after usage_update #1).
        yield* TestClock.adjust("6 seconds");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "All 34 tests passed." },
        });
        assert.equal((yield* Queue.takeAll(scheduledFinalizes)).at(-1), "2 minutes");
        yield* writeFile(
          generated("logs"),
          "transcript.jsonl",
          [
            JSON.stringify({
              step_index: 1,
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: "priority=MESSAGE_PRIORITY_HIGH task-1",
            }),
            JSON.stringify({
              step_index: 2,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              content: "gates passed; waiting for tests.",
            }),
            JSON.stringify({
              step_index: 3,
              type: "SYSTEM_MESSAGE",
              status: "DONE",
              content: "priority=MESSAGE_PRIORITY_HIGH task-2",
            }),
            JSON.stringify({
              step_index: 4,
              type: "PLANNER_RESPONSE",
              status: "DONE",
              content: "All 34 tests passed.",
            }),
          ].join("\n") + "\n",
        );
        yield* send(usage);
        assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");
        yield* TestClock.adjust("3 seconds");

        const run = yield* until((event) => event.type === "turn.terminal");
        const terminal = run.at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        assert.include(
          JSON.stringify(run),
          "All 34 tests passed.",
          "reply 2 must stay in the same run",
        );
        assert.lengthOf(offers, 0, "the open run needs no continuation");
      }).pipe(Effect.provide(layerSession)),
  );

  // A background command can finish while the initial prompt's final reply is still in flight,
  // so the tool is already `completed` when session/prompt returns end_turn while its wake sits
  // unread in the inbox.
  it.effect(
    "keeps the run open when a background command finishes before end_turn with an unread wake",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-pre-settle-" });
        const generated = (kind: string) =>
          path.join(
            profile,
            "antigravity-acp",
            "brain",
            "mock-session-1",
            ".system_generated",
            kind,
          );
        const writeFile = (directory: string, name: string, body: string) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(Effect.andThen(fileSystem.writeFileString(path.join(directory, name), body)));
        const cmd = {
          toolCallId: "call_mix",
          kind: "execute",
          title: "python3 voice.py mix",
          rawInput: { CommandLine: "python3 voice.py mix", WaitMsBeforeAsync: 10000 },
        } as const;
        yield* writeFile(
          generated("messages"),
          "msg-1.json",
          JSON.stringify({
            id: "msg-1",
            priority: "MESSAGE_PRIORITY_HIGH",
            sender: "mock-session-1/task-1",
          }),
        );
        const { usage, offers, scheduledFinalizes, send, startTurn, until, throughPromptSettled } =
          yield* openSessionWithRunningCommand({}, undefined, undefined, {
            profileDirectory: profile,
            initialToolCalls: [
              { sessionUpdate: "tool_call", ...cmd, status: "in_progress" },
              {
                sessionUpdate: "tool_call_update",
                ...cmd,
                status: "completed",
                rawOutput: { output: "mixed.mp4", exit_code: 0 },
              },
            ],
          });
        yield* startTurn(1, false);
        yield* throughPromptSettled;
        assert.equal(yield* Queue.take(scheduledFinalizes), "2 minutes");

        yield* TestClock.adjust("9 seconds");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Mix finished." },
        });
        assert.equal(yield* Queue.take(scheduledFinalizes), "2 minutes");
        yield* writeFile(generated("messages"), "read.json", JSON.stringify({ "msg-1": true }));
        yield* writeFile(
          generated("logs"),
          "transcript.jsonl",
          `${JSON.stringify({ step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: "Mix finished." })}\n`,
        );
        yield* send(usage);
        assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");
        yield* TestClock.adjust("3 seconds");

        const run = yield* until((event) => event.type === "turn.terminal");
        const terminal = run.at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
        assert.include(JSON.stringify(run), "Mix finished.");
        assert.lengthOf(offers, 0);
      }).pipe(Effect.provide(layerSession)),
  );

  // agy names its background commands `<session>/task-<n>`; the agent passes that to
  // t3_background_wait, which must not fail since the adapter already holds the run open.
  it.effect("accepts t3_background_wait for a command it already tracks", () =>
    Effect.gen(function* () {
      const { session, providerThread, startTurn, throughPromptSettled } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      yield* throughPromptSettled;
      const taskIds = ["mock-session-1/task-2"];
      assert.isDefined(session.awaitBackgroundTasks, "t3_background_wait must not be unsupported");
      const result = yield* session.awaitBackgroundTasks!({
        providerThread,
        taskIds,
        awaited: true,
      });
      assert.deepEqual(result.matched, taskIds);
    }).pipe(Effect.provide(layerSession)),
  );

  // `waiting=false` lets the run end while the command keeps running, as with a daemon.
  it.effect("ends the run when t3_background_wait releases a running command", () =>
    Effect.gen(function* () {
      const { session, providerThread, command, offers, send, startTurn, ...run } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      const beforeRelease = yield* run.throughPromptSettled;
      const originalCommandItem = beforeRelease.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.isDefined(originalCommandItem);
      const taskIds = ["mock-session-1/task-2"];
      const released = yield* session.awaitBackgroundTasks!({
        providerThread,
        taskIds,
        awaited: false,
      });
      assert.deepEqual(released.matched, taskIds);
      yield* TestClock.adjust("5 seconds");
      const settledEvents = yield* run.throughTerminal;
      const terminal = settledEvents.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.equal(run.cancels(), 0, "releasing a running command must not cancel it");
      const itemAtSettle = [...beforeRelease, ...settledEvents].findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.equal(
        itemAtSettle?.type === "turn_item.updated" && itemAtSettle.turnItem.status,
        "running",
        "releasing a running command must not mark its tool row completed before it finishes",
      );

      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      const completedUpdate = (yield* run.until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId &&
          event.turnItem.status === "completed",
      )).at(-1);
      assert.equal(
        completedUpdate?.type === "turn_item.updated" && completedUpdate.turnItem.id,
        originalCommandItem?.type === "turn_item.updated" && originalCommandItem.turnItem.id,
        "eventual completion must update the released command's original row",
      );
      assert.include(JSON.stringify(completedUpdate), "Command exited with code 0.");
      assert.lengthOf(offers, 1, "the released command still wakes the thread when it ends");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("wakes the thread when a released command ends while its run finalizes", () =>
    Effect.gen(function* () {
      const finalizeGate = {
        reached: yield* Deferred.make<void>(),
        release: yield* Deferred.make<void>(),
      };
      const { session, providerThread, command, offers, send, startTurn, ...run } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 }, undefined, undefined, {
          finalizeGate,
        });
      yield* startTurn(1, false);
      yield* run.throughPromptSettled;
      yield* session.awaitBackgroundTasks!({
        providerThread,
        taskIds: ["mock-session-1/task-2"],
        awaited: false,
      });
      yield* TestClock.adjust("5 seconds");
      yield* Deferred.await(finalizeGate.reached);
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      yield* Deferred.succeed(finalizeGate.release, undefined);
      yield* run.throughTerminal;
      assert.lengthOf(offers, 1, "a completion during finalization still wakes the thread");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("fails a released command's row when its agent exits", () =>
    Effect.gen(function* () {
      const { session, providerThread, command, startTurn, ...run } =
        yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
      yield* startTurn(1, false);
      yield* run.throughPromptSettled;
      yield* session.awaitBackgroundTasks!({
        providerThread,
        taskIds: ["mock-session-1/task-2"],
        awaited: false,
      });
      yield* TestClock.adjust("5 seconds");
      yield* run.throughTerminal;
      yield* run.runtimeDies;
      yield* run.until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId &&
          event.turnItem.status === "failed",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  // agy 1.5.11 reads a prompt sent mid-turn as a steer: it answers the running prompt end_turn
  // and goes on under the new one. session/cancel would end its running commands and subagents.
  it.effect("steers a running prompt with the next one and leaves its work running", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand({}, undefined, {
        agentVersion: "1.5.11",
        holdsFirstPrompt: true,
      });
      const { session, providerThread, command, usage, send, startTurn, until } = opened;
      assert.isTrue(session.providerSession.capabilities.turns.supportsActiveSteering);
      yield* startTurn(1, false);
      const started = yield* until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      const providerTurnId = started.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: "call_artist",
        kind: "other",
        title: "Run invoke_subagent",
        status: "completed",
        rawInput: { Role: "Artist", Prompt: "Paint the scooter" },
      });

      yield* session.steerTurn({
        threadId: ThreadId.make("thread-antigravity-wake"),
        runId: RunId.make("run-antigravity-wake-1"),
        providerThread,
        providerTurnId,
        message: {
          messageId: MessageId.make("message-antigravity-steer"),
          text: "Use opus subagents from now on",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.equal(opened.cancels(), 0, "a steer must not cancel the agent's work");
      assert.lengthOf(opened.prompts, 2);
      assert.deepEqual(opened.prompts[1]!.prompt, [
        { type: "text", text: "Use opus subagents from now on" },
      ]);
      assert.isTrue(
        yield* Deferred.isDone(opened.prompts[0]!.released!),
        "the steered prompt frees the runtime for the steer",
      );
      // The steered prompt has answered end_turn; the turn must outlast the finalize debounce.
      yield* TestClock.adjust("10 seconds");

      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Switching to opus subagents." },
      });
      yield* send(usage);
      yield* opened.releaseSteer;
      const run = [...started, ...(yield* until((event) => event.type === "turn.terminal"))];
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.include(JSON.stringify(run), "Switching to opus subagents.");
      const finished = run.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
      );
      assert.equal(finished?.type === "turn_item.updated" && finished.turnItem.status, "completed");
      const subagentStatuses = run.flatMap((event) =>
        event.type === "subagent.updated" ? [event.subagent.status] : [],
      );
      assert.notInclude(subagentStatuses, "interrupted");
      assert.equal(subagentStatuses.at(-1), "idle");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    { label: "steers alone preserve the inactivity deadline", providerProgress: false },
    {
      label: "provider progress after a steer extends the inactivity deadline",
      providerProgress: true,
    },
  ])("$label", ({ providerProgress }) =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand(
        {},
        undefined,
        { agentVersion: "1.5.11", holdsFirstPrompt: true },
        { initialToolCalls: [] },
      );
      yield* opened.startTurn(1, false);
      const began = yield* opened.until(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
      );
      const running = began.find((event) => event.type === "provider_turn.updated");
      if (running === undefined) throw new Error("Missing provider turn");
      const terminal = yield* opened.throughTerminal.pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      const steer = (id: string) =>
        opened.session.steerTurn({
          threadId: opened.threadId,
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread: opened.providerThread,
          providerTurnId: running.providerTurn.id,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make(id),
            text: "Are you still working?",
            attachments: [],
          },
        });

      yield* TestClock.adjust("13 minutes");
      yield* steer("first-check-in");
      yield* TestClock.adjust("1 minute");
      yield* steer("second-check-in");
      assert.lengthOf(opened.prompts, 3);
      if (providerProgress) {
        yield* opened.send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Still working." },
        });
      }

      yield* TestClock.adjust("59999 millis");
      assert.isUndefined(terminal.pollUnsafe());
      yield* TestClock.adjust("1 millis");
      if (providerProgress) {
        assert.isUndefined(terminal.pollUnsafe());
        yield* TestClock.adjust("14 minutes");
      }
      assert.isDefined(terminal.pollUnsafe(), "the silent turn should retire at its deadline");
      const failed = (yield* Fiber.join(terminal)).at(-1);
      assert.equal(failed?.type === "turn.terminal" && failed.status, "failed");
      assert.include(failed?.type === "turn.terminal" && failed.failure?.message, "15 minutes");

      yield* opened.releaseSteer;
      yield* opened.startTurn(2, false);
      const next = (yield* opened.throughTerminal).at(-1);
      assert.equal(next?.type === "turn.terminal" && next.status, "completed");
    }).pipe(Effect.provide(layerSession)),
  );

  /** A steer waits to go out one minute before the silent turn times out. */
  const steerBeforeDeadline = Effect.gen(function* () {
    const steerDispatchGate = {
      reached: yield* Deferred.make<void>(),
      release: yield* Deferred.make<void>(),
    };
    const opened = yield* openSessionWithRunningCommand(
      {},
      undefined,
      { agentVersion: "1.5.11", holdsFirstPrompt: true },
      { initialToolCalls: [], steerDispatchGate },
    );
    yield* opened.startTurn(1, false);
    const began = yield* opened.until(
      (event) => event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
    );
    const running = began.find((event) => event.type === "provider_turn.updated");
    if (running === undefined) throw new Error("Missing provider turn");
    const terminal = yield* opened.throughTerminal.pipe(
      Effect.forkScoped({ startImmediately: true }),
    );

    yield* TestClock.adjust("14 minutes");
    const steer = yield* opened.session
      .steerTurn({
        threadId: opened.threadId,
        runId: RunId.make("run-antigravity-wake-1"),
        providerThread: opened.providerThread,
        providerTurnId: running.providerTurn.id,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("check-in-before-deadline"),
          text: "Are you still working?",
          attachments: [],
        },
      })
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.await(steerDispatchGate.reached);
    return {
      opened,
      steer,
      terminal,
      release: steerDispatchGate.release,
      providerTurnId: running.providerTurn.id,
    };
  });

  // regression: the steer failed instead of being declined, so the server dropped the message
  it.effect("declines a steer that has yet to dispatch when the silent turn times out", () =>
    Effect.gen(function* () {
      const { steer, terminal, opened } = yield* steerBeforeDeadline;

      yield* TestClock.adjust("1 minute");
      assert.isDefined(terminal.pollUnsafe());
      const failed = (yield* Fiber.join(terminal)).at(-1);
      assert.equal(failed?.type === "turn.terminal" && failed.status, "failed");
      assert.isDefined(steer.pollUnsafe(), "a steer awaiting dispatch should end with the turn");
      const declined = yield* Fiber.join(steer).pipe(Effect.flip);
      assert.equal(declined._tag, "ProviderAdapterSteerDeclinedError");
      // The server resends the declined message, so this prompt must not go out as well.
      assert.isFalse(opened.prompts.at(-1)?.claimSend?.());
      assert.equal(opened.sentSteers(), 0);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("neither sends nor hands back a steer still waiting to go out at Stop", () =>
    Effect.gen(function* () {
      const { opened, steer, terminal, release, providerTurnId } = yield* steerBeforeDeadline;
      const stop = yield* opened.session
        .interruptTurn({
          providerThread: opened.providerThread,
          providerTurnId,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* opened.cancelled;
      // The steer's turn to go out comes after the cancel. The clock stands still, so Stop
      // cannot end by giving up.
      yield* Deferred.succeed(release, undefined);
      const stopped = yield* Fiber.join(steer).pipe(Effect.flip);
      assert.equal(opened.sentSteers(), 0);
      assert.notEqual(stopped._tag, "ProviderAdapterSteerDeclinedError");
      yield* Fiber.join(stop);
      const ended = (yield* Fiber.join(terminal)).at(-1);
      assert.equal(ended?.type === "turn.terminal" && ended.status, "interrupted");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("counts a steer as taken when it went out just before the turn ended", () =>
    Effect.gen(function* () {
      const { opened, steer, terminal } = yield* steerBeforeDeadline;
      assert.isTrue(opened.prompts.at(-1)?.claimSend?.());
      yield* TestClock.adjust("1 minute");
      const failed = (yield* Fiber.join(terminal)).at(-1);
      assert.equal(failed?.type === "turn.terminal" && failed.status, "failed");
      yield* Fiber.join(steer);
    }).pipe(Effect.provide(layerSession)),
  );

  // A wake run has no prompt of its own, yet agy can keep working in it for minutes.
  it.effect("steers a continuation run that keeps working after its wake", () =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand(
        { IsDaemon: true, WaitMsBeforeAsync: 500 },
        undefined,
        { agentVersion: "1.5.11", holdsFirstPrompt: false },
      );
      const { session, providerThread, command, offers, send, startTurn, until, throughTerminal } =
        opened;
      yield* startTurn(1, false);
      yield* throughTerminal;
      yield* send({
        sessionUpdate: "tool_call_update",
        ...command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      assert.lengthOf(offers, 1, "the finished daemon must wake the thread");
      yield* offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* startTurn(2, true);
      const followUp = { toolCallId: "call_build", kind: "execute", title: "vp run build" };
      yield* send({ sessionUpdate: "tool_call", ...followUp, status: "in_progress" });
      const continued = yield* until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === followUp.toolCallId,
      );
      const providerTurnId = continued.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;

      const steer = yield* session
        .steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-2"),
          providerThread,
          providerTurnId,
          message: {
            messageId: MessageId.make("message-antigravity-steer"),
            text: "Skip the build",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        })
        .pipe(Effect.exit);
      assert.isTrue(
        Exit.isSuccess(steer),
        `a working wake run must accept a steer: ${String(Exit.isFailure(steer) && steer.cause)}`,
      );
      assert.equal(opened.cancels(), 0, "a steer must not cancel the agent's work");
      assert.lengthOf(opened.prompts, 2);
      assert.deepEqual(opened.prompts[1]!.prompt, [{ type: "text", text: "Skip the build" }]);

      yield* send({ sessionUpdate: "tool_call_update", ...followUp, status: "completed" });
      yield* TestClock.adjust("16 minutes");
      const silent = yield* until((event) => event.type === "turn.terminal");
      const terminal = silent.at(-1);
      assert.equal(
        terminal?.type === "turn.terminal" && terminal.status,
        "failed",
        "a silent steer prompt must still hit the inactivity timeout",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("steers a run held open by a detached subagent without stopping it", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-kids-" });
      const records = (conversationId: string, kind: string) =>
        path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
      const write = (directory: string, name: string, value: unknown) =>
        fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
            ),
          );
      yield* write(records("mock-session-1", "subagents"), "child-1.json", {});
      yield* write(records("child-1", "messages"), "launch.json", {
        sender: "mock-session-1",
        sourceMetadata: { tool: { toolCall: { id: "call_research", name: "invoke_subagent" } } },
      });
      const opened = yield* openSessionWithRunningCommand({}, profile, {
        agentVersion: "1.5.11",
        holdsFirstPrompt: false,
      });
      const { session, providerThread, usage, send, startTurn, until, throughPromptSettled } =
        opened;
      yield* startTurn(1, false);
      const prompt = yield* throughPromptSettled;
      const providerTurnId = prompt.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      yield* TestClock.adjust("10 minutes");

      yield* session.steerTurn({
        threadId: ThreadId.make("thread-antigravity-wake"),
        runId: RunId.make("run-antigravity-wake-1"),
        providerThread,
        providerTurnId,
        message: {
          messageId: MessageId.make("message-antigravity-steer"),
          text: "Also check the footnotes",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.equal(opened.cancels(), 0, "a steer must not cancel the agent's subagents");
      assert.lengthOf(opened.prompts, 2);
      yield* write(records("mock-session-1", "messages"), "report.json", { sender: "child-1" });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "I'll have the footnotes checked too." },
      });
      yield* send(usage);
      yield* opened.releaseSteer;
      const run = [...prompt, ...(yield* until((event) => event.type === "turn.terminal"))];
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.include(JSON.stringify(run), "I'll have the footnotes checked too.");
      const subagentStatuses = run.flatMap((event) =>
        event.type === "subagent.updated" ? [event.subagent.status] : [],
      );
      assert.notInclude(subagentStatuses, "interrupted");
      assert.equal(subagentStatuses.at(-1), "idle");
    }).pipe(Effect.provide(layerSession)),
  );

  // agy answers a steered prompt only when the next one arrives, so a steered turn can stay open
  // for hours; a child that reported meanwhile must not keep showing as running.
  it.effect("idles a detached subagent that reports while a steered prompt is still open", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-kids-" });
      const records = (conversationId: string, kind: string) =>
        path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
      const write = (directory: string, name: string, value: unknown) =>
        fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
            ),
          );
      yield* write(records("mock-session-1", "subagents"), "child-1.json", {});
      yield* write(records("child-1", "messages"), "launch.json", {
        sender: "mock-session-1",
        sourceMetadata: { tool: { toolCall: { id: "call_research", name: "invoke_subagent" } } },
      });
      const opened = yield* openSessionWithRunningCommand({}, profile, {
        agentVersion: "1.5.11",
        holdsFirstPrompt: false,
      });
      const { session, providerThread, usage, send, startTurn, until, throughPromptSettled } =
        opened;
      yield* startTurn(1, false);
      const prompt = yield* throughPromptSettled;
      const providerTurnId = prompt.flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      const launched = prompt.findLast((event) => event.type === "subagent.updated");
      assert.equal(launched?.type === "subagent.updated" && launched.subagent.status, "running");
      yield* TestClock.adjust("10 minutes");

      yield* session.steerTurn({
        threadId: ThreadId.make("thread-antigravity-wake"),
        runId: RunId.make("run-antigravity-wake-1"),
        providerThread,
        providerTurnId,
        message: {
          messageId: MessageId.make("message-antigravity-steer"),
          text: "Also check the footnotes",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });
      assert.lengthOf(opened.prompts, 2);
      yield* write(records("mock-session-1", "messages"), "report.json", { sender: "child-1" });
      yield* write(records("mock-session-1", "subagents"), "child-1.json", {
        state: "SUBAGENT_STATE_KILLED",
      });
      yield* send(usage);
      // Events stay ordered, so an idle the usage update caused arrives before this reply.
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Checking the footnotes now." },
      });
      const midTurn = yield* until((event) =>
        JSON.stringify(event).includes("Checking the footnotes now."),
      );
      assert.include(
        midTurn.flatMap((event) =>
          event.type === "subagent.updated" ? [event.subagent.status] : [],
        ),
        "idle",
        "a reported, killed subagent must leave running before the steered prompt settles",
      );
      yield* opened.releaseSteer;
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: a stalled prompt's blank answer counted as a completed turn
  it.effect.each([
    { label: "fails a stalled blank reply", afterT3Tool: false },
    { label: "completes a stalled blank reply after a T3 tool", afterT3Tool: true },
  ])("$label", ({ afterT3Tool }) =>
    Effect.gen(function* () {
      const opened = yield* openSessionWithRunningCommand(
        {},
        undefined,
        { agentVersion: "1.6.5", holdsFirstPrompt: true },
        {
          initialToolCalls: afterT3Tool
            ? [
                {
                  sessionUpdate: "tool_call",
                  toolCallId: "t3-tool",
                  kind: "other",
                  title: "Run mcp_t3-code_watch_pull_request",
                  status: "completed",
                  rawInput: { ServerName: "t3-code", ToolName: "watch_pull_request" },
                },
              ]
            : [],
          hasPendingReply: () => Effect.succeed(false),
          flavorOverrides: {
            unsettledReplyVerifyGrace: "10 seconds",
            watchPromptOutcome: () =>
              Effect.succeed(() =>
                Effect.succeed({
                  blankReply: true,
                  failure: makeProviderFailure({
                    class: "provider_error",
                    message: "No answer.",
                    retryable: true,
                  }),
                  threadDisposition: "reusable",
                } as const),
              ),
          },
        },
      );
      yield* opened.startTurn(1, false);
      yield* opened.until(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
      );
      const terminal = yield* opened.throughTerminal.pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      // The last update of the prompt schedules the check.
      yield* opened.send(opened.usage);
      yield* TestClock.adjust("10 seconds");
      const ended = (yield* Fiber.join(terminal)).at(-1);
      assert.equal(
        ended?.type === "turn.terminal" && ended.status,
        afterT3Tool ? "completed" : "failed",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  // Step order recorded from agy 1.6.5: a steer becomes user input only once agy takes it.
  it.effect.each([
    { label: "keeps a launch notice unread through the old step's own tool call", read: false },
    { label: "reports a launch notice answered in one reply after a tool", read: true },
  ])("$label", ({ read }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profileDirectory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-notice-",
      });
      const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
      yield* fileSystem.makeDirectory(conversations, { recursive: true });
      const appendStep = (type: number, payload: string) => {
        const database = new NodeSqlite.DatabaseSync(path.join(conversations, "mock-session-1.db"));
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, step_payload BLOB)",
          );
          database
            .prepare("INSERT INTO steps (step_type, status, step_payload) VALUES (?, 3, ?)")
            .run(type, Buffer.from(payload));
        } finally {
          database.close();
        }
      };
      appendStep(14, "prompt 1");
      const reply = (text: string) =>
        ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }) as const;
      const agy = yield* openSessionWithRunningCommand(
        {},
        undefined,
        { agentVersion: "1.6.5", holdsFirstPrompt: true },
        {
          profileDirectory,
          initialToolCalls: [reply("Running the tests.")],
          skipInitialReply: true,
          skipInitialUsage: true,
          hasPendingReply: () => Effect.succeed(false),
        },
      );
      assert.isTrue(agy.session.reportsSteerAcceptance);
      const notice = "The thread you launched ended.";
      const messageId = MessageId.make("launch-completed");
      yield* agy.startTurn(1, false);
      const seen = yield* agy.until(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
      );
      const running = seen.find((event) => event.type === "provider_turn.updated");
      if (running === undefined) throw new Error("Missing provider turn");
      const providerTurnId = running.providerTurn.id;
      const tool = (status: "in_progress" | "completed") =>
        ({
          sessionUpdate: status === "completed" ? "tool_call_update" : "tool_call",
          toolCallId: "call_tests",
          kind: "execute",
          title: "vp test",
          status,
          rawInput: { CommandLine: "vp test" },
        }) as const;
      const steer = agy.session.steerTurn({
        threadId: agy.threadId,
        runId: RunId.make("run-antigravity-wake-1"),
        providerThread: agy.providerThread,
        providerTurnId,
        requeuedIfUnread: true,
        message: {
          createdBy: "agent",
          creationSource: "server",
          messageId,
          text: notice,
          attachments: [],
        },
      });

      if (!read) yield* steer;
      appendStep(15, "Running the tests.");
      yield* agy.send(agy.usage);
      yield* agy.send(tool("in_progress"));
      seen.push(
        ...(yield* agy.until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "call_tests",
        )),
      );
      if (read) {
        yield* steer;
        yield* agy.send(tool("completed"));
        appendStep(14, notice);
        appendStep(15, "The launched thread is done.");
        yield* agy.send(reply("The launched thread is done."));
        yield* agy.send(agy.usage);
        // Reported while the turn runs, not only when it settles.
        seen.push(
          ...(yield* agy.until(
            (event) => event.type === "steer.updated" && event.status === "completed",
          )),
        );
        yield* agy.releaseSteer;
      } else {
        const stop = yield* agy.session
          .interruptTurn({
            providerThread: agy.providerThread,
            providerTurnId,
            requestRuntimeRestart: true,
          })
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* agy.releaseSteer;
        yield* Fiber.join(stop);
      }
      seen.push(...(yield* agy.until((event) => event.type === "turn.terminal")));
      assert.deepEqual(
        seen.flatMap((event) =>
          event.type === "steer.updated" ? [[event.messageId, event.status] as const] : [],
        ),
        read ? [[messageId, "completed"]] : [],
      );
    }).pipe(Effect.provide(layerSession)),
  );

  describe("deferred mid-turn prompt steers", () => {
    const steerEvents = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
      events.flatMap((event) =>
        event.type === "steer.updated"
          ? [[event.messageId, event.status, event.atPromptStart ?? false] as const]
          : [],
      );

    const finalAssistantTexts = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
      events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "assistant_message" &&
        event.turnItem.phase === "final_answer"
          ? [event.turnItem.text]
          : [],
      );

    const makeSteerMessage = (id: string, text: string) => ({
      messageId: MessageId.make(id),
      text,
      attachments: [],
      createdBy: "user" as const,
      creationSource: "web" as const,
    });

    const layerIngest = (() => {
      const database = SqlitePersistence.layerMemory;
      const stores = Layer.merge(
        EventStore.layer,
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
      ).pipe(Layer.provide(database));
      const eventSink = EventSink.layer.pipe(Layer.provide(Layer.mergeAll(stores, database)));
      const git = GitVcsDriver.layer.pipe(
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "agy-steer-ingest-" })),
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      );
      const instances = Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({
        getInstance: () => Effect.undefined,
      });
      return Layer.mergeAll(
        layerSession,
        database,
        stores,
        eventSink,
        ThreadCommandExecutor.layer,
        git,
        instances,
        ProviderEventIngestor.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              instances,
              stores,
              eventSink,
              IdAllocator.layer,
              ThreadCommandExecutor.layer,
              git,
            ),
          ),
        ),
      );
    })();

    it.effect(
      "orders a mid-reasoning steer after the first final reply in persisted projections",
      () =>
        Effect.gen(function* () {
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            { initialToolCalls: [], skipInitialReply: true, skipInitialUsage: true },
          );
          const { session, providerThread, usage, send, startTurn, until } = opened;
          const threadId = ThreadId.make("thread-antigravity-wake");
          const runId = RunId.make("run-antigravity-wake-1");
          const steerId = MessageId.make("message-antigravity-mid-reasoning-steer");

          yield* startTurn(1, false);
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Reasoning about prompt 1." },
          });
          const beforeSteer = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = beforeSteer.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId,
            runId,
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Also check the second case"),
          });
          // Even a short reply starting with "I'll fix" is a real answer when ended by usage_update,
          // and stays final_answer even when the follow-up reply is more than twice its length.
          const firstAnswer = "I'll fix this in the next release. For now, restart the server.";
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: firstAnswer },
          });
          yield* send(usage);
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Checking the second case." },
          });
          const secondAnswer =
            "The second case also looks good after checking the handler, projection store, and ordering invariants across both replies in detail.";
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: secondAnswer },
          });
          yield* send(usage);
          yield* opened.releaseSteer;
          const afterSteer = yield* until((event) => event.type === "turn.terminal");

          assert.deepEqual(steerEvents(afterSteer), [
            [steerId, "pending", false],
            [steerId, "completed", true],
          ]);

          // Replay the real adapter stream through ProviderEventIngestor + ProjectionStore.
          const now = yield* DateTime.now;
          const eventSink = yield* EventSink.EventSinkV2;
          const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
          const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
          const idAllocator = yield* IdAllocator.IdAllocatorV2;
          const providerSessionId = ProviderSessionId.make("provider-session-antigravity-wake");
          const instanceId = ProviderInstanceId.make("antigravity-wake-test");
          yield* eventSink.write({
            events: [
              {
                id: yield* idAllocator.allocate.event({ threadId }),
                type: "thread.created",
                threadId,
                occurredAt: now,
                payload: {
                  createdBy: "user",
                  creationSource: "web",
                  id: threadId,
                  projectId: ProjectId.make("project-antigravity-wake"),
                  title: "Antigravity wake",
                  providerInstanceId: instanceId,
                  modelSelection: { instanceId, model: "gemini-test-low" },
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  branch: null,
                  worktreePath: null,
                  branchPullRequest: null,
                  activeOrderKey: null,
                  activeProviderThreadId: providerThread.id,
                  lineage: {
                    parentThreadId: null,
                    relationshipToParent: null,
                    rootThreadId: threadId,
                  },
                  forkedFrom: null,
                  createdAt: now,
                  updatedAt: now,
                  archivedAt: null,
                  settledOverride: null,
                  settledAt: null,
                  lastVisitedAt: null,
                  deletedAt: null,
                },
              },
            ],
          });
          const ingest = (event: ProviderAdapter.ProviderAdapterV2Event) =>
            ingestor.ingestNormalized({
              providerSessionId,
              providerInstanceId: instanceId,
              threadId,
              event,
            });
          for (const event of beforeSteer) yield* ingest(event);
          // Orchestrator persists the steer user_message as completed at submission time.
          const steerItem: OrchestrationV2TurnItem = {
            id: idAllocator.derive.userTurnItem({ messageId: steerId }),
            threadId,
            runId,
            nodeId: null,
            providerThreadId: providerThread.id,
            providerTurnId,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 0,
            status: "completed",
            title: null,
            startedAt: now,
            completedAt: now,
            updatedAt: now,
            type: "user_message",
            createdBy: "user",
            creationSource: "web",
            messageId: steerId,
            inputIntent: "steer",
            text: "Also check the second case",
            attachments: [],
          };
          yield* ingest({
            type: "turn_item.updated",
            driver: ProviderDriverKind.make("antigravity"),
            turnItem: steerItem,
          });
          for (const event of afterSteer) yield* ingest(event);

          const snapshot = yield* projectionStore.getThreadSnapshot(threadId);
          const items = [...snapshot.projection.turnItems].sort(
            (left, right) => left.ordinal - right.ordinal,
          );
          const firstReplyItem = items.find(
            (item) => item.type === "assistant_message" && item.text === firstAnswer,
          );
          const persistedSteer = items.find(
            (item) => item.type === "user_message" && item.messageId === steerId,
          );
          const secondReplyItem = items.find(
            (item) => item.type === "assistant_message" && item.text === secondAnswer,
          );
          assert.isDefined(firstReplyItem);
          assert.isDefined(persistedSteer);
          assert.isDefined(secondReplyItem);
          assert.equal(
            firstReplyItem?.type === "assistant_message" && firstReplyItem.phase,
            "final_answer",
          );
          assert.equal(persistedSteer?.status, "completed");
          assert.isBelow(firstReplyItem!.ordinal, persistedSteer!.ordinal);
          assert.isBelow(persistedSteer!.ordinal, secondReplyItem!.ordinal);
        }).pipe(Effect.provide(layerIngest)),
    );

    // agy keeps the steered prompt open while it waits on a background command, then the
    // wakeup runs a tool before its summary. The answer to the steer must still stay visible.
    it.effect("keeps the answer to a steer final when the wakeup runs a tool before replying", () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          { initialToolCalls: [], skipInitialReply: true, skipInitialUsage: true },
        );
        const { session, providerThread, usage, send, startTurn, until } = opened;
        const steerId = MessageId.make("message-antigravity-wait-steer");

        yield* startTurn(1, false);
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "I'll report when the job finishes." },
        });
        yield* send(usage);
        const beforeSteer = yield* until(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
        );
        const providerTurnId = beforeSteer.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;

        yield* session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: makeSteerMessage(steerId, "Which config does the job read?"),
        });
        const steerAnswer = "It reads config/prod.yaml, falling back to config/default.yaml.";
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: steerAnswer },
        });
        yield* send(usage);
        // A background subagent's approved tool call must not reopen the finished reply.
        yield* opened.requestPermission(
          {
            sessionId: "mock-session-1",
            toolCall: {
              toolCallId: "11111111-1111-4111-8111-111111111111:call_read",
              kind: "read",
              title: "Read config.yaml",
              status: "pending",
            },
            options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
          },
          { requestId: "permission-child", method: "session/request_permission" },
        );
        // A second steer while the prompt is still open must not mistake the first answer
        // for unfinished work, or its own answer would be taken for a pre-steer reply.
        const secondSteerId = MessageId.make("message-antigravity-wait-steer-2");
        yield* session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: makeSteerMessage(secondSteerId, "And which port does it use?"),
        });
        const secondSteerAnswer = "It listens on port 8080.";
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: secondSteerAnswer },
        });
        yield* send(usage);
        // The background job finishes: the wakeup reads its log before summarizing.
        yield* send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "The job finished; checking its log." },
        });
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_log_tail",
          kind: "execute",
          title: "tail -n 20 job.log",
          status: "completed",
          rawInput: { CommandLine: "tail -n 20 job.log" },
          rawOutput: { output: "done", exit_code: 0 },
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The job finished cleanly." },
        });
        yield* send(usage);
        yield* opened.releaseSteer;
        const run = yield* until((event) => event.type === "turn.terminal");

        const finals = finalAssistantTexts([...beforeSteer, ...run]);
        assert.include(finals, steerAnswer);
        assert.include(finals, secondSteerAnswer);
        assert.deepStrictEqual(
          steerEvents(run).filter(([messageId]) => messageId === secondSteerId),
          [],
        );
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect("keeps a long reply final when a background wakeup runs tools before replying", () =>
      Effect.gen(function* () {
        const usage = { sessionUpdate: "usage_update", used: 9000, size: 1048576 } as const;
        const encode = {
          toolCallId: "call_encode",
          kind: "execute",
          title: "node encode.mjs",
          rawInput: { CommandLine: "node encode.mjs" },
        } as const;
        const text = (value: string) =>
          ({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: value },
          }) as const;
        const check = (toolCallId: string, command: string) =>
          ({
            sessionUpdate: "tool_call",
            toolCallId,
            kind: "execute",
            title: command,
            status: "completed",
            rawInput: { CommandLine: command },
            rawOutput: { output: "ok", exit_code: 0 },
          }) as const;
        const narration = `The log has the encode's result. ${"Reading it and its size tells whether every frame was written. ".repeat(3)}`;
        const analysis = `## Codec tradeoffs\n\n${"AV1 keeps screen text sharp at the lowest bitrate. ".repeat(12)}`;
        const agy = yield* openSessionWithRunningCommand({}, undefined, undefined, {
          skipInitialReply: true,
          skipInitialUsage: true,
          initialToolCalls: [
            { sessionUpdate: "tool_call", ...encode, status: "in_progress" },
            text(analysis),
            usage,
            // agy reports a model step's usage before that step's tool calls.
            usage,
            check("call_ls", "ls -la"),
            check("call_ps", "ps -ef"),
            text("The encode is still running."),
            usage,
            {
              sessionUpdate: "tool_call_update",
              ...encode,
              status: "completed",
              rawOutput: { output: "done", exit_code: 0 },
            },
            text(narration),
            usage,
            check("call_cat", "cat encode.log"),
            check("call_stat", "stat encode.log"),
            text("The encode finished with no errors."),
            usage,
          ],
        });
        yield* agy.startTurn(1, false);

        const finals = finalAssistantTexts(yield* agy.throughTerminal);
        assert.include(finals, analysis);
        assert.notInclude(finals, narration);
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect("marks a steer read at the next model step when no assistant text preceded it", () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          { initialToolCalls: [], skipInitialReply: true, skipInitialUsage: true },
        );
        const { session, providerThread, usage, send, startTurn, until } = opened;
        const steerId = MessageId.make("message-antigravity-tool-only-steer");
        const tool = (toolCallId: string, status: "in_progress" | "completed") =>
          ({
            sessionUpdate: status === "in_progress" ? "tool_call" : "tool_call_update",
            toolCallId,
            kind: "execute",
            title: `run ${toolCallId}`,
            status,
            rawInput: { CommandLine: `run ${toolCallId}` },
          }) as const;

        yield* startTurn(1, false);
        // A tool-only step: agy runs a command without any visible assistant text.
        yield* send(tool("call_step_1", "in_progress"));
        const beforeSteer = yield* until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type !== "user_message",
        );
        const providerTurnId = beforeSteer.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;

        yield* session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: makeSteerMessage(steerId, "Also run the integration suite"),
        });
        yield* send(tool("call_step_1", "completed"));
        yield* send(usage);
        // The next model step acts on the steer, still without assistant text.
        yield* send(tool("call_step_2", "in_progress"));
        yield* send(tool("call_step_2", "completed"));
        yield* send(usage);
        yield* send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Checking the integration suite output." },
        });
        const midTurn = yield* until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );

        // agy read the steer at the step boundary; it must not stay pending until turn end,
        // or a turn that then fails (e.g. a usage limit) requeues and replays it.
        assert.deepEqual(
          steerEvents([...beforeSteer, ...midTurn]).filter(([id]) => id === steerId),
          [
            [steerId, "pending", false],
            [steerId, "completed", true],
          ],
        );

        yield* opened.releaseSteer;
        yield* until((event) => event.type === "turn.terminal");
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect("completes a steered turn whose steer prompt stays open", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-open-steer-" });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fs.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");
        writeAntigravityStep(databasePath, 0, { type: 14, text: "prompt 1" });
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          {
            profileDirectory: profile,
            initialToolCalls: [
              {
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: "Reading the prompt." },
              },
            ],
            skipInitialReply: true,
            skipInitialUsage: true,
            hasPendingReply: () => Effect.succeed(false),
          },
        );
        const { session, providerThread, usage, send, startTurn, until } = opened;
        const steerId = MessageId.make("message-antigravity-open-steer");
        yield* startTurn(1, false);
        const started = yield* until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );
        const providerTurnId = started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        yield* session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: makeSteerMessage(steerId, "Keep it brief"),
        });
        writeAntigravityStep(databasePath, 1, { type: 14, text: "Keep it brief" });
        writeAntigravityStep(databasePath, 2, { type: 15, text: "Brief answer." });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Brief answer." },
        });
        yield* send(usage);
        // The steer's session/prompt never settles; the native log proves the turn is over.
        const terminal = yield* until((event) => event.type === "turn.terminal").pipe(
          Effect.forkScoped,
        );
        yield* TestClock.adjust("10 seconds");
        const run = yield* Fiber.join(terminal);
        const ended = run.at(-1);
        assert.equal(ended?.type === "turn.terminal" && ended.status, "completed");
        assert.deepEqual(steerEvents(run), [
          [steerId, "pending", false],
          [steerId, "completed", false],
        ]);
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect.each([
      { label: "requeues a steer the agent had not reached when it exits", stepEnds: false },
      { label: "never resends a steer the agent may have read when it exits", stepEnds: true },
    ])("$label", ({ stepEnds }) =>
      Effect.gen(function* () {
        const exits = yield* Deferred.make<void>();
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          {
            initialToolCalls: [],
            skipInitialReply: true,
            skipInitialUsage: true,
            onSteerPrompt: () =>
              Deferred.await(exits).pipe(
                Effect.andThen(
                  Effect.fail(
                    new EffectAcpErrors.AcpTransportError({
                      detail: "agent exited",
                      cause: "exit",
                    }),
                  ),
                ),
              ),
          },
        );
        const { session, providerThread, usage, send, startTurn, until } = opened;
        const steerId = MessageId.make("message-antigravity-exit-steer");
        yield* startTurn(1, false);
        yield* send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Checking the files." },
        });
        const started = yield* until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );
        const providerTurnId = started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        yield* session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: makeSteerMessage(steerId, "Also check tests"),
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Both files look good." },
        });
        if (stepEnds) yield* send(usage);
        yield* Deferred.succeed(exits, undefined);
        const run = yield* until((event) => event.type === "turn.terminal");
        const ended = run.at(-1);
        assert.equal(ended?.type === "turn.terminal" && ended.status, "failed");
        const steers = run.flatMap((event) =>
          event.type === "steer.updated" ? [[event.status, event.unconfirmed === true]] : [],
        );
        assert.deepEqual(
          steers,
          stepEnds
            ? [
                ["pending", false],
                ["cancelled", true],
              ]
            : [["pending", false]],
        );
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect("declines a steer while the agent waits for an answer", () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          { initialToolCalls: [], skipInitialReply: true, skipInitialUsage: true },
        );
        const { session, providerThread, send, startTurn, until } = opened;
        yield* startTurn(1, false);
        yield* send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Which branch?" },
        });
        const started = yield* until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );
        const providerTurnId = started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;
        yield* opened
          .requestPermission(
            {
              ...permissionRequest("interaction_1", [
                { optionId: "main", name: "main", kind: "allow_once" },
              ]),
              sessionId: "mock-session-1",
            },
            { requestId: "permission-question", method: "session/request_permission" },
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* until((event) => event.type === "runtime_request.updated");
        const error = yield* session
          .steerTurn({
            threadId: ThreadId.make("thread-antigravity-wake"),
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage("message-antigravity-question-steer", "Also check tests"),
          })
          .pipe(Effect.flip);
        assert.equal(error._tag, "ProviderAdapterSteerDeclinedError");
        assert.lengthOf(opened.prompts, 1);
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect("does not anchor on pre-tool progress narration cleared by a tool call", () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          { initialToolCalls: [], skipInitialReply: true, skipInitialUsage: true },
        );
        const { session, providerThread, usage, send, startTurn, until } = opened;
        const steerId = MessageId.make("message-antigravity-narration-steer");

        yield* startTurn(1, false);
        yield* send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Checking the files." },
        });
        const started = yield* until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );
        const providerTurnId = started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;

        yield* session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: makeSteerMessage(steerId, "Also check tests"),
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The first file looks correct. Checking the second." },
        });
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_read_second",
          kind: "read",
          title: "Read second.ts",
          status: "in_progress",
        });
        yield* send(usage);
        yield* send({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_read_second",
          kind: "read",
          title: "Read second.ts",
          status: "completed",
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Both files look good." },
        });
        yield* send(usage);
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "All tests pass too." },
        });
        yield* send(usage);
        yield* opened.releaseSteer;
        const run = yield* until((event) => event.type === "turn.terminal");

        assert.deepEqual(steerEvents(run), [
          [steerId, "pending", false],
          [steerId, "completed", true],
        ]);
        assert.include(finalAssistantTexts(run), "Both files look good.");
        assert.notInclude(
          finalAssistantTexts(run),
          "The first file looks correct. Checking the second.",
        );
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect.each([
      {
        label: "settles an absorbed steer in place",
        pendingReplyAfterSettle: false,
        keepBackgroundWork: false,
      },
      {
        label: "preserves the boundary across prompt settlement when a reply is still pending",
        pendingReplyAfterSettle: true,
        keepBackgroundWork: false,
      },
      {
        label:
          "preserves the boundary when background work holds the turn and a steer reply is pending",
        pendingReplyAfterSettle: true,
        keepBackgroundWork: true,
      },
    ])("$label", ({ pendingReplyAfterSettle, keepBackgroundWork }) =>
      Effect.gen(function* () {
        let pendingReply = pendingReplyAfterSettle;
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          {
            ...(keepBackgroundWork ? {} : { initialToolCalls: [] }),
            skipInitialReply: true,
            skipInitialUsage: true,
            hasPendingReply: () => Effect.sync(() => pendingReply),
          },
        );
        const { session, providerThread, usage, send, startTurn, until } = opened;
        const steerId = MessageId.make("message-antigravity-settle-steer");

        yield* startTurn(1, false);
        yield* send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking." },
        });
        const started = yield* until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );
        const providerTurnId = started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;

        yield* session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: makeSteerMessage(steerId, "Keep it brief"),
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "First answer." },
        });
        yield* send(usage);
        yield* opened.releaseSteer;

        if (!pendingReplyAfterSettle) {
          const run = yield* until((event) => event.type === "turn.terminal");
          assert.deepEqual(steerEvents(run), [
            [steerId, "pending", false],
            [steerId, "completed", false],
          ]);
          return;
        }

        // Wait for prompt settlement to hold the turn open on pendingReply / background work.
        yield* Queue.take(opened.promptSettledWithBackgroundWork);
        pendingReply = false;
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Deferred steer reply." },
        });
        yield* send(usage);
        if (keepBackgroundWork) {
          yield* send({
            sessionUpdate: "tool_call_update",
            ...opened.command,
            status: "completed",
            rawOutput: { output: "ok", exit_code: 0 },
          });
          yield* send(usage);
        }
        yield* TestClock.adjust("5 seconds");
        const run = yield* until((event) => event.type === "turn.terminal");
        assert.deepEqual(steerEvents(run), [
          [steerId, "pending", false],
          [steerId, "completed", true],
        ]);
        assert.include(finalAssistantTexts(run), "First answer.");
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "closes an open finished prior reply before an immediate steer chunk even after a known tool update",
      () =>
        Effect.gen(function* () {
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            {
              onSteerPrompt: ({ send: emit }) =>
                emit({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Immediate steer reply." },
                }).pipe(Effect.as(undefined)),
            },
          );
          const { session, providerThread, usage, send, startTurn, until } = opened;

          yield* startTurn(1, false);
          const started = yield* until(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "assistant_message" &&
              event.turnItem.text === "I'll render once the fetch finishes.",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          // A progress update for an already-known tool after usage_update must not reopen replyOpen.
          yield* send({
            sessionUpdate: "tool_call_update",
            ...opened.command,
            status: "in_progress",
          });

          yield* session.steerTurn({
            threadId: ThreadId.make("thread-antigravity-wake"),
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage("message-antigravity-post-settle", "Follow up immediately"),
          });
          yield* send({
            sessionUpdate: "tool_call_update",
            ...opened.command,
            status: "completed",
            rawOutput: { output: "ok", exit_code: 0 },
          });
          yield* send(usage);
          yield* opened.releaseSteer;
          const run = yield* until((event) => event.type === "turn.terminal");

          assert.deepEqual(steerEvents(run), []);
          const finals = finalAssistantTexts(run);
          const completedAssistantTexts = run.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.status === "completed"
              ? [event.turnItem.text]
              : [],
          );
          assert.include(finals, "I'll render once the fetch finishes.");
          assert.include(completedAssistantTexts, "Immediate steer reply.");
          assert.isFalse(
            completedAssistantTexts.some(
              (text) =>
                text.includes("I'll render once the fetch finishes.") &&
                text.includes("Immediate steer reply."),
            ),
            "immediate steer reply must not merge into the previous assistant segment",
          );
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect("releases a deferred steer before a steer-side permission request", () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand(
          {},
          undefined,
          { agentVersion: "1.5.11", holdsFirstPrompt: true },
          {
            initialToolCalls: [],
            skipInitialReply: true,
            skipInitialUsage: true,
            runtimeMode: "approval-required",
          },
        );
        const { session, providerThread, usage, send, startTurn, until, requestPermission } =
          opened;
        const steerId = MessageId.make("message-antigravity-permission-steer");

        yield* startTurn(1, false);
        yield* send({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking." },
        });
        const started = yield* until(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
        );
        const providerTurnId = started.flatMap((event) =>
          event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
        )[0]!;

        yield* session.steerTurn({
          threadId: ThreadId.make("thread-antigravity-wake"),
          runId: RunId.make("run-antigravity-wake-1"),
          providerThread,
          providerTurnId,
          message: makeSteerMessage(steerId, "Run the build"),
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Original answer." },
        });
        yield* send(usage);

        // Steer's very first action is a permission request for a new tool call.
        const approvalFiber = yield* requestPermission(
          {
            sessionId: "mock-session-1",
            toolCall: {
              toolCallId: "call_steer_build",
              kind: "execute",
              title: "pnpm build",
              rawInput: { CommandLine: "pnpm build" },
            },
            options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
          },
          { requestId: "req-steer-build", method: "session/request_permission" },
        ).pipe(Effect.forkScoped({ startImmediately: true }));

        const throughApproval = yield* until(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
        );
        const steerCompletedIndex = throughApproval.findIndex(
          (event) =>
            event.type === "steer.updated" &&
            event.messageId === steerId &&
            event.status === "completed" &&
            event.atPromptStart === true,
        );
        const approvalIndex = throughApproval.findIndex(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
        );
        assert.isAtLeast(steerCompletedIndex, 0);
        assert.isBelow(steerCompletedIndex, approvalIndex);
        assert.include(finalAssistantTexts(throughApproval), "Original answer.");

        yield* Fiber.interrupt(approvalFiber);
        yield* send({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_steer_build",
          kind: "execute",
          title: "pnpm build",
          status: "completed",
          rawOutput: { output: "ok", exit_code: 0 },
        });
        yield* opened.releaseSteer;
        yield* until((event) => event.type === "turn.terminal");
      }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "reverts a prematurely released steer back to pending when a gated busy error arrives",
      () =>
        Effect.gen(function* () {
          const rejectBusy = yield* Deferred.make<void>();
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            {
              initialToolCalls: [],
              skipInitialReply: true,
              skipInitialUsage: true,
              onSteerPrompt: ({ attempt }) =>
                attempt === 1
                  ? Deferred.await(rejectBusy).pipe(
                      Effect.andThen(
                        Effect.fail(
                          new EffectAcpErrors.AcpRequestError({
                            method: "session/prompt",
                            code: -32000,
                            errorMessage: "Agent is already processing a prompt",
                          }),
                        ),
                      ),
                    )
                  : Effect.undefined,
            },
          );
          const { session, providerThread, usage, send, startTurn, until } = opened;
          const steer1 = MessageId.make("message-antigravity-gated-busy-1");
          const steer2 = MessageId.make("message-antigravity-gated-busy-2");

          yield* startTurn(1, false);
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Working on prompt 1." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId: ThreadId.make("thread-antigravity-wake"),
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steer1, "First gated busy steer"),
          });

          // Prompt 1 emits usage + continuation while steer 1's RPC is still in flight, then busy rejects.
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Prompt 1 part A." },
          });
          yield* send(usage);
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Prompt 1 part B." },
          });
          yield* Deferred.succeed(rejectBusy, undefined);

          // Steer 2 supersedes steer 1 before steer 1 retries.
          yield* session.steerTurn({
            threadId: ThreadId.make("thread-antigravity-wake"),
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steer2, "Second steer"),
          });
          yield* TestClock.adjust("1500 millis");
          yield* send(usage);
          yield* send({
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Reply to steer 2." },
          });
          yield* send(usage);
          yield* opened.releaseSteer;
          const run = yield* until((event) => event.type === "turn.terminal");

          const steer1Events = steerEvents(run).filter(([id]) => id === steer1);
          assert.equal(
            steer1Events.at(-1)?.[1],
            "pending",
            "a superseded steer whose in-flight RPC rejected busy must end pending for redelivery",
          );
        }).pipe(Effect.provide(layerSession)),
    );

    it.effect(
      "leaves a deferred steer pending on Stop so orchestration reports delivery unconfirmed",
      () =>
        Effect.gen(function* () {
          const opened = yield* openSessionWithRunningCommand(
            {},
            undefined,
            { agentVersion: "1.5.11", holdsFirstPrompt: true },
            { initialToolCalls: [], skipInitialReply: true, skipInitialUsage: true },
          );
          const { session, providerThread, send, startTurn, until } = opened;
          const steerId = MessageId.make("message-antigravity-stop-steer");

          yield* startTurn(1, false);
          yield* send({
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Thinking." },
          });
          const started = yield* until(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "reasoning",
          );
          const providerTurnId = started.flatMap((event) =>
            event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
          )[0]!;

          yield* session.steerTurn({
            threadId: ThreadId.make("thread-antigravity-wake"),
            runId: RunId.make("run-antigravity-wake-1"),
            providerThread,
            providerTurnId,
            message: makeSteerMessage(steerId, "Stop before reading this"),
          });
          const stop = yield* session
            .interruptTurn({
              providerThread,
              providerTurnId,
              requestRuntimeRestart: true,
            })
            .pipe(Effect.forkScoped({ startImmediately: true }));
          yield* opened.releaseSteer;
          yield* Fiber.join(stop);
          const run = yield* until((event) => event.type === "turn.terminal");
          assert.deepEqual(steerEvents(run), [[steerId, "pending", false]]);
        }).pipe(Effect.provide(layerSession)),
    );
  });

  // Files as agy 1.5.12 wrote them: the launch sits in the child's inbox, and the child's report
  // lands in the parent's inbox with no session update. Only the agent's own reply follows.
  it.effect("shares one launch lookup across running children adopted together, then polls", () =>
    Effect.gen(function* () {
      const children = ["call_a", "call_b"];
      const reads = yield* Queue.unbounded<string>();
      let batches = 0;
      const reader =
        (source: string): NonNullable<AcpAdapterV2Flavor["readSubagentTranscript"]> =>
        ({ nativeTaskId }) =>
          Queue.offer(reads, `${source}:${nativeTaskId}`).pipe(Effect.as({ entries: [] }));
      const agy = yield* openSessionWithRunningCommand({}, undefined, undefined, {
        initialToolCalls: [],
        flavorOverrides: {
          outlivingSubagentsAtWork: () =>
            Effect.succeed(
              children.map((id) => ({
                nativeTaskId: id,
                childSessionId: `session-${id}`,
                title: id,
                prompt: "Work",
                parked: false,
              })),
            ),
          subagentsOutlivingPrompt: () =>
            Effect.succeed({ atWork: children, parked: [], ended: [] }),
          readSubagentTranscript: reader("single"),
          makeSubagentTranscriptBatch: () => reader(`batch-${++batches}`),
        },
      });
      yield* agy.startTurn(1, false);
      const first = yield* Queue.takeN(reads, 2);
      const batch = first[0]!.split(":")[0];
      assert.match(batch!, /^batch-/);
      assert.sameMembers(
        first,
        children.map((id) => `${batch}:${id}`),
      );
      yield* TestClock.adjust("5 seconds");
      assert.sameMembers(
        yield* Queue.takeN(reads, 2),
        children.map((id) => `single:${id}`),
      );
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: a wake an earlier turn left unread held every later turn for two minutes
  it.effect("ends a turn at once when an unread inbox wake predates its prompt", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-orphan-" });
      const messages = path.join(
        profile,
        "antigravity-acp",
        "brain",
        "mock-session-1",
        ".system_generated",
        "messages",
      );
      yield* fileSystem.makeDirectory(messages, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(messages, "orphan.json"),
        JSON.stringify({
          id: "orphan",
          priority: "MESSAGE_PRIORITY_HIGH",
          sender: "mock-session-1/task-2297",
          timestamp: "1969-12-31T00:00:00.000Z",
        }),
      );
      const agy = yield* openSessionWithRunningCommand({}, undefined, undefined, {
        profileDirectory: profile,
        initialToolCalls: [],
      });
      yield* agy.startTurn(1, false);
      const outcome = yield* Effect.raceFirst(
        agy.throughTerminal.pipe(
          Effect.map((events) => {
            const terminal = events.at(-1);
            return terminal?.type === "turn.terminal" ? terminal.status : undefined;
          }),
        ),
        Queue.take(agy.scheduledFinalizes),
      );
      assert.equal(outcome, "completed");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    { reports: "after the prompt ends", duringPrompt: false },
    { reports: "while the prompt runs", duringPrompt: true },
  ])("keeps a detached subagent running until it reports $reports", ({ duringPrompt }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-kids-" });
      const records = (conversationId: string, kind: string) =>
        path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
      const write = (directory: string, name: string, value: unknown) =>
        fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
            ),
          );
      yield* write(records("mock-session-1", "subagents"), "child-1.json", {});
      yield* write(records("child-1", "messages"), "launch.json", {
        sender: "mock-session-1",
        sourceMetadata: { tool: { toolCall: { id: "call_research", name: "invoke_subagent" } } },
      });
      const report = write(records("mock-session-1", "messages"), "report.json", {
        sender: "child-1",
      });
      if (duringPrompt) yield* report;

      const { usage, offers, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, profile);
      yield* startTurn(1, false);
      const statuses = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
        events.flatMap((event) =>
          event.type === "subagent.updated" ? [event.subagent.status] : [],
        );
      const prompt = yield* throughPromptSettled;
      assert.equal(statuses(prompt).at(-1), duringPrompt ? "idle" : "running");
      if (!duringPrompt) {
        yield* TestClock.adjust("10 minutes");
        yield* report;
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The researcher found it." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
      }
      const run = yield* until((event) => event.type === "turn.terminal");
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      assert.equal(statuses([...prompt, ...run]).at(-1), "idle");
      assert.equal(
        JSON.stringify(run).includes("The researcher found it."),
        !duringPrompt,
        "the reply about the report is part of the run",
      );
      assert.lengthOf(offers, 0, "the open run needs no continuation");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "projects Antigravity subagent transcript thinking, typed tools, and assistant reply live and keeps them when Idle",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-subagent-live-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        const writeTranscript = (lines: ReadonlyArray<unknown>) => {
          const directory = records("child-1", "logs");
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(directory, "transcript.jsonl"),
                  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
                ),
              ),
            );
        };

        yield* writeJson(records("mock-session-1", "subagents"), "child-1.json", {
          conversationId: "child-1",
          subagentDescriptor: { role: "Codebase Researcher" },
        });
        yield* writeJson(records("child-1", "messages"), "launch.json", {
          sender: "mock-session-1",
          content: "Read README.md",
          sourceMetadata: {
            tool: { toolCall: { id: "call_research", name: "invoke_subagent" } },
          },
        });
        // While running, the child has written thinking, a completed read_file, an edit_file, and a running command.
        yield* writeTranscript([
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Read README.md" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-4-neon-high",
            thinking: "Checking README.md and applying the fix.",
            tool_calls: [
              { name: "read_file", args: { Path: '"/project/README.md"' } },
              {
                name: "edit_file",
                args: {
                  Path: '"/project/README.md"',
                  Target: '"old"',
                  Replacement: '"new"',
                },
              },
              {
                name: "run_command",
                args: { CommandLine: '"pnpm test"', toolSummary: '"Run tests"' },
              },
            ],
          },
          {
            step_index: 2,
            type: "GENERIC",
            status: "DONE",
            content: "Created At: 2026-11-26T02:00:00+01:00\n1: old line",
          },
          {
            step_index: 3,
            type: "GENERIC",
            status: "DONE",
            content: "Updated README.md",
          },
        ]);

        const { usage, send, startTurn, until, throughPromptSettled } =
          yield* openSessionWithRunningCommand({}, profile);
        yield* startTurn(1, false);
        const promptEvents = yield* throughPromptSettled;

        const childThread = promptEvents.find((event) => event.type === "app_thread.created");
        assert.isDefined(childThread);
        const childThreadId =
          childThread?.type === "app_thread.created" ? childThread.appThread.id : undefined;
        assert.isDefined(childThreadId);

        // Give the live transcript follower a poll tick while the subagent is still running.
        yield* TestClock.adjust("1 second");

        // Now the child completes its command, writes its final assistant reply, and reports back to parent.
        yield* writeTranscript([
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Read README.md" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            thinking: "Checking README.md and applying the fix.",
            tool_calls: [
              { name: "read_file", args: { Path: '"/project/README.md"' } },
              {
                name: "edit_file",
                args: {
                  Path: '"/project/README.md"',
                  Target: '"old"',
                  Replacement: '"new"',
                },
              },
              {
                name: "run_command",
                args: { CommandLine: '"pnpm test"', toolSummary: '"Run tests"' },
              },
            ],
          },
          {
            step_index: 2,
            type: "GENERIC",
            status: "DONE",
            content: "Created At: 2026-11-26T02:00:00+01:00\n1: old line",
          },
          {
            step_index: 3,
            type: "GENERIC",
            status: "DONE",
            content: "Updated README.md",
          },
          {
            step_index: 4,
            type: "GENERIC",
            status: "DONE",
            content: "All tests passed.",
          },
          {
            step_index: 5,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Updated README.md and verified all tests pass.",
          },
        ]);
        yield* writeJson(records("mock-session-1", "messages"), "report.json", {
          sender: "child-1",
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "The researcher finished." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
        const tailEvents = yield* until((event) => event.type === "turn.terminal");
        const allEvents = [...promptEvents, ...tailEvents];

        const childItemsById = new Map<
          string,
          Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn_item.updated" }>["turnItem"]
        >();
        for (const event of allEvents) {
          if (event.type === "turn_item.updated" && event.turnItem.threadId === childThreadId) {
            childItemsById.set(String(event.turnItem.id), event.turnItem);
          }
        }
        const childItems = [...childItemsById.values()].toSorted((a, b) => a.ordinal - b.ordinal);
        assert.deepEqual(
          childItems.map((item) => item.type),
          [
            "user_message",
            "reasoning",
            "dynamic_tool",
            "file_change",
            "command_execution",
            "assistant_message",
          ],
        );
        const reasoning = childItems[1];
        assert.equal(
          reasoning?.type === "reasoning" ? reasoning.text : null,
          "Checking README.md and applying the fix.",
        );
        const readItem = childItems[2];
        assert.equal(readItem?.type === "dynamic_tool" ? readItem.toolName : null, "Read");
        assert.equal(readItem?.type === "dynamic_tool" ? readItem.output : null, "1: old line");
        const fileChange = childItems[3];
        assert.equal(
          fileChange?.type === "file_change" ? fileChange.fileName : null,
          "/project/README.md",
        );
        assert.include(
          fileChange?.type === "file_change" ? (fileChange.diffStr ?? "") : "",
          "-old",
        );
        assert.include(
          fileChange?.type === "file_change" ? (fileChange.diffStr ?? "") : "",
          "+new",
        );
        const command = childItems[4];
        assert.equal(command?.type === "command_execution" ? command.input : null, "pnpm test");
        assert.equal(
          command?.type === "command_execution" ? command.output : null,
          "All tests passed.",
        );
        assert.equal(command?.status, "completed");
        const assistant = childItems[5];
        assert.equal(
          assistant?.type === "assistant_message" ? assistant.text : null,
          "Updated README.md and verified all tests pass.",
        );

        const lastSubagent = allEvents.findLast((event) => event.type === "subagent.updated");
        assert.equal(
          lastSubagent?.type === "subagent.updated" ? lastSubagent.subagent.status : null,
          "idle",
        );
        assert.equal(
          lastSubagent?.type === "subagent.updated" ? lastSubagent.subagent.result : null,
          "Updated README.md and verified all tests pass.",
        );
        // The child's transcript names its model while it still runs.
        assert.isTrue(
          allEvents.some(
            (event) =>
              event.type === "subagent.updated" &&
              event.subagent.status === "running" &&
              event.subagent.model === "gemini-4-neon-high",
          ),
        );
        assert.equal(
          lastSubagent?.type === "subagent.updated" ? lastSubagent.subagent.model : null,
          "gemini-4-neon-high",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "captures a subagent's closing assistant reply written shortly after send_message marks it Idle",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-subagent-trailing-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        const writeTranscript = (lines: ReadonlyArray<unknown>) => {
          const directory = records("child-1", "logs");
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(directory, "transcript.jsonl"),
                  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
                ),
              ),
            );
        };

        yield* writeJson(records("mock-session-1", "subagents"), "child-1.json", {
          conversationId: "child-1",
          subagentDescriptor: { role: "Rich Format Tester" },
        });
        yield* writeJson(records("child-1", "messages"), "launch.json", {
          sender: "mock-session-1",
          content: "Format a markdown summary",
          sourceMetadata: {
            tool: { toolCall: { id: "call_research", name: "invoke_subagent" } },
          },
        });
        const preReplySteps = [
          {
            step_index: 0,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content: "Format a markdown summary",
          },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            tool_calls: [{ name: "send_message", args: { Message: '"Done!"' } }],
          },
          { step_index: 2, type: "GENERIC", status: "DONE", content: "Message sent." },
        ];
        yield* writeTranscript(preReplySteps);
        yield* writeJson(records("mock-session-1", "messages"), "report.json", {
          sender: "child-1",
        });

        const { startTurn, until, throughPromptSettled, session, providerThread } =
          yield* openSessionWithRunningCommand({}, profile);
        const runKeepsIngesting = session.hasPendingBackgroundWorkForThread!(providerThread);
        yield* startTurn(1, false);
        const promptEvents = yield* throughPromptSettled;
        const childThread = promptEvents.find((event) => event.type === "app_thread.created");
        const childThreadId =
          childThread?.type === "app_thread.created" ? childThread.appThread.id : undefined;
        assert.isDefined(childThreadId);

        // Child became Idle as soon as report.json landed, before its closing PLANNER_RESPONSE flushed.
        const idleSubagent = promptEvents.findLast((event) => event.type === "subagent.updated");
        assert.equal(
          idleSubagent?.type === "subagent.updated" ? idleSubagent.subagent.status : null,
          "idle",
        );
        // The run reads this probe once the root ends; it must already hold the drain at Idle.
        assert.isTrue(yield* runKeepsIngesting);

        // Closing reply lands in transcript.jsonl after Idle.
        yield* writeTranscript([
          ...preReplySteps,
          {
            step_index: 3,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "## Summary\n\n| Check | Status |\n| --- | --- |\n| Diff | Passed |",
          },
        ]);
        yield* TestClock.adjust("2 seconds");
        const trailingEvents = yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === childThreadId &&
            event.turnItem.type === "assistant_message",
        );
        const assistantItem = trailingEvents.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === childThreadId &&
            event.turnItem.type === "assistant_message",
        );
        assert.equal(
          assistantItem?.type === "turn_item.updated" &&
            assistantItem.turnItem.type === "assistant_message"
            ? assistantItem.turnItem.text
            : null,
          "## Summary\n\n| Check | Status |\n| --- | --- |\n| Diff | Passed |",
        );
        // The drain ends with a subagent event, so the run re-checks and stops ingesting.
        let pending = true;
        for (let attempt = 0; attempt < 2 && pending; attempt += 1) {
          yield* until((event) => event.type === "subagent.updated");
          pending = yield* runKeepsIngesting;
        }
        assert.isFalse(pending);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "reactivates a parked swarm worker in a later turn, streams new transcript items without duplication, and settles back to idle",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-swarm-reactivate-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        const writeTranscript = (lines: ReadonlyArray<unknown>) => {
          const directory = records("worker-1", "logs");
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(directory, "transcript.jsonl"),
                  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
                ),
              ),
            );
        };
        const writeMembers = (wakeMode: "working" | "mentions", appliedModel?: string) =>
          writeJson(records("mock-session-1", "swarm"), "members.json", {
            title: "Swarm reactivation",
            members: {
              coordinator: {
                conversation_id: "mock-session-1",
                role: "coordinator",
                wake_mode: "mentions",
              },
              author: {
                conversation_id: "worker-1",
                role: "worker",
                phase: "RUNNING",
                wake_mode: wakeMode,
                applied_model: appliedModel,
              },
            },
          });

        yield* writeJson(records("mock-session-1", "subagents"), "worker-1.json", {
          conversationId: "worker-1",
          subagentDescriptor: { typeName: "self", role: "Swarm Worker (author)" },
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* writeJson(records("worker-1", "messages"), "launch.json", {
          sender: "mock-session-1",
          content: "Fix bug 1",
          sourceMetadata: {
            tool: {
              conversationId: "mock-session-1",
              toolCall: {
                id: "call_swarm_author",
                name: "swarm",
                argumentsJson: JSON.stringify({
                  action: "add",
                  name: "author",
                  brief: "Fix bug 1",
                }),
              },
            },
          },
        });
        const roundOneSteps = [
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Fix bug 1" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Round 1 completed.",
          },
        ];
        yield* writeTranscript(roundOneSteps);
        yield* writeMembers("working");

        const { usage, send, startTurn, until, throughPromptSettled, releaseSteer } =
          yield* openSessionWithRunningCommand({}, undefined, undefined, {
            profileDirectory: profile,
            initialToolCalls: [
              {
                sessionUpdate: "tool_call",
                toolCallId: "call_swarm_author",
                kind: "other",
                title: "Run swarm",
                status: "completed",
                rawInput: { action: "add", name: "author", brief: "Fix bug 1" },
                rawOutput: { conversation_id: "worker-1", name: "author" },
              },
            ],
          });

        yield* startTurn(1, false);
        const turn1Prompt = yield* throughPromptSettled;
        const childThread = turn1Prompt.find((event) => event.type === "app_thread.created");
        const childThreadId =
          childThread?.type === "app_thread.created" ? childThread.appThread.id : undefined;
        assert.isDefined(childThreadId);

        // Worker posts a board message (persisting its id in coordinator inbox) and parks.
        yield* writeJson(records("mock-session-1", "messages"), "board-1.json", {
          sender: "worker-1",
          content: "[swarm] new board message #1",
        });
        yield* writeMembers("mentions");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Round 1 summary." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
        const turn1Tail = yield* until((event) => event.type === "turn.terminal");
        const turn1LastSubagent = [...turn1Prompt, ...turn1Tail].findLast(
          (event) => event.type === "subagent.updated",
        );
        assert.equal(
          turn1LastSubagent?.type === "subagent.updated" ? turn1LastSubagent.subagent.status : null,
          "idle",
        );

        // Turn 2 wakes the existing parked worker via post_message; write Round 2 entries
        // before reactivation so the restarted follower reads them deterministically on first poll.
        yield* startTurn(2, false);
        // regression: a parked worker's row belongs to the ended run and has no follower
        yield* writeMembers("mentions", "gemini-test-switched");
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_swarm_model",
          kind: "other",
          title: "Run swarm",
          status: "completed",
          rawInput: { action: "model", name: "author", model: "gemini-test-switched" },
        });
        const switched = (yield* until(
          (event) =>
            event.type === "subagent.updated" && event.subagent.model === "gemini-test-switched",
        )).at(-1);
        if (switched?.type !== "subagent.updated") return assert.fail("no switched worker");
        assert.deepInclude(switched.subagent, { status: "idle", parked: true });
        assert.isTrue(switched.sessionScoped);
        yield* writeTranscript([
          ...roundOneSteps,
          {
            step_index: 2,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\n[Message] sender=mock-session-1 content=@author please run round 2\n</SYSTEM_MESSAGE>",
          },
          {
            step_index: 3,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Round 2 verified.",
          },
        ]);
        yield* writeMembers("working");
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_post_round2",
          kind: "other",
          title: "Run post_message",
          status: "completed",
          rawInput: { text: "@author please run round 2" },
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting on @author for round 2." },
        });
        const reactivatedEvents = yield* until((event) =>
          JSON.stringify(event).includes("Waiting on @author for round 2."),
        );
        const reactivated = reactivatedEvents.findLast(
          (event) => event.type === "subagent.updated",
        );
        assert.equal(
          reactivated?.type === "subagent.updated" ? reactivated.subagent.status : null,
          "running",
        );
        assert.equal(
          reactivated?.type === "subagent.updated" ? reactivated.subagent.runId : null,
          RunId.make("run-antigravity-wake-2"),
        );

        const isRound2Reply = (event: ProviderAdapter.ProviderAdapterV2Event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.threadId === childThreadId &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.text === "Round 2 verified.";
        const liveRound2Events = reactivatedEvents.some(isRound2Reply)
          ? []
          : yield* until(isRound2Reply);
        // Round 1 assistant message must NOT be re-emitted during Turn 2.
        const round1ReEmitted = [...reactivatedEvents, ...liveRound2Events].filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === childThreadId &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text === "Round 1 completed.",
        );
        assert.lengthOf(round1ReEmitted, 0);

        // An in-flight sibling `swarm add` (not yet written to members.json) must survive a
        // mid-turn coordination tool call without idling and still receive its childSessionId.
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_swarm_helper",
          kind: "other",
          title: "Run swarm",
          status: "in_progress",
          rawInput: { action: "add", name: "helper", brief: "Assist round 2" },
        });
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_post_midturn",
          kind: "other",
          title: "Run post_message",
          status: "completed",
          rawInput: { text: "Status update while @helper spawns" },
        });
        yield* send({
          sessionUpdate: "tool_call_update",
          toolCallId: "call_swarm_helper",
          status: "completed",
          rawOutput: { conversation_id: "worker-2", name: "helper" },
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Helper spawned." },
        });
        const helperEvents = yield* until((event) =>
          JSON.stringify(event).includes("Helper spawned."),
        );
        const helperUpdates = helperEvents.flatMap((event) =>
          event.type === "subagent.updated" &&
          event.subagent.nativeTaskRef?.nativeId === "call_swarm_helper"
            ? [event.subagent]
            : [],
        );
        assert.isAbove(
          helperUpdates.length,
          0,
          "expected subagent.updated events for the sibling swarm add",
        );
        assert.isFalse(
          helperUpdates.some((subagent) => subagent.status === "idle"),
          "an in-flight swarm add must not idle before its launch tool call completes",
        );
        assert.isString(
          helperUpdates.at(-1)?.providerThreadId,
          "completed sibling swarm add must still bind its childSessionId",
        );

        // Worker parks again and Turn 2 completes; worker must settle back to idle with Round 2 result.
        yield* writeMembers("mentions");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Round 2 summary." },
        });
        yield* send(usage);
        yield* releaseSteer;
        yield* TestClock.adjust("3 seconds");
        const turn2Tail = yield* until((event) => event.type === "turn.terminal");
        const finalSubagent = turn2Tail.findLast(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === "call_swarm_author",
        );
        assert.equal(
          finalSubagent?.type === "subagent.updated" ? finalSubagent.subagent.status : null,
          "idle",
        );
        assert.equal(
          finalSubagent?.type === "subagent.updated" ? finalSubagent.subagent.result : null,
          "Round 2 verified.",
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "stops a reactivated swarm worker transcript follower on Stop so late transcript lines never leak",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-swarm-stop-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        const writeTranscript = (lines: ReadonlyArray<unknown>) => {
          const directory = records("worker-1", "logs");
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(directory, "transcript.jsonl"),
                  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
                ),
              ),
            );
        };
        const writeMembers = (wakeMode: "working" | "mentions") =>
          writeJson(records("mock-session-1", "swarm"), "members.json", {
            title: "Swarm stop test",
            members: {
              coordinator: {
                conversation_id: "mock-session-1",
                role: "coordinator",
                wake_mode: "mentions",
              },
              author: {
                conversation_id: "worker-1",
                role: "worker",
                phase: "RUNNING",
                wake_mode: wakeMode,
              },
            },
          });

        yield* writeJson(records("mock-session-1", "subagents"), "worker-1.json", {
          conversationId: "worker-1",
          subagentDescriptor: { typeName: "self", role: "Swarm Worker (author)" },
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* writeJson(records("worker-1", "messages"), "launch.json", {
          sender: "mock-session-1",
          content: "Work",
          sourceMetadata: {
            tool: {
              conversationId: "mock-session-1",
              toolCall: {
                id: "call_swarm_author",
                name: "swarm",
                argumentsJson: JSON.stringify({ action: "add", name: "author", brief: "Work" }),
              },
            },
          },
        });
        const roundOneSteps = [
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Work" },
          { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", content: "Round 1." },
        ];
        yield* writeTranscript(roundOneSteps);
        yield* writeMembers("mentions");

        const { session, providerThread, events, send, startTurn, until, releaseSteer } =
          yield* openSessionWithRunningCommand({}, undefined, undefined, {
            profileDirectory: profile,
            initialToolCalls: [
              {
                sessionUpdate: "tool_call",
                toolCallId: "call_swarm_author",
                kind: "other",
                title: "Run swarm",
                status: "completed",
                rawInput: { action: "add", name: "author", brief: "Work" },
                rawOutput: { conversation_id: "worker-1", name: "author" },
              },
            ],
          });

        yield* startTurn(1, false);
        yield* TestClock.adjust("3 seconds");
        const turn1Events = yield* until((event) => event.type === "turn.terminal");
        const childThread = turn1Events.find((event) => event.type === "app_thread.created");
        const childThreadId =
          childThread?.type === "app_thread.created" ? childThread.appThread.id : undefined;
        assert.isDefined(childThreadId);

        // Turn 2 reactivates the worker.
        yield* startTurn(2, false);
        yield* writeMembers("working");
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_post_2",
          kind: "other",
          title: "Run post_message",
          status: "completed",
          rawInput: { text: "@author continue" },
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting on @author." },
        });
        const turn2Start = yield* until((event) =>
          JSON.stringify(event).includes("Waiting on @author."),
        );
        const turn2Row = turn2Start.find((event) => event.type === "provider_turn.updated");
        if (turn2Row?.type !== "provider_turn.updated") {
          return assert.fail("turn 2 must start");
        }
        const reactivated = turn2Start.findLast((event) => event.type === "subagent.updated");
        assert.equal(
          reactivated?.type === "subagent.updated" ? reactivated.subagent.status : null,
          "running",
        );

        // Stop Turn 2 and release the mock prompt so finalize completes.
        const interruptFiber = yield* session
          .interruptTurn({
            providerThread,
            providerTurnId: turn2Row.providerTurn.id,
            requestRuntimeRestart: true,
          })
          .pipe(Effect.forkScoped);
        yield* releaseSteer;
        yield* Fiber.join(interruptFiber);
        yield* until((event) => event.type === "turn.terminal");
        yield* Queue.clear(events);

        // Transcript writes after Stop must NOT emit late child items.
        yield* writeTranscript([
          ...roundOneSteps,
          { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", content: "Late leak." },
        ]);
        yield* TestClock.adjust("5 seconds");
        const leaked = yield* Queue.clear(events);
        assert.lengthOf(
          leaked.filter(
            (event) =>
              (event.type === "turn_item.updated" && event.turnItem.threadId === childThreadId) ||
              event.type === "subagent.updated",
          ),
          0,
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "adopts a parked worker, retries a cancelled wake and clears Waiting on a quiet kill",
    () =>
      Effect.gen(function* () {
        const { profile, writeTranscript, writeMember } = yield* makeSwarmWorkerProfile();
        yield* writeTranscript(["First."]);
        yield* writeMember({ wake_mode: "mentions" });

        // This session never saw the launch. Its post finishes before the worker wakes.
        const {
          session,
          startTurn,
          until,
          offers,
          offered,
          scheduledFinalizes,
          pollParkedSubagents,
        } = yield* openSessionWithRunningCommand({}, undefined, undefined, {
          profileDirectory: profile,
          initialToolCalls: [
            {
              sessionUpdate: "tool_call",
              toolCallId: "call_post",
              kind: "other",
              title: "Run post_message",
              status: "completed",
              rawInput: { text: "@author continue" },
            },
          ],
        });
        type Event = ProviderAdapter.ProviderAdapterV2Event;
        const lastSubagent = (events: ReadonlyArray<Event>) =>
          events
            .flatMap((event) => (event.type === "subagent.updated" ? [event.subagent] : []))
            .at(-1);
        const replies = (events: ReadonlyArray<Event>, text: string) =>
          events.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text === text
              ? [event.turnItem]
              : [],
          );
        const throughTerminal = until((event) => event.type === "turn.terminal");
        const takeOffer = Effect.fnUntraced(function* (count: number) {
          yield* pollParkedSubagents;
          yield* Queue.take(offered);
          assert.lengthOf(offers, count);
          const offer = offers[count - 1]!;
          assert.isTrue(Option.isSome(yield* offer.dispatchIfCurrent!(Effect.void)));
          return offer;
        });

        yield* startTurn(1, false);
        yield* TestClock.adjust("3 seconds");
        const parked = lastSubagent(yield* throughTerminal);
        assert.deepInclude(parked, { status: "idle", parked: true });
        assert.isString(parked?.childThreadId);
        assert.isFalse(yield* session.hasPendingBackgroundWork!);

        yield* writeTranscript(["First.", "Second."]);
        yield* writeMember({ wake_mode: "working" });
        const cancelled = yield* takeOffer(1);
        yield* cancelled.onRunEndedWithoutStarting!();
        yield* takeOffer(2);
        yield* startTurn(2, true);
        const revival = yield* until(
          (event) => event.type === "subagent.updated" && event.subagent.status === "running",
        );
        const revived = lastSubagent(revival);
        assert.equal(revived?.childThreadId, parked?.childThreadId);
        assert.notProperty(revived, "parked");
        const secondReply = yield* until((event) => replies([event], "Second.").length > 0);
        yield* Queue.clear(scheduledFinalizes);
        yield* writeMember({ wake_mode: "mentions" });
        yield* TestClock.adjust("5 seconds");
        assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");
        yield* TestClock.adjust("3 seconds");
        const wakeTail = yield* throughTerminal;
        assert.deepInclude(lastSubagent(wakeTail), { status: "idle", parked: true });
        const seconds = replies([...revival, ...secondReply, ...wakeTail], "Second.");
        assert.deepEqual(
          [...new Set(seconds.map((item) => item.threadId))],
          [parked?.childThreadId],
        );
        assert.equal(new Set(seconds.map((item) => item.id)).size, 1);

        // The worker can reply and park again before its queued continuation starts.
        yield* writeMember({ wake_mode: "working" });
        const overtaken = yield* takeOffer(3);
        yield* writeTranscript(["First.", "Second.", "Third."]);
        yield* writeMember({ wake_mode: "mentions" });
        // If the offer is cancelled now, the parked worker still needs a turn for its reply.
        yield* overtaken.onRunEndedWithoutStarting!();
        yield* takeOffer(4);
        yield* startTurn(3, true);
        yield* TestClock.adjust("3 seconds");
        const quick = yield* throughTerminal;
        assert.deepEqual(
          replies(quick, "Third.").map((item) => item.threadId),
          [parked?.childThreadId],
        );
        assert.equal(lastSubagent(quick)?.result, "Third.");

        yield* writeMember({ killed: true });
        yield* pollParkedSubagents;
        const killed = yield* until(
          (event) =>
            event.type === "subagent.updated" &&
            event.sessionScoped === true &&
            event.subagent.status === "idle" &&
            !event.subagent.parked,
        );
        assert.equal(lastSubagent(killed)?.childThreadId, parked?.childThreadId);
        assert.lengthOf(offers, 4);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([false, true])(
    "keeps the goal while a parked worker can continue it, except in a delegated thread (%s)",
    (delegated) =>
      Effect.gen(function* () {
        const { profile, writeTranscript, writeMember } = yield* makeSwarmWorkerProfile();
        yield* writeTranscript(["First."]);
        yield* writeMember({ wake_mode: "mentions" });
        const { startTurn, throughTerminal, until, pollParkedSubagents, session } =
          yield* openSessionWithRunningCommand({}, undefined, undefined, {
            profileDirectory: profile,
            goal: "Write it",
            delegated,
            initialToolCalls: [
              {
                sessionUpdate: "tool_call",
                toolCallId: "call_post",
                kind: "other",
                title: "Run post_message",
                status: "completed",
                rawInput: { text: "@author continue" },
              },
            ],
          });
        yield* startTurn(1, false);
        yield* TestClock.adjust("3 seconds");
        const settled = (yield* throughTerminal).findLast(
          (event) => event.type === "provider_thread.updated",
        );
        if (settled?.type !== "provider_thread.updated") return assert.fail("no settled thread");
        const { goal, pendingBackgroundTasks } = settled.providerThread;
        if (delegated) {
          // Nothing may ever wake the worker, and the parent waits for this thread to finish.
          assert.isNull(goal);
          assert.deepEqual(pendingBackgroundTasks ?? [], []);
          assert.isFalse(yield* session.hasPendingBackgroundWork!);
          return;
        }
        assert.equal(goal?.objective, "Write it");
        assert.deepEqual(
          pendingBackgroundTasks?.map((task) => [task.kind, task.taskId]),
          [["subagent", "call_swarm_author"]],
        );
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        yield* writeMember({ killed: true });
        yield* pollParkedSubagents;
        const cleared = (yield* until(
          (event) => event.type === "provider_thread.updated" && event.providerThread.goal === null,
        )).at(-1);
        assert.deepEqual(
          cleared?.type === "provider_thread.updated" &&
            cleared.providerThread.pendingBackgroundTasks,
          [],
        );
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps a held command and its goal when a follow-up ends the settled turn", () =>
    Effect.gen(function* () {
      const agy = yield* openSessionWithRunningCommand(
        { WaitMsBeforeAsync: 10000 },
        undefined,
        undefined,
        { goal: "Chart it" },
      );
      yield* agy.startTurn(1, false);
      yield* Queue.take(agy.promptSettledWithBackgroundWork);
      const providerTurnId = (yield* Queue.clear(agy.events)).flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn.id] : [],
      )[0]!;
      yield* agy.session.interruptTurn({ providerThread: agy.providerThread, providerTurnId });
      const ended = yield* agy.throughTerminal;
      const terminal = ended.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "interrupted");
      assert.isFalse(
        ended.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId &&
            event.turnItem.status === "interrupted",
        ),
        "the command still runs in agy",
      );
      const thread = ended.findLast((event) => event.type === "provider_thread.updated");
      if (thread?.type !== "provider_thread.updated") return assert.fail("no settled thread");
      assert.equal(thread.providerThread.goal?.objective, "Chart it");
      assert.deepEqual(
        thread.providerThread.pendingBackgroundTasks?.map((task) => task.taskId),
        [agy.command.toolCallId],
      );
      assert.equal(agy.cancels(), 0);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "releases a post-settle held turn when a reactivated swarm worker parks without another root update",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-swarm-post-settle-park-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        const writeTranscript = (lines: ReadonlyArray<unknown>) => {
          const directory = records("worker-1", "logs");
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(directory, "transcript.jsonl"),
                  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
                ),
              ),
            );
        };
        const writeMembers = (wakeMode: "working" | "mentions") =>
          writeJson(records("mock-session-1", "swarm"), "members.json", {
            title: "Swarm post-settle park",
            members: {
              coordinator: {
                conversation_id: "mock-session-1",
                role: "coordinator",
                wake_mode: "mentions",
              },
              author: {
                conversation_id: "worker-1",
                role: "worker",
                phase: "RUNNING",
                wake_mode: wakeMode,
              },
            },
          });

        yield* writeJson(records("mock-session-1", "subagents"), "worker-1.json", {
          conversationId: "worker-1",
          subagentDescriptor: { typeName: "self", role: "Swarm Worker (author)" },
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* writeJson(records("worker-1", "messages"), "launch.json", {
          sender: "mock-session-1",
          content: "Initial task",
          sourceMetadata: {
            tool: {
              conversationId: "mock-session-1",
              toolCall: {
                id: "call_swarm_author",
                name: "swarm",
                argumentsJson: JSON.stringify({
                  action: "add",
                  name: "author",
                  brief: "Initial task",
                }),
              },
            },
          },
        });
        const roundOneSteps = [
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Initial task" },
          {
            step_index: 1,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Round 1 completed.",
          },
        ];
        yield* writeTranscript(roundOneSteps);
        yield* writeMembers("mentions");

        const {
          usage,
          send,
          startTurn,
          until,
          releaseSteer,
          scheduledFinalizes,
          promptSettledWithBackgroundWork,
        } = yield* openSessionWithRunningCommand({}, undefined, undefined, {
          profileDirectory: profile,
          initialToolCalls: [
            {
              sessionUpdate: "tool_call",
              toolCallId: "call_swarm_author",
              kind: "other",
              title: "Run swarm",
              status: "completed",
              rawInput: { action: "add", name: "author", brief: "Initial task" },
              rawOutput: { conversation_id: "worker-1", name: "author" },
            },
          ],
        });

        yield* startTurn(1, false);
        yield* TestClock.adjust("3 seconds");
        yield* until((event) => event.type === "turn.terminal");
        yield* Queue.clear(scheduledFinalizes);
        yield* Queue.clear(promptSettledWithBackgroundWork);

        // Turn 2 reactivates the worker, whose restarted follower projects its Round 2 reply.
        yield* startTurn(2, false);
        yield* writeTranscript([
          ...roundOneSteps,
          {
            step_index: 2,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Round 2 done after prompt settlement.",
          },
        ]);
        yield* send({
          sessionUpdate: "tool_call",
          toolCallId: "call_post_round2",
          kind: "other",
          title: "Run post_message",
          status: "completed",
          rawInput: { text: "@author continue after settle" },
        });
        yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "call_post_round2",
        );
        yield* writeMembers("working");
        yield* TestClock.adjust("3 seconds");
        yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text === "Round 2 done after prompt settlement.",
        );
        // Root updates share the follower's callback permit, so this echo means the follower
        // finished its file reads and is waiting on the test clock before the clock moves.
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting on @author after settle." },
        });
        yield* until((event) => JSON.stringify(event).includes("Waiting on @author after settle."));
        yield* send(usage);
        yield* releaseSteer;
        yield* Queue.take(promptSettledWithBackgroundWork);

        // The worker parks without any further root usage_update or tool call.
        yield* writeMembers("mentions");
        yield* TestClock.adjust("5 seconds");
        assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");
        yield* TestClock.adjust("3 seconds");
        const turn2Tail = yield* until((event) => event.type === "turn.terminal");
        const idleUpdate = turn2Tail.findLast(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === "call_swarm_author",
        );
        assert.equal(
          idleUpdate?.type === "subagent.updated" ? idleUpdate.subagent.status : null,
          "idle",
        );
        assert.equal(
          idleUpdate?.type === "subagent.updated" ? idleUpdate.subagent.result : null,
          "Round 2 done after prompt settlement.",
        );
        const terminal = turn2Tail.at(-1);
        assert.equal(terminal?.type === "turn.terminal" ? terminal.status : null, "completed");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("captures a late closing reply written after a reactivated swarm worker parks", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-swarm-late-reply-",
      });
      const records = (conversationId: string, kind: string) =>
        path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
      const writeJson = (directory: string, name: string, value: unknown) =>
        fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
            ),
          );
      const writeTranscript = (lines: ReadonlyArray<unknown>) => {
        const directory = records("worker-1", "logs");
        return fileSystem
          .makeDirectory(directory, { recursive: true })
          .pipe(
            Effect.andThen(
              fileSystem.writeFileString(
                path.join(directory, "transcript.jsonl"),
                `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
              ),
            ),
          );
      };
      const writeMembers = (wakeMode: "working" | "mentions") =>
        writeJson(records("mock-session-1", "swarm"), "members.json", {
          title: "Swarm late reply",
          members: {
            coordinator: {
              conversation_id: "mock-session-1",
              role: "coordinator",
              wake_mode: "mentions",
            },
            author: {
              conversation_id: "worker-1",
              role: "worker",
              phase: "RUNNING",
              wake_mode: wakeMode,
            },
          },
        });

      yield* writeJson(records("mock-session-1", "subagents"), "worker-1.json", {
        conversationId: "worker-1",
        subagentDescriptor: { typeName: "self", role: "Swarm Worker (author)" },
        state: "SUBAGENT_STATE_ALIVE",
      });
      yield* writeJson(records("worker-1", "messages"), "launch.json", {
        sender: "mock-session-1",
        content: "Round 1 task",
        sourceMetadata: {
          tool: {
            conversationId: "mock-session-1",
            toolCall: {
              id: "call_swarm_author",
              name: "swarm",
              argumentsJson: JSON.stringify({
                action: "add",
                name: "author",
                brief: "Round 1 task",
              }),
            },
          },
        },
      });
      const roundOneSteps = [
        { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Round 1 task" },
        {
          step_index: 1,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Round 1 completed.",
        },
      ];
      yield* writeTranscript(roundOneSteps);
      yield* writeMembers("mentions");

      const { session, providerThread, usage, send, startTurn, until, releaseSteer } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          profileDirectory: profile,
          initialToolCalls: [
            {
              sessionUpdate: "tool_call",
              toolCallId: "call_swarm_author",
              kind: "other",
              title: "Run swarm",
              status: "completed",
              rawInput: { action: "add", name: "author", brief: "Round 1 task" },
              rawOutput: { conversation_id: "worker-1", name: "author" },
            },
          ],
        });
      const runKeepsIngesting = session.hasPendingBackgroundWorkForThread!(providerThread);

      yield* startTurn(1, false);
      yield* TestClock.adjust("3 seconds");
      const turn1Events = yield* until((event) => event.type === "turn.terminal");
      const childThread = turn1Events.find((event) => event.type === "app_thread.created");
      const childThreadId =
        childThread?.type === "app_thread.created" ? childThread.appThread.id : undefined;
      assert.isDefined(childThreadId);

      // Turn 2 reactivates the worker while transcript.jsonl still only contains Round 1.
      yield* startTurn(2, false);
      yield* writeMembers("working");
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: "call_post_round2",
        kind: "other",
        title: "Run post_message",
        status: "completed",
        rawInput: { text: "@author round 2" },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Waiting on @author." },
      });
      const reactivatedEvents = yield* until((event) =>
        JSON.stringify(event).includes("Waiting on @author."),
      );

      // Worker parks BEFORE its Round 2 closing PLANNER_RESPONSE flushes to transcript.jsonl.
      // Round 1's unchanged PLANNER_RESPONSE must NOT suppress the trailing drain.
      yield* writeMembers("mentions");
      yield* send(usage);
      yield* releaseSteer;
      const parkedEvents = yield* until(
        (event) =>
          event.type === "subagent.updated" &&
          event.subagent.nativeTaskRef?.nativeId === "call_swarm_author" &&
          event.subagent.status === "idle",
      );
      assert.isTrue(yield* runKeepsIngesting);

      // Closing Round 2 reply lands after the reactivated worker parked at idle.
      yield* writeTranscript([
        ...roundOneSteps,
        {
          step_index: 2,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Late Round 2 reply.",
        },
      ]);
      yield* TestClock.adjust("2 seconds");
      const trailingEvents = yield* until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.threadId === childThreadId &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.text === "Late Round 2 reply.",
      );
      const allTurn2Events = [...reactivatedEvents, ...parkedEvents, ...trailingEvents];
      assert.lengthOf(
        allTurn2Events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.threadId === childThreadId &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text === "Round 1 completed.",
        ),
        0,
      );

      let pending = true;
      let lastResult: string | null = null;
      for (let attempt = 0; attempt < 3 && pending; attempt += 1) {
        const batch = yield* until((event) => event.type === "subagent.updated");
        const updated = batch.findLast((event) => event.type === "subagent.updated");
        if (updated?.type === "subagent.updated") {
          lastResult = updated.subagent.result;
        }
        pending = yield* runKeepsIngesting;
      }
      assert.isFalse(pending);
      assert.equal(lastResult, "Late Round 2 reply.");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not emit running after turn finalization when reactivation waits on a trailing transcript drain",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-antigravity-swarm-finalize-race-",
        });
        const records = (conversationId: string, kind: string) =>
          path.join(profile, "antigravity-acp", "brain", conversationId, ".system_generated", kind);
        const writeJson = (directory: string, name: string, value: unknown) =>
          fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        const writeTranscript = (lines: ReadonlyArray<unknown>) => {
          const directory = records("worker-1", "logs");
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(
                  path.join(directory, "transcript.jsonl"),
                  `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`,
                ),
              ),
            );
        };
        const writeMembers = (wakeMode: "working" | "mentions") =>
          writeJson(records("mock-session-1", "swarm"), "members.json", {
            title: "Swarm finalize race",
            members: {
              coordinator: {
                conversation_id: "mock-session-1",
                role: "coordinator",
                wake_mode: "mentions",
              },
              author: {
                conversation_id: "worker-1",
                role: "worker",
                phase: "RUNNING",
                wake_mode: wakeMode,
              },
            },
          });

        yield* writeJson(records("mock-session-1", "subagents"), "worker-1.json", {
          conversationId: "worker-1",
          subagentDescriptor: { typeName: "self", role: "Swarm Worker (author)" },
          state: "SUBAGENT_STATE_ALIVE",
        });
        yield* writeJson(records("worker-1", "messages"), "launch.json", {
          sender: "mock-session-1",
          content: "Round 1 task",
          sourceMetadata: {
            tool: {
              conversationId: "mock-session-1",
              toolCall: {
                id: "call_swarm_author",
                name: "swarm",
                argumentsJson: JSON.stringify({
                  action: "add",
                  name: "author",
                  brief: "Round 1 task",
                }),
              },
            },
          },
        });
        // No PLANNER_RESPONSE yet so parking starts a trailing transcript drain.
        yield* writeTranscript([
          { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", content: "Round 1 task" },
        ]);
        yield* writeMembers("working");

        const trailingTranscriptGate = {
          armed: yield* Ref.make(false),
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
          reconcileChecked: yield* Deferred.make<void>(),
        };

        const {
          events,
          usage,
          send,
          startTurn,
          until,
          scheduledFinalizes,
          promptSettledWithBackgroundWork,
        } = yield* openSessionWithRunningCommand({}, undefined, undefined, {
          profileDirectory: profile,
          initialToolCalls: [
            {
              sessionUpdate: "tool_call",
              toolCallId: "call_swarm_author",
              kind: "other",
              title: "Run swarm",
              status: "completed",
              rawInput: { action: "add", name: "author", brief: "Round 1 task" },
              rawOutput: { conversation_id: "worker-1", name: "author" },
            },
          ],
          trailingTranscriptGate,
        });

        // Turn 1 settles while the worker is still running, keeping the turn open.
        yield* startTurn(1, false);
        yield* Queue.take(promptSettledWithBackgroundWork);
        yield* Queue.clear(scheduledFinalizes);

        // Park the worker: trailing transcript drain starts and deferred finalize arms.
        yield* writeMembers("mentions");
        yield* send(usage);
        yield* until(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === "call_swarm_author" &&
            event.subagent.status === "idle",
        );
        assert.equal(yield* Queue.take(scheduledFinalizes), "3000 millis");

        // Pause the first trailing transcript poll while it holds transcriptDrainPermit.
        yield* Ref.set(trailingTranscriptGate.armed, true);
        yield* TestClock.adjust("500 millis");
        yield* Deferred.await(trailingTranscriptGate.reached);

        // Start reactivation; it blocks in stopSubagentTranscriptFollower waiting on the permit.
        yield* writeMembers("working");
        const reconcileFiber = yield* send(usage).pipe(Effect.forkScoped);
        yield* Deferred.await(trailingTranscriptGate.reconcileChecked);
        yield* Effect.yieldNow;

        // While reactivation waits on the permit, the worker is still idle so Turn 1 finalizes.
        yield* TestClock.adjust("3 seconds");
        yield* until((event) => event.type === "turn.terminal");

        // Release the trailing drain and let the blocked reconciliation finish.
        yield* Deferred.succeed(trailingTranscriptGate.release, undefined);
        yield* Fiber.join(reconcileFiber);
        yield* Effect.yieldNow;

        const postTerminalEvents = Array.from(yield* Queue.takeAll(events));
        const lateRunning = postTerminalEvents.filter(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === "call_swarm_author" &&
            event.subagent.status === "running",
        );
        assert.lengthOf(
          lateRunning,
          0,
          "reconcileOutlivingSubagents must not emit running after turn finalization",
        );

        // The parked worker must remain tracked in idleOutlivingSubagents so Turn 2 can reactivate it.
        yield* startTurn(2, false);
        const turn2Reactivated = yield* until(
          (event) =>
            event.type === "subagent.updated" &&
            event.subagent.nativeTaskRef?.nativeId === "call_swarm_author" &&
            event.subagent.status === "running",
        );
        const reactivated = turn2Reactivated.at(-1);
        assert.equal(
          reactivated?.type === "subagent.updated" ? reactivated.subagent.runId : null,
          RunId.make("run-antigravity-wake-2"),
        );
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("ends a continuation run whose replayed reply launched a subagent", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      // No records: nothing proves a child is at work, so none may hold a run open.
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-kids-" });
      const { usage, offers, send, startTurn, throughTerminal } =
        yield* openSessionWithRunningCommand({}, profile);
      yield* startTurn(1, false);
      yield* throughTerminal;
      yield* send({
        sessionUpdate: "tool_call",
        toolCallId: "call_follow_up",
        kind: "other",
        title: "Run invoke_subagent",
        status: "completed",
        rawInput: { TypeName: "research", Role: "Checker", Prompt: "Check it" },
      });
      yield* send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Started a checker." },
      });
      yield* send(usage);
      assert.lengthOf(offers, 1, "the agent's own reply must wake the thread");
      yield* offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* startTurn(2, true);
      yield* TestClock.adjust("3 seconds");
      const terminal = (yield* throughTerminal).at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    // session/cancel ends the agent's commands, so only Stop may send it.
    { ending: "Stop", cancels: 1, status: "interrupted" },
    { ending: "a new message", cancels: 0, status: "interrupted" },
    { ending: "the agent exiting", cancels: 0, status: "failed" },
  ] as const)(
    "ends a run held open by a running command on $ending",
    ({ ending, cancels, status }) =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
        yield* opened.startTurn(1, false);
        const started = yield* opened.throughPromptSettled;
        const turn = started.find((event) => event.type === "provider_turn.updated");
        if (turn?.type !== "provider_turn.updated") return assert.fail("the turn must start");
        if (ending === "the agent exiting") {
          yield* opened.runtimeDies;
        } else {
          yield* opened.session.interruptTurn({
            providerThread: opened.providerThread,
            providerTurnId: turn.providerTurn.id,
            ...(ending === "Stop" ? { requestRuntimeRestart: true } : {}),
          });
        }
        const terminal = (yield* opened.throughTerminal).at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, status);
        assert.equal(opened.cancels(), cancels);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "fails a post-settle reply immediately and cancels pending requests when the agent exits",
    () =>
      Effect.gen(function* () {
        const opened = yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
        yield* opened.startTurn(1, false);
        yield* opened.throughPromptSettled;
        yield* opened.send({
          sessionUpdate: "tool_call_update",
          ...opened.command,
          status: "completed",
          rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
        });
        yield* opened.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Partial post-settle reply" },
        });
        yield* opened.runtimeDies;
        const terminal = (yield* opened.throughTerminal).at(-1);
        assert.equal(terminal?.type === "turn.terminal" && terminal.status, "failed");

        const withQuestion = yield* openSessionWithRunningCommand({ WaitMsBeforeAsync: 10000 });
        yield* withQuestion.startTurn(1, false);
        yield* withQuestion.throughPromptSettled;
        const question = yield* withQuestion
          .requestPermission(
            {
              sessionId: "mock-session-1",
              toolCall: {
                toolCallId: "interaction_crash_1",
                kind: "other",
                title: "Which branch should I deploy?",
                status: "pending",
              },
              options: [
                { optionId: "main", name: "main", kind: "allow_once" },
                { optionId: "dev", name: "dev", kind: "allow_once" },
              ],
            },
            { requestId: "question-crash-1", method: "session/request_permission" },
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        yield* withQuestion.until(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
        );
        yield* withQuestion.runtimeDies;
        const events = yield* withQuestion.throughTerminal;
        const questionTerminal = events.at(-1);
        assert.equal(
          questionTerminal?.type === "turn.terminal" && questionTerminal.status,
          "failed",
        );
        assert.isTrue(
          events.some(
            (event) =>
              event.type === "runtime_request.updated" &&
              event.runtimeRequest.status === "cancelled",
          ),
          "pending runtime request must be cancelled when the agent exits",
        );
        assert.deepEqual(yield* Fiber.join(question), { outcome: { outcome: "cancelled" } });
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 executed model", () => {
  // agy names the model that answered on each PLANNER_RESPONSE step of its native transcript;
  // delegate_task's executedModel reads it from the completed provider turn.
  it.effect("records the model agy's transcript reports on the completed provider turn", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-model-" });
      const logs = path.join(
        profile,
        "antigravity-acp",
        "brain",
        "mock-session-1",
        ".system_generated",
        "logs",
      );
      yield* fileSystem.makeDirectory(logs, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(logs, "transcript.jsonl"),
        [
          { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE" },
          {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-test-high",
            content: "T3 READY",
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n") + "\n",
      );
      const { startTurn, throughTerminal } = yield* openSessionWithRunningCommand(
        {},
        undefined,
        undefined,
        { profileDirectory: profile, initialToolCalls: [] },
      );
      yield* startTurn(1, false);
      const run = yield* throughTerminal;
      const terminal = run.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      const completed = run.findLast(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      assert.equal(
        completed?.type === "provider_turn.updated" && completed.providerTurn.model,
        "gemini-test-high",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  // Token analytics read observedModel only from turnTokenUsage.models.
  it.effect("reports the executed model in the completed provider turn's token usage", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-model-" });
      const logs = path.join(
        profile,
        "antigravity-acp",
        "brain",
        "mock-session-1",
        ".system_generated",
        "logs",
      );
      yield* fileSystem.makeDirectory(logs, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(logs, "transcript.jsonl"),
        [
          { step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE" },
          {
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            status: "DONE",
            model: "gemini-test-high",
            content: "T3 READY",
          },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n") + "\n",
      );
      const { startTurn, throughTerminal } = yield* openSessionWithRunningCommand(
        {},
        undefined,
        undefined,
        { profileDirectory: profile, initialToolCalls: [] },
      );
      yield* startTurn(1, false);
      const run = yield* throughTerminal;
      const completed = run.findLast(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      const models =
        completed?.type === "provider_turn.updated"
          ? completed.providerTurn.turnTokenUsage?.models
          : undefined;
      assert.equal(models?.length, 1);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 Stop-hook continuations", () => {
  // agy ends a turn with a reply that has no tool call. A Stop hook that returns
  // `decision: "continue"` makes it think and reply again inside the same prompt, so the
  // reply written before the hook must stay visible once the run folds, as Claude's does.
  it.effect("keeps the reply written before a Stop-hook continuation as a final answer", () =>
    Effect.gen(function* () {
      const answer = "Here is the rewritten prompt: build a CLI that backs up photos nightly.";
      const { startTurn, throughTerminal } = yield* openSessionWithRunningCommand(
        {},
        undefined,
        undefined,
        {
          initialToolCalls: [
            { sessionUpdate: "agent_message_chunk", content: { type: "text", text: answer } },
            {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "The Stop hook asks me to check X first." },
            },
          ],
        },
      );
      yield* startTurn(1, false);
      const run = yield* throughTerminal;
      const replies = new Map<string, { readonly text: string; readonly phase: unknown }>();
      for (const event of run) {
        if (event.type !== "turn_item.updated" || event.turnItem.type !== "assistant_message") {
          continue;
        }
        replies.set(event.turnItem.id, {
          text: event.turnItem.text,
          phase: event.turnItem.phase,
        });
      }
      const [preHook, postHook] = [...replies.values()];
      assert.equal(replies.size, 2);
      assert.equal(preHook?.text, answer);
      assert.equal(postHook?.text, "I'll render once the fetch finishes.");
      assert.equal(preHook?.phase, "final_answer");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not promote short pre-reasoning narration to final_answer before a much longer reply",
    () =>
      Effect.gen(function* () {
        const narration = "I'm checking the updated render metrics before wrapping up.";
        const { startTurn, throughTerminal } = yield* openSessionWithRunningCommand(
          {},
          undefined,
          undefined,
          {
            initialToolCalls: [
              { sessionUpdate: "agent_message_chunk", content: { type: "text", text: narration } },
              {
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: "Preparing the full summary." },
              },
              {
                sessionUpdate: "agent_message_chunk",
                content: {
                  type: "text",
                  text: "Audited every virtualized surface across the web app and replaced DOM-unmounting lists with plain flow layout. ",
                },
              },
            ],
          },
        );
        yield* startTurn(1, false);
        const run = yield* throughTerminal;
        const replies = new Map<string, { readonly text: string; readonly phase: unknown }>();
        for (const event of run) {
          if (event.type !== "turn_item.updated" || event.turnItem.type !== "assistant_message") {
            continue;
          }
          replies.set(event.turnItem.id, {
            text: event.turnItem.text,
            phase: event.turnItem.phase,
          });
        }
        const [first] = [...replies.values()];
        assert.equal(replies.size, 2);
        assert.equal(first?.text, narration);
        assert.equal(first?.phase, undefined);
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 subagent reads", () => {
  it.effect("completes a read T3 served when the agent later fails it with a step error", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const workspace = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-reads-",
      });
      const outside = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-antigravity-reads-outside-",
      });
      const served = path.join(workspace, "served.ts");
      yield* fileSystem.writeFileString(served, "export {};");
      const denied = path.join(outside, "secret.txt");
      yield* fileSystem.writeFileString(denied, "secret");
      const unseen = path.join(workspace, "unseen.ts");
      const retried = path.join(workspace, "retried.ts");
      const stepError = 'Model produced invalid output. ("model output error")';
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      let readTextFile: Parameters<RuntimeService["handleReadTextFile"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-subagent-reads-test");
      const threadId = ThreadId.make("thread-antigravity-subagent-reads");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              handleReadTextFile: (handler) =>
                Effect.sync(() => {
                  readTextFile = handler;
                }).pipe(Effect.andThen(runtime.handleReadTextFile(handler))),
              // agy_acp_server announces a subagent's client_view_file on the parent session,
              // never completes it, then fails every open call with the next step error.
              prompt: () =>
                Effect.gen(function* () {
                  if (sessionUpdate === undefined || readTextFile === undefined) {
                    return yield* Effect.die("the adapter must handle updates and reads");
                  }
                  const send = sessionUpdate;
                  const handleRead = readTextFile;
                  const update = (update: EffectAcpSchema.SessionUpdate) =>
                    send(
                      normalizeAntigravitySessionUpdate({ sessionId: "mock-session-1", update }),
                    );
                  // The agent's own view_file never reaches T3, so it must not take a served read.
                  const reads = [
                    ["call_native", served, "Running view_file"],
                    ["call_served", served, "Running client_view_file"],
                    ["call_missing", retried, "Running client_view_file"],
                    ["call_retried", retried, "Running client_view_file"],
                    ["call_denied", denied, "Running client_view_file"],
                    ["call_unseen", unseen, "Running client_view_file"],
                  ] as const;
                  for (const [toolCallId, target, title] of reads) {
                    yield* update({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title,
                      kind: "read",
                      status: "in_progress",
                      rawInput: { absolute_path: target },
                      locations: [{ path: target }],
                    });
                  }
                  const serve = (target: string) =>
                    handleRead(
                      { sessionId: "subagent-conversation", path: target },
                      { requestId: `read-${target}`, method: "fs/read_text_file" },
                    ).pipe(Effect.exit);
                  yield* serve(served);
                  yield* serve(retried);
                  yield* fileSystem.writeFileString(retried, "export {};").pipe(Effect.orDie);
                  yield* serve(retried);
                  yield* serve(denied);
                  for (const [toolCallId] of reads) {
                    yield* update({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status: "failed",
                      rawOutput: stepError,
                    });
                  }
                  return { stopReason: "end_turn" as const };
                }),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: workspace,
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-subagent-reads"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn({
        appThread: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project-antigravity-subagent-reads"),
          title: "Antigravity subagent reads",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: workspace,
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        threadId,
        runId: RunId.make("run-antigravity-subagent-reads"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-antigravity-subagent-reads"),
        rootNodeId: NodeId.make("node-antigravity-subagent-reads"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-antigravity-subagent-reads"),
          text: "review the codebase",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const events = Array.from(
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const read = (nativeId: string) => {
        const event = events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId,
        );
        return event?.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
          ? { status: event.turnItem.status, output: event.turnItem.output }
          : undefined;
      };

      const firstEvent = (nativeId: string, status: string) =>
        events.findIndex(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId &&
            event.turnItem.status === status,
        );
      // T3 completes a served read itself instead of leaving it running until the flush.
      assert.isAbove(firstEvent("call_served", "completed"), -1);
      assert.isBelow(firstEvent("call_served", "completed"), firstEvent("call_native", "failed"));
      const failed = { status: "failed" as const, output: stepError };
      assert.deepEqual(read("call_served"), { status: "completed", output: undefined });
      assert.deepEqual(read("call_retried"), { status: "completed", output: undefined });
      assert.deepEqual(read("call_native"), failed);
      assert.deepEqual(read("call_missing"), failed);
      assert.deepEqual(read("call_denied"), failed);
      assert.deepEqual(read("call_unseen"), failed);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 runtime mode ceiling", () => {
  const modesSetFor = (
    pickedMode: string,
    modes: Pick<ProviderAdapter.ProviderAdapterV2RuntimePolicy, "runtimeMode" | "maxRuntimeMode">,
  ) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const modesSet: Array<string> = [];
      const instanceId = ProviderInstanceId.make("antigravity-ceiling-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              setMode: (modeId) =>
                Effect.sync(() => {
                  modesSet.push(modeId);
                }).pipe(Effect.andThen(runtime.setMode(modeId))),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const threadId = ThreadId.make("thread-antigravity-ceiling");
      yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-ceiling"),
        modelSelection: {
          instanceId,
          model: "gemini-test-low",
          options: [{ id: "_t3/session-mode", value: pickedMode }],
        },
        runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          ...modes,
          interactionMode: "default",
          cwd: process.cwd(),
        }),
      });
      return modesSet;
    }).pipe(Effect.provide(layerSession), Effect.scoped);

  it.effect("does not apply a picked session mode above the thread's runtime mode", () =>
    Effect.gen(function* () {
      assert.deepEqual(yield* modesSetFor("yolo", { runtimeMode: "approval-required" }), [
        "default",
      ]);
      assert.deepEqual(
        yield* modesSetFor("auto_edit", {
          runtimeMode: "approval-required",
          maxRuntimeMode: "auto-accept-edits",
        }),
        ["default"],
      );
      // A narrower mode is still the user's to pick.
      assert.deepEqual(yield* modesSetFor("default", { runtimeMode: "auto-accept-edits" }), [
        "auto_edit",
        "default",
      ]);
    }),
  );

  it.effect("leaving Plan keeps the permission mode the thread has now", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      let runtime: AcpSessionRuntime.AcpSessionRuntime["Service"] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-plan-exit-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.tap((made) =>
              Effect.sync(() => {
                runtime = made;
              }),
            ),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const threadId = ThreadId.make("thread-antigravity-plan-exit");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const planPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "plan",
        cwd: process.cwd(),
      });
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-plan-exit"),
        modelSelection,
        runtimePolicy: planPolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* session.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: planPolicy,
      });
      const supervisedPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      yield* session.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy: supervisedPolicy,
          modelSelection,
          now: yield* DateTime.now,
        }),
      );
      yield* Stream.fromQueue(events).pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
      assert.equal((yield* runtime!.getModeState)?.currentModeId, "default");
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

// regression: #39917 a runtime that replaced a dead agent loaded the session, lost the model list,
// and every later send failed on the rejected model.
describe("AntigravityAdapterV2 runtime restart", () => {
  const threadAfterAgentExit = (env: Record<string, string>) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const activations: Array<"load" | "resume"> = [];
      let terminate: AntigravityAdapterV2RuntimeInput["onTermination"];
      const instanceId = ProviderInstanceId.make("antigravity-restart-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) => {
          terminate = input.onTermination;
          return makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1", ...env },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              loadSession: (sessionId, options) =>
                Effect.sync(() => void activations.push("load")).pipe(
                  Effect.andThen(runtime.loadSession(sessionId, options)),
                ),
              resumeSession: (sessionId, options) =>
                Effect.sync(() => void activations.push("resume")).pipe(
                  Effect.andThen(runtime.resumeSession(sessionId, options)),
                ),
            })),
          );
        },
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const threadId = ThreadId.make("thread-antigravity-restart");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-restart"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* session.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const send = (ordinal: number) =>
        Effect.gen(function* () {
          yield* session.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              modelSelection,
              now: yield* DateTime.now,
              ordinal,
            }),
          );
          const terminal = yield* Stream.fromQueue(events).pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          );
          return Option.map(terminal, (event) => event.status);
        });
      assert.deepEqual(yield* send(1), Option.some("completed"));
      yield* terminate!(
        new EffectAcpErrors.AcpTransportError({ detail: "agent exited", cause: "exit" }),
      );
      return { send, activations };
    });

  it.effect("resumes the session when loading it would drop the model list", () =>
    Effect.gen(function* () {
      const thread = yield* threadAfterAgentExit({ T3_ACP_LOAD_OMITS_CONFIG_OPTIONS: "1" });
      assert.deepEqual(yield* thread.send(2), Option.some("completed"));
      assert.deepEqual(thread.activations, ["resume"]);
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect("activates the session again on the send after its model was rejected", () =>
    Effect.gen(function* () {
      const thread = yield* threadAfterAgentExit({ T3_ACP_RESUMES_OMITTING_CONFIG_OPTIONS: "1" });
      const rejected = yield* Effect.flip(thread.send(2));
      assert.instanceOf(rejected, ProviderAdapter.ProviderAdapterTurnStartError);
      assert.deepEqual(yield* thread.send(3), Option.some("completed"));
      assert.deepEqual(thread.activations, ["resume", "resume"]);
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );
});

describe("AntigravityAdapterV2 session system prompt", () => {
  it.effect.each(["1.5.1"])(
    "carries PR linking once per turn on %s, which does not advertise a system prompt append",
    (agentVersion) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const logs = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-antigravity-log-" });
        const requestLog = path.join(logs, "requests.ndjson");
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        const promptReceived = yield* Deferred.make<Parameters<RuntimeService["prompt"]>[0]>();
        const instanceId = ProviderInstanceId.make("antigravity-system-prompt-test");
        const adapter = yield* makeAntigravityAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: {
                  T3_ACP_ANTIGRAVITY: "1",
                  T3_ACP_AGENT_VERSION: agentVersion,
                  T3_ACP_REQUEST_LOG_PATH: requestLog,
                  T3_ACP_HANG_PROMPT_FOREVER: "1",
                },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                prompt: (request) =>
                  Deferred.succeed(promptReceived, request).pipe(
                    Effect.andThen(runtime.prompt(request)),
                  ),
              })),
            ),
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
        });
        const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-sp-" });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const threadId = ThreadId.make("thread-antigravity-system-prompt");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-system-prompt"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session
          .startTurn({
            appThread: {
              createdBy: "user",
              creationSource: "web",
              id: threadId,
              projectId: ProjectId.make("project-antigravity-system-prompt"),
              title: "Antigravity system prompt",
              providerInstanceId: instanceId,
              modelSelection,
              runtimeMode: "full-access",
              interactionMode: "default",
              branch: null,
              worktreePath: null,
              activeProviderThreadId: providerThread.id,
              lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
              forkedFrom: null,
              createdAt: now,
              updatedAt: now,
              archivedAt: null,
              settledOverride: null,
              settledAt: null,
              lastVisitedAt: null,
              deletedAt: null,
            },
            threadId,
            runId: RunId.make("run-antigravity-system-prompt"),
            runOrdinal: 1,
            providerTurnOrdinal: 1,
            attemptId: RunAttemptId.make("attempt-antigravity-system-prompt"),
            rootNodeId: NodeId.make("node-antigravity-system-prompt"),
            providerThread,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("message-antigravity-system-prompt"),
              text: "open a PR",
              attachments: [],
            },
            modelSelection,
            runtimePolicy,
          })
          .pipe(Effect.forkScoped);
        const sent = JSON.stringify((yield* Deferred.await(promptReceived)).prompt);
        const sessionNew = (yield* fileSystem.readFileString(requestLog))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as { method?: string; params?: { _meta?: unknown } })
          .find((request) => request.method === "session/new");
        const append = JSON.stringify(sessionNew?.params?._meta ?? null);
        // Identity stays per turn either way.
        assert.include(sent, "through the Antigravity harness, as gemini-test-low");
        assert.notInclude(append, "systemPrompt");
        assert.include(sent, "<pull_request_linking>");
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 update_steps checklist", () => {
  it.effect("shows agy's update_steps calls as the thread's task list, not tool rows", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("antigravity-update-steps-test");
      const threadId = ThreadId.make("thread-antigravity-update-steps");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              // agy 1.5.15/1.5.16 report the checklist only as tool calls, never as ACP `plan`.
              prompt: () =>
                Effect.gen(function* () {
                  const send = (update: EffectAcpSchema.SessionUpdate) =>
                    sessionUpdate === undefined
                      ? Effect.die("the adapter must handle session updates")
                      : sessionUpdate(
                          normalizeAntigravitySessionUpdate({
                            sessionId: "mock-session-1",
                            update,
                          }),
                        );
                  const calls = [
                    [
                      { title: "Create a.txt", status: "in_progress" },
                      { title: "Create b.txt", status: "pending" },
                    ],
                    [
                      { title: "Create a.txt", status: "done" },
                      { title: "Create b.txt", status: "in_progress" },
                    ],
                  ];
                  for (const [index, steps] of calls.entries()) {
                    const toolCallId = `update-steps-${index + 1}`;
                    yield* send({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title: "Run update_steps",
                      kind: "other",
                      status: "in_progress",
                      rawInput: { steps },
                    });
                    yield* send({
                      sessionUpdate: "tool_call_update",
                      toolCallId,
                      status: "completed",
                    });
                  }
                  return { stopReason: "end_turn" as const };
                }),
            })),
          ),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-update-steps"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn({
        appThread: {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId: ProjectId.make("project-antigravity-update-steps"),
          title: "Antigravity update_steps",
          providerInstanceId: instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: process.cwd(),
          activeProviderThreadId: providerThread.id,
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        },
        threadId,
        runId: RunId.make("run-antigravity-update-steps"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("attempt-antigravity-update-steps"),
        rootNodeId: NodeId.make("node-antigravity-update-steps"),
        providerThread,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("message-antigravity-update-steps"),
          text: "create a.txt and b.txt",
          attachments: [],
        },
        modelSelection,
        runtimePolicy,
      });
      const events = Array.from(
        yield* session.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );

      const toolRows = events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "dynamic_tool"
          ? [event.turnItem.toolName]
          : [],
      );
      assert.deepEqual(toolRows, []);
      const plans = events.flatMap((event) =>
        event.type === "plan.updated" && event.plan.kind === "todo_list"
          ? [event.plan.steps.map((step) => [step.text, step.status])]
          : [],
      );
      assert.deepEqual(plans.at(-1), [
        ["Create a.txt", "completed"],
        ["Create b.txt", "running"],
      ]);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 failed edits", () => {
  // Frames as agy 1.5.21 sent them for an `edit_file` whose Target was not in the file.
  it.effect("keeps the tool's error on a failed file change", () =>
    Effect.gen(function* () {
      const error =
        "target content not found in the file; the Target must exactly match existing file text, including whitespace";
      const edit = {
        toolCallId: "call_failed_edit",
        kind: "edit",
        title: "File example.py",
        locations: [{ path: "/project/example.py" }],
        rawInput: {
          Path: "/project/example.py",
          Replacement: 'return "bye"',
          Target: 'return "goodbye"',
        },
      } as const;
      const { usage, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          initialToolCalls: [
            { sessionUpdate: "tool_call", ...edit, status: "in_progress" },
            {
              sessionUpdate: "tool_call_update",
              ...edit,
              status: "failed",
              rawOutput: error,
              content: [{ type: "content", content: { type: "text", text: error } }],
            },
          ],
        });
      yield* startTurn(1, false);
      const events = [...(yield* throughPromptSettled)];
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      events.push(...(yield* until((event) => event.type === "turn.terminal")));
      const failedEdit = events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "call_failed_edit",
      );
      assert.isTrue(failedEdit?.type === "turn_item.updated");
      const item = failedEdit?.type === "turn_item.updated" ? failedEdit.turnItem : undefined;
      assert.equal(item?.type, "file_change");
      assert.equal(item?.status, "failed");
      assert.equal(item?.type === "file_change" ? item.diffStr : undefined, error);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps the tool's error when the failed update resends no content", () =>
    Effect.gen(function* () {
      const error =
        "target content not found in the file; the Target must exactly match existing file text, including whitespace";
      const edit = {
        toolCallId: "call_failed_edit",
        kind: "edit",
        title: "File example.py",
        locations: [{ path: "/project/example.py" }],
        rawInput: {
          Path: "/project/example.py",
          Replacement: 'return "bye"',
          Target: 'return "goodbye"',
        },
      } as const;
      const { usage, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          initialToolCalls: [
            { sessionUpdate: "tool_call", ...edit, status: "in_progress" },
            {
              sessionUpdate: "tool_call_update",
              ...edit,
              status: "failed",
              rawOutput: error,
            },
          ],
        });
      yield* startTurn(1, false);
      const events = [...(yield* throughPromptSettled)];
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      events.push(...(yield* until((event) => event.type === "turn.terminal")));
      const failedEdit = events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "call_failed_edit",
      );
      assert.isTrue(failedEdit?.type === "turn_item.updated");
      const item = failedEdit?.type === "turn_item.updated" ? failedEdit.turnItem : undefined;
      assert.equal(item?.type, "file_change");
      assert.equal(item?.status, "failed");
      assert.equal(item?.type === "file_change" ? item.diffStr : undefined, error);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("Antigravity approval details and thread-scoped memory", () => {
  const ONCE_AND_DENY: ReadonlyArray<EffectAcpSchema.PermissionOption> = [
    { optionId: "allow", name: "Allow", kind: "allow_once" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
  ];

  const openApprovalTestSession = Effect.fn("openApprovalTestSession")(function* (input?: {
    readonly threadId?: ThreadId;
    readonly runtimeMode?: ProviderAdapter.ProviderAdapterV2RuntimePolicy["runtimeMode"];
    readonly sandboxPolicy?: ProviderAdapter.ProviderAdapterV2RuntimePolicy["sandboxPolicy"];
    readonly cwd?: string;
  }) {
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const path = yield* Path.Path;
    const crypto = yield* SecureRandom.SecureRandom;
    const mockAgentPath = yield* path.fromFileUrl(
      new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
    );
    type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
    let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
    let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
    let onOutgoingResponse: AntigravityAdapterV2RuntimeInput["onOutgoingResponse"];
    let observeSessionUpdate: AntigravityAdapterV2RuntimeInput["observeSessionUpdate"];
    let activePromptGate: Deferred.Deferred<void> | undefined;
    let promptStarted: Deferred.Deferred<void> | undefined;
    const cwd = input?.cwd ?? process.cwd();
    const instanceId = ProviderInstanceId.make("antigravity-approval-test");
    const threadId = input?.threadId ?? ThreadId.make("thread-antigravity-approval");
    const runtimeMode = input?.runtimeMode ?? "auto";
    const adapter = yield* makeAntigravityAdapterV2({
      instanceId,
      selfInvocation: yield* resolveSelfInvocation(),
      makeRuntime: (runtimeInput) => {
        onOutgoingResponse = runtimeInput.onOutgoingResponse;
        observeSessionUpdate = runtimeInput.observeSessionUpdate;
        return makeAntigravityAcpRuntime({
          ...runtimeInput,
          childProcessSpawner,
          spawn: {
            command: process.execPath,
            args: [mockAgentPath],
            cwd: runtimeInput.cwd,
            env: { T3_ACP_ANTIGRAVITY: "1" },
          },
        }).pipe(
          Effect.provideService(SecureRandom.SecureRandom, crypto),
          Effect.map((runtime): RuntimeService => ({
            ...runtime,
            setMode: () => Effect.succeed({}),
            handleSessionUpdate: (handler) =>
              Effect.sync(() => {
                sessionUpdate = handler;
              }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            handleRequestPermission: (handler) =>
              Effect.sync(() => {
                requestPermission = handler;
              }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
            prompt: () =>
              Effect.gen(function* () {
                if (promptStarted !== undefined) {
                  yield* Deferred.succeed(promptStarted, undefined);
                }
                if (activePromptGate !== undefined) {
                  yield* Deferred.await(activePromptGate);
                }
                return { stopReason: "end_turn" as const };
              }),
          })),
        );
      },
      withProcess: (_stop, task) => task,
      defaultModel: Effect.undefined,
    });
    const makePolicy = (
      mode: ProviderAdapter.ProviderAdapterV2RuntimePolicy["runtimeMode"] = runtimeMode,
      sandboxPolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy["sandboxPolicy"] = input?.sandboxPolicy,
    ) =>
      ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: mode,
        interactionMode: "default",
        cwd,
        ...(sandboxPolicy === undefined ? {} : { sandboxPolicy }),
      });
    const modelSelection = { instanceId, model: "gemini-test-low" } as const;
    const session = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(`provider-session-${threadId}`),
      modelSelection,
      runtimePolicy: makePolicy(),
    });
    const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
    yield* session.events.pipe(
      Stream.runForEach((event) => Queue.offer(events, event)),
      Effect.forkScoped,
    );
    const providerThread = yield* session.ensureThread({
      threadId,
      modelSelection,
      runtimePolicy: makePolicy(),
    });
    const nextPendingApproval = () =>
      Effect.gen(function* () {
        while (true) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "approval_request" &&
            event.turnItem.status === "waiting"
          ) {
            return event.turnItem;
          }
        }
      });
    const nextToolItem = () =>
      Effect.gen(function* () {
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type === "turn_item.updated" && event.turnItem.type === "file_change") {
            return event.turnItem;
          }
        }
      });
    const waitTurnTerminal = () =>
      Effect.gen(function* () {
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal") return event;
        }
      });
    const startHeldTurn = Effect.fn("startHeldTurn")(function* (
      ordinal: number,
      mode: ProviderAdapter.ProviderAdapterV2RuntimePolicy["runtimeMode"] = runtimeMode,
      sandboxPolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy["sandboxPolicy"] = input?.sandboxPolicy,
    ) {
      activePromptGate = yield* Deferred.make<void>();
      promptStarted = yield* Deferred.make<void>();
      const policy = makePolicy(mode, sandboxPolicy);
      const now = yield* DateTime.now;
      yield* session.startTurn(
        makeTurnInput({
          instanceId,
          now,
          threadId,
          providerThread,
          ordinal,
          modelSelection,
          runtimePolicy: policy,
        }),
      );
      yield* Deferred.await(promptStarted);
      const gate = activePromptGate;
      return {
        finish: () => Deferred.succeed(gate, undefined).pipe(Effect.andThen(waitTurnTerminal())),
      };
    });
    const announcedToolCalls = new Set<string>();
    const sendUpdate = (update: EffectAcpSchema.SessionUpdate) => {
      if ("toolCallId" in update) announcedToolCalls.add(update.toolCallId);
      // As the runtime's transformSessionUpdate does: show agy's frame to the flavor, then normalize.
      const sent = { sessionId: "mock-session-1", update };
      observeSessionUpdate?.(sent);
      return sessionUpdate === undefined
        ? Effect.die("sessionUpdate handler missing")
        : sessionUpdate(normalizeAntigravitySessionUpdate(sent));
    };
    // agy announces a tool call before asking about it; tests that need other frames send their own.
    const announceToolCall = (toolCall: EffectAcpSchema.RequestPermissionRequest["toolCall"]) =>
      announcedToolCalls.has(toolCall.toolCallId)
        ? Effect.void
        : sendUpdate({
            sessionUpdate: "tool_call",
            toolCallId: toolCall.toolCallId,
            // agy titles its run_command call with the command line itself.
            title:
              toolCall.kind === "execute" &&
              typeof (toolCall.rawInput as { CommandLine?: unknown } | undefined)?.CommandLine ===
                "string"
                ? (toolCall.rawInput as { CommandLine: string }).CommandLine
                : (toolCall.title ?? toolCall.toolCallId),
            status: "pending",
            ...(toolCall.kind != null ? { kind: toolCall.kind } : {}),
            ...(toolCall.rawInput !== undefined ? { rawInput: toolCall.rawInput } : {}),
            ...(toolCall.locations != null ? { locations: toolCall.locations } : {}),
          });
    const askPermission = (
      toolCall: EffectAcpSchema.RequestPermissionRequest["toolCall"],
      requestId: string,
      options: ReadonlyArray<EffectAcpSchema.PermissionOption> = ONCE_AND_DENY,
      sessionId = "mock-session-1",
    ) =>
      requestPermission === undefined
        ? Effect.die("requestPermission handler missing")
        : announceToolCall(toolCall).pipe(
            Effect.andThen(
              requestPermission(
                { sessionId, toolCall, options },
                { requestId, method: "session/request_permission" },
              ),
            ),
            Effect.tap(() => onOutgoingResponse?.(requestId) ?? Effect.void),
          );
    return {
      session,
      providerThread,
      cwd,
      makePolicy,
      sendUpdate,
      // A frame of another native session (a subagent's) that the same runtime receives.
      observeOtherSession: (update: EffectAcpSchema.SessionUpdate) => {
        if ("toolCallId" in update) announcedToolCalls.add(update.toolCallId);
        observeSessionUpdate?.({ sessionId: "mock-session-other", update });
      },
      askPermission,
      nextPendingApproval,
      nextToolItem,
      startHeldTurn,
    };
  });

  it.effect(
    "shows readable details for command, MCP tool, and file edit approvals even when title is an opaque ID",
    () =>
      Effect.gen(function* () {
        const harness = yield* openApprovalTestSession();
        const turn = yield* harness.startHeldTurn(1);

        // 1. Command with opaque hex ID title and CommandLine in rawInput
        const cmdFiber = yield* harness
          .askPermission(
            {
              toolCallId: "c5ba8711d7",
              title: "c5ba8711d7",
              kind: "execute",
              rawInput: { CommandLine: "git status --short", Cwd: harness.cwd },
            },
            "perm-cmd",
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const cmdApproval = yield* harness.nextPendingApproval();
        assert.equal(cmdApproval.requestKind, "command");
        assert.equal(cmdApproval.prompt, "git status --short");
        yield* harness.session.respondToRuntimeRequest({
          requestId: cmdApproval.requestId,
          decision: "accept",
        });
        assert.deepEqual(yield* Fiber.join(cmdFiber), {
          outcome: { outcome: "selected", optionId: "allow" },
        });

        // 2. MCP tool call with opaque ID title and ServerName/ToolName/Arguments
        const mcpFiber = yield* harness
          .askPermission(
            {
              toolCallId: "a1b2c3d4e5",
              title: "a1b2c3d4e5",
              kind: "execute",
              rawInput: {
                ServerName: "github",
                ToolName: "create_issue",
                Arguments: { repo: "example-owner/example-repo", title: "Fix #398" },
              },
            },
            "perm-mcp",
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const mcpApproval = yield* harness.nextPendingApproval();
        assert.equal(mcpApproval.requestKind, "permission");
        assert.include(mcpApproval.prompt ?? "", "github");
        assert.include(mcpApproval.prompt ?? "", "create_issue");
        assert.include(mcpApproval.prompt ?? "", "Fix #398");
        assert.notEqual(mcpApproval.prompt, "a1b2c3d4e5");
        yield* harness.session.respondToRuntimeRequest({
          requestId: mcpApproval.requestId,
          decision: "accept",
        });
        assert.deepEqual(yield* Fiber.join(mcpFiber), {
          outcome: { outcome: "selected", optionId: "allow" },
        });

        // 3. File edit preceded by tool_call notification and asked with opaque ID title + empty rawInput
        const targetPath = `${harness.cwd}/src/example.ts`;
        yield* harness.sendUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "f0e1d2c3b4",
          title: "Run edit_file?",
          kind: "edit",
          status: "pending",
          locations: [{ path: targetPath }],
          rawInput: { TargetFile: targetPath, TargetContent: "old", ReplacementContent: "new" },
        });
        const editFiber = yield* harness
          .askPermission(
            {
              toolCallId: "f0e1d2c3b4",
              title: "f0e1d2c3b4",
              rawInput: {},
            },
            "perm-edit",
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const editApproval = yield* harness.nextPendingApproval();
        assert.equal(editApproval.requestKind, "file-change");
        assert.include(editApproval.prompt ?? "", targetPath);
        assert.notEqual(editApproval.prompt, "f0e1d2c3b4");
        assert.notEqual(editApproval.prompt, "Changed files");
        yield* harness.session.respondToRuntimeRequest({
          requestId: editApproval.requestId,
          decision: "accept",
        });
        assert.deepEqual(yield* Fiber.join(editFiber), {
          outcome: { outcome: "selected", optionId: "allow" },
        });

        yield* turn.finish();
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("places a pending edit at its line in the workspace file", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-edit-line-" });
      const targetPath = path.join(cwd, "example.ts");
      yield* fileSystem.writeFileString(targetPath, "one\ntwo\nold\nfour\n");
      const harness = yield* openApprovalTestSession({ cwd });
      const turn = yield* harness.startHeldTurn(1);
      yield* harness.sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "edit-line",
        title: "Run edit_file?",
        kind: "edit",
        status: "pending",
        locations: [{ path: targetPath }],
        content: [{ type: "diff", path: targetPath, oldText: "old", newText: "new" }],
        rawInput: { TargetFile: targetPath, TargetContent: "old", ReplacementContent: "new" },
      });
      const shown = yield* harness.nextToolItem();
      assert.include(JSON.stringify(shown), "@@ -3,1 +3,1 @@");
      yield* turn.finish();
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "remembers Allow for this thread per thread with allow_once, keeps different kinds prompted, respects policy deny, and resets on runtime mode change",
    () =>
      Effect.gen(function* () {
        const thread1 = yield* openApprovalTestSession({
          threadId: ThreadId.make("thread-agy-allow-1"),
          runtimeMode: "auto",
        });
        const thread2 = yield* openApprovalTestSession({
          threadId: ThreadId.make("thread-agy-allow-2"),
          runtimeMode: "auto",
        });
        const turn1 = yield* thread1.startHeldTurn(1, "auto");
        const turn2 = yield* thread2.startHeldTurn(1, "auto");

        // Request 1 on thread 1: git status (only allow_once + reject_once offered by agy)
        const req1Fiber = yield* thread1
          .askPermission(
            {
              toolCallId: "cmd-1",
              title: "c5ba8711d7",
              kind: "execute",
              rawInput: { CommandLine: "git status" },
            },
            "perm-1",
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const approval1 = yield* thread1.nextPendingApproval();
        assert.isTrue(
          approval1.options?.some(
            (option) =>
              option.decision === "acceptForSession" &&
              option.label === "Allow for this thread" &&
              option.resetOnModeChange === true,
          ),
          "offers Allow for this thread even when agy only sends allow_once",
        );
        yield* thread1.session.respondToRuntimeRequest({
          requestId: approval1.requestId,
          decision: "acceptForSession",
        });
        assert.deepEqual(yield* Fiber.join(req1Fiber), {
          outcome: { outcome: "selected", optionId: "allow" },
        });

        // Request 2 on thread 1: the exact same command -> auto-answered with allow_once without prompting
        assert.deepEqual(
          yield* thread1.askPermission(
            {
              toolCallId: "cmd-2",
              title: "c5ba8711d8",
              kind: "execute",
              rawInput: { CommandLine: "git status" },
            },
            "perm-2",
          ),
          { outcome: { outcome: "selected", optionId: "allow" } },
        );

        // Request 3 on thread 1: different git subcommand (git push) -> MUST still prompt
        const req3Fiber = yield* thread1
          .askPermission(
            {
              toolCallId: "cmd-3",
              title: "c5ba8711d9",
              kind: "execute",
              rawInput: { CommandLine: "git push origin feature" },
            },
            "perm-3",
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const approval3 = yield* thread1.nextPendingApproval();
        assert.equal(approval3.prompt, "git push origin feature");
        yield* thread1.session.respondToRuntimeRequest({
          requestId: approval3.requestId,
          decision: "decline",
        });
        assert.deepEqual(yield* Fiber.join(req3Fiber), {
          outcome: { outcome: "selected", optionId: "deny" },
        });

        // Thread 2 MUST NOT inherit thread 1's remembered git status approval
        const thread2Fiber = yield* thread2
          .askPermission(
            {
              toolCallId: "cmd-t2",
              title: "c5ba8711da",
              kind: "execute",
              rawInput: { CommandLine: "git status" },
            },
            "perm-t2",
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const thread2Approval = yield* thread2.nextPendingApproval();
        assert.equal(thread2Approval.prompt, "git status");
        yield* thread2.session.respondToRuntimeRequest({
          requestId: thread2Approval.requestId,
          decision: "decline",
        });
        assert.deepEqual(yield* Fiber.join(thread2Fiber), {
          outcome: { outcome: "selected", optionId: "deny" },
        });

        yield* turn1.finish();
        yield* turn2.finish();

        // Switching runtime mode on thread 1 clears remembered approvals
        const turn1ModeChanged = yield* thread1.startHeldTurn(2, "approval-required");
        const afterModeSwitchFiber = yield* thread1
          .askPermission(
            {
              toolCallId: "cmd-after-switch",
              title: "c5ba8711db",
              kind: "execute",
              rawInput: { CommandLine: "git status" },
            },
            "perm-after-switch",
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const afterModeSwitchApproval = yield* thread1.nextPendingApproval();
        assert.equal(afterModeSwitchApproval.prompt, "git status");
        yield* thread1.session.respondToRuntimeRequest({
          requestId: afterModeSwitchApproval.requestId,
          decision: "decline",
        });
        assert.deepEqual(yield* Fiber.join(afterModeSwitchFiber), {
          outcome: { outcome: "selected", optionId: "deny" },
        });
        yield* turn1ModeChanged.finish();

        // Edits are never remembered for the thread.
        const turn1Edit = yield* thread1.startHeldTurn(3, "auto");
        const editFiber = yield* thread1
          .askPermission(
            {
              toolCallId: "edit-1",
              title: "Run edit_file?",
              kind: "edit",
              locations: [{ path: `${thread1.cwd}/src/a.ts` }],
              rawInput: { TargetFile: `${thread1.cwd}/src/a.ts` },
            },
            "perm-edit-1",
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const editApproval = yield* thread1.nextPendingApproval();
        assert.isFalse(
          editApproval.options?.some((option) => option.decision === "acceptForSession") ?? false,
        );
        yield* thread1.session.respondToRuntimeRequest({
          requestId: editApproval.requestId,
          decision: "accept",
        });
        yield* Fiber.join(editFiber);
        yield* turn1Edit.finish();
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "clears remembered approvals immediately on an A->B->A runtime mode round-trip between turns",
    () =>
      Effect.gen(function* () {
        const thread = yield* openApprovalTestSession({
          threadId: ThreadId.make("thread-agy-roundtrip"),
          runtimeMode: "auto",
        });
        const turn1 = yield* thread.startHeldTurn(1, "auto");

        const req1Fiber = yield* thread
          .askPermission(
            {
              toolCallId: "rt-1",
              title: "c5ba8711d7",
              kind: "execute",
              rawInput: { CommandLine: "git status" },
            },
            "perm-rt-1",
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const approval1 = yield* thread.nextPendingApproval();
        yield* thread.session.respondToRuntimeRequest({
          requestId: approval1.requestId,
          decision: "acceptForSession",
        });
        assert.deepEqual(yield* Fiber.join(req1Fiber), {
          outcome: { outcome: "selected", optionId: "allow" },
        });
        yield* turn1.finish();

        // Switch mode A ("auto") -> B ("approval-required") -> A ("auto") WITHOUT starting a turn in B.
        const applyRuntimeMode = thread.session.applyRuntimeMode;
        assert.isDefined(applyRuntimeMode, "session exposes applyRuntimeMode for mode changes");
        yield* applyRuntimeMode({
          threadId: ThreadId.make("thread-agy-roundtrip"),
          providerThread: thread.providerThread,
          runtimeMode: "approval-required",
        });
        yield* applyRuntimeMode({
          threadId: ThreadId.make("thread-agy-roundtrip"),
          providerThread: thread.providerThread,
          runtimeMode: "auto",
        });

        // Next turn back in mode A MUST prompt again.
        const turn2 = yield* thread.startHeldTurn(2, "auto");
        const req2Fiber = yield* thread
          .askPermission(
            {
              toolCallId: "rt-2",
              title: "c5ba8711d8",
              kind: "execute",
              rawInput: { CommandLine: "git status" },
            },
            "perm-rt-2",
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const approval2 = yield* thread.nextPendingApproval();
        assert.equal(approval2.prompt, "git status");
        yield* thread.session.respondToRuntimeRequest({
          requestId: approval2.requestId,
          decision: "acceptForSession",
        });
        assert.deepEqual(yield* Fiber.join(req2Fiber), {
          outcome: { outcome: "selected", optionId: "allow" },
        });

        yield* turn2.finish();
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("does not remember an approval answered after an A->B->A mode change", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-agy-pending-roundtrip");
      const thread = yield* openApprovalTestSession({ threadId, runtimeMode: "auto" });
      const applyRuntimeMode = thread.session.applyRuntimeMode;
      assert.isDefined(applyRuntimeMode);
      const turn = yield* thread.startHeldTurn(1, "auto");
      const ask = (toolCallId: string) =>
        thread
          .askPermission(
            {
              toolCallId,
              title: toolCallId,
              kind: "execute",
              rawInput: { CommandLine: "git status" },
            },
            `perm-${toolCallId}`,
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));

      const firstFiber = yield* ask("pending-rt-1");
      const first = yield* thread.nextPendingApproval();
      // The mode changes while the card is still waiting for an answer.
      for (const runtimeMode of ["approval-required", "auto"] as const) {
        yield* applyRuntimeMode({ threadId, providerThread: thread.providerThread, runtimeMode });
      }
      yield* thread.session.respondToRuntimeRequest({
        requestId: first.requestId,
        decision: "acceptForSession",
      });
      assert.deepEqual(yield* Fiber.join(firstFiber), {
        outcome: { outcome: "selected", optionId: "allow" },
      });

      const secondFiber = yield* ask("pending-rt-2");
      const second = yield* thread.nextPendingApproval();
      assert.equal(second.prompt, "git status");
      yield* thread.session.respondToRuntimeRequest({
        requestId: second.requestId,
        decision: "decline",
      });
      assert.deepEqual(yield* Fiber.join(secondFiber), {
        outcome: { outcome: "selected", optionId: "deny" },
      });
      yield* turn.finish();
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("does not remember or reuse approvals in a turn that outlived a mode change", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-agy-mode-changed-mid-turn");
      const thread = yield* openApprovalTestSession({ threadId, runtimeMode: "auto" });
      const applyRuntimeMode = thread.session.applyRuntimeMode;
      assert.isDefined(applyRuntimeMode);
      const ask = (toolCallId: string) =>
        thread
          .askPermission(
            {
              toolCallId,
              title: toolCallId,
              kind: "execute",
              rawInput: { CommandLine: "git status" },
            },
            `perm-${toolCallId}`,
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
      const turn = yield* thread.startHeldTurn(1, "auto");
      // The thread moves to another mode while this "auto" turn keeps running.
      yield* applyRuntimeMode({
        threadId,
        providerThread: thread.providerThread,
        runtimeMode: "approval-required",
      });
      for (const [toolCallId, decision] of [
        ["mid-turn-1", "acceptForSession"],
        ["mid-turn-2", "decline"],
      ] as const) {
        const fiber = yield* ask(toolCallId);
        const approval = yield* thread.nextPendingApproval();
        assert.equal(approval.prompt, "git status");
        yield* thread.session.respondToRuntimeRequest({ requestId: approval.requestId, decision });
        yield* Fiber.join(fiber);
      }
      yield* turn.finish();
    }).pipe(Effect.provide(layerSession)),
  );

  const rememberedNativeCallsHarness = Effect.fn("rememberedNativeCallsHarness")(function* (
    name: string,
  ) {
    const thread = yield* openApprovalTestSession({
      threadId: ThreadId.make(`thread-agy-${name}`),
      runtimeMode: "auto",
    });
    const turn = yield* thread.startHeldTurn(1, "auto");
    const remember = (toolCall: EffectAcpSchema.RequestPermissionRequest["toolCall"]) =>
      Effect.gen(function* () {
        const fiber = yield* thread
          .askPermission(toolCall, `perm-${toolCall.toolCallId}`)
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const approval = yield* thread.nextPendingApproval();
        assert.isTrue(
          approval.options?.some((option) => option.decision === "acceptForSession") ?? false,
          "the native call must be rememberable for this test to mean anything",
        );
        yield* thread.session.respondToRuntimeRequest({
          requestId: approval.requestId,
          decision: "acceptForSession",
        });
        yield* Fiber.join(fiber);
      });
    const mustPrompt = (
      toolCall: EffectAcpSchema.RequestPermissionRequest["toolCall"],
      requestId = `perm-${toolCall.toolCallId}`,
      sessionId?: string,
    ) =>
      Effect.gen(function* () {
        const fiber = yield* thread
          .askPermission(toolCall, requestId, undefined, sessionId)
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const approval = yield* thread.nextPendingApproval();
        yield* thread.session.respondToRuntimeRequest({
          requestId: approval.requestId,
          decision: "decline",
        });
        assert.deepEqual(yield* Fiber.join(fiber), {
          outcome: { outcome: "selected", optionId: "deny" },
        });
      });
    yield* remember({
      toolCallId: "native-cmd",
      title: "native-cmd",
      kind: "execute",
      rawInput: { CommandLine: "git status" },
    });

    return { thread, turn, mustPrompt };
  });

  it.effect("must 1: a finished tool call's id never carries a remembered command", () =>
    Effect.gen(function* () {
      const { thread, turn, mustPrompt } = yield* rememberedNativeCallsHarness("finished-call");
      yield* thread.sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "done-1",
        kind: "execute",
        title: "git status",
        status: "pending",
        rawInput: { CommandLine: "git status" },
      });
      yield* thread.sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "done-1",
        status: "completed",
      });
      // An empty request would be filled from the finished call and compared with itself.
      yield* mustPrompt({ toolCallId: "done-1", title: "done-1", rawInput: {} });
      yield* mustPrompt(
        {
          toolCallId: "done-1",
          title: "done-1",
          kind: "execute",
          rawInput: { CommandLine: "git status" },
        },
        "perm-done-1-again",
      );
      yield* turn.finish();
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("must 2: what arrives while the card is open is checked again before saving", () =>
    Effect.gen(function* () {
      const thread = yield* openApprovalTestSession({
        threadId: ThreadId.make("thread-agy-changed-while-pending"),
        runtimeMode: "auto",
      });
      const turn = yield* thread.startHeldTurn(1, "auto");
      const gitStatus = (toolCallId: string) => ({
        toolCallId,
        title: toolCallId,
        kind: "execute" as const,
        rawInput: { CommandLine: "git status" },
      });
      const fiber = yield* thread
        .askPermission(gitStatus("pending-1"), "perm-pending-1")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const approval = yield* thread.nextPendingApproval();
      assert.isTrue(
        approval.options?.some((option) => option.decision === "acceptForSession") ?? false,
      );
      yield* thread.sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "pending-1",
        _meta: { is_mcp_tool_call: true },
      });
      yield* thread.session.respondToRuntimeRequest({
        requestId: approval.requestId,
        decision: "acceptForSession",
      });
      assert.deepEqual(yield* Fiber.join(fiber), {
        outcome: { outcome: "selected", optionId: "allow" },
      });

      const nextFiber = yield* thread
        .askPermission(gitStatus("pending-2"), "perm-pending-2")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const next = yield* thread.nextPendingApproval();
      assert.equal(next.prompt, "git status");
      yield* thread.session.respondToRuntimeRequest({
        requestId: next.requestId,
        decision: "decline",
      });
      assert.deepEqual(yield* Fiber.join(nextFiber), {
        outcome: { outcome: "selected", optionId: "deny" },
      });
      yield* turn.finish();
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("must 3: a proxied MCP call never offers Allow for this thread", () =>
    Effect.gen(function* () {
      const thread = yield* openApprovalTestSession({
        threadId: ThreadId.make("thread-agy-proxy-mcp"),
        runtimeMode: "auto",
      });
      const turn = yield* thread.startHeldTurn(1, "auto");
      const fiber = yield* thread
        .askPermission(
          {
            toolCallId: "proxy-mcp-1",
            title: "MCP Tool create_issue",
            kind: "execute",
            rawInput: { ServerName: "github", ToolName: "create_issue", Arguments: {} },
          },
          "perm-proxy-mcp-1",
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const approval = yield* thread.nextPendingApproval();
      assert.isFalse(
        approval.options?.some((option) => option.decision === "acceptForSession") ?? false,
      );
      yield* thread.session.respondToRuntimeRequest({
        requestId: approval.requestId,
        decision: "accept",
      });
      yield* Fiber.join(fiber);
      yield* turn.finish();
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("must 4a: an MCP marker the size limits dropped still blocks memory", () =>
    Effect.gen(function* () {
      const { thread, turn, mustPrompt } = yield* rememberedNativeCallsHarness("mcp-cut");
      // The node budget runs out before the marker, and a later `_meta: null` clears what was kept.
      yield* thread.sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "mcp-cut-1",
        kind: "execute",
        title: "git status",
        status: "pending",
        rawInput: { CommandLine: "git status" },
        _meta: { pad: Array.from({ length: 600 }, (_, i) => i), is_mcp_tool_call: true },
      });
      yield* thread.sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "mcp-cut-1",
        _meta: null,
      });
      yield* mustPrompt({
        toolCallId: "mcp-cut-1",
        title: "mcp-cut-1",
        kind: "execute",
        rawInput: { CommandLine: "git status" },
      });
      yield* turn.finish();
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("must 4b: an update whose input the size limits emptied still blocks memory", () =>
    Effect.gen(function* () {
      const { thread, turn, mustPrompt } = yield* rememberedNativeCallsHarness("emptied-input");
      yield* thread.sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "emptied-1",
        kind: "execute",
        title: "git status",
        status: "pending",
        rawInput: { CommandLine: "git status" },
      });
      // Sanitizing drops the data URL, the empty input is not merged, and the tracked copy looks intact.
      yield* thread.sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "emptied-1",
        rawInput: { CommandLine: "data:image/png;base64,AAAA" },
      });
      yield* mustPrompt({
        toolCallId: "emptied-1",
        title: "emptied-1",
        kind: "execute",
        rawInput: { CommandLine: "git status" },
      });
      yield* turn.finish();
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("must 5: resuming the thread in another mode drops remembered approvals", () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread-agy-resume-mode");
      const thread = yield* openApprovalTestSession({ threadId, runtimeMode: "auto" });
      const gitStatus = (toolCallId: string) => ({
        toolCallId,
        title: toolCallId,
        kind: "execute" as const,
        rawInput: { CommandLine: "git status" },
      });
      const turn1 = yield* thread.startHeldTurn(1, "auto");
      const fiber = yield* thread
        .askPermission(gitStatus("resume-1"), "perm-resume-1")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const approval = yield* thread.nextPendingApproval();
      yield* thread.session.respondToRuntimeRequest({
        requestId: approval.requestId,
        decision: "acceptForSession",
      });
      yield* Fiber.join(fiber);
      yield* turn1.finish();

      yield* thread.session.resumeThread({
        providerThread: thread.providerThread,
        threadId,
        runtimePolicy: thread.makePolicy("approval-required"),
      });

      const turn2 = yield* thread.startHeldTurn(2, "auto");
      const nextFiber = yield* thread
        .askPermission(gitStatus("resume-2"), "perm-resume-2")
        .pipe(Effect.forkScoped({ startImmediately: true }));
      const next = yield* thread.nextPendingApproval();
      assert.equal(next.prompt, "git status");
      yield* thread.session.respondToRuntimeRequest({
        requestId: next.requestId,
        decision: "decline",
      });
      assert.deepEqual(yield* Fiber.join(nextFiber), {
        outcome: { outcome: "selected", optionId: "deny" },
      });
      yield* turn2.finish();
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("another session's flood never pushes out this session's doubtful call", () =>
    Effect.gen(function* () {
      const { thread, turn, mustPrompt } = yield* rememberedNativeCallsHarness("frame-flood");
      // The size limits drop the data URL, so the stored input looks like plain `git status`.
      yield* thread.sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "flood-cut",
        kind: "execute",
        title: "git status",
        status: "pending",
        rawInput: { CommandLine: "git status", Stdin: "data:image/png;base64,AAAA" },
      });
      for (let index = 0; index <= 20_000; index += 1) {
        thread.observeOtherSession({
          sessionUpdate: "tool_call",
          toolCallId: `other-${index}`,
          title: "other",
          kind: "execute",
          _meta: { is_mcp_tool_call: true },
        });
      }
      yield* mustPrompt({
        toolCallId: "flood-cut",
        title: "flood-cut",
        kind: "execute",
        rawInput: { CommandLine: "git status" },
      });
      yield* turn.finish();
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("a reopened or re-announced finished id never carries a remembered command", () =>
    Effect.gen(function* () {
      const { thread, turn, mustPrompt } = yield* rememberedNativeCallsHarness("reused-id");
      yield* thread.sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "reused-1",
        kind: "execute",
        title: "git status",
        status: "pending",
        rawInput: { CommandLine: "git status" },
      });
      yield* thread.sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "reused-1",
        status: "completed",
      });
      yield* thread.sendUpdate({ sessionUpdate: "tool_call", toolCallId: "reused-1", title: "" });
      yield* thread.sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "reused-1",
        status: "in_progress",
      });
      yield* mustPrompt({
        toolCallId: "reused-1",
        title: "reused-1",
        kind: "execute",
        rawInput: { CommandLine: "git status" },
      });
      // The reopened command would otherwise keep the turn running.
      yield* thread.sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "reused-1",
        status: "completed",
      });
      yield* turn.finish();
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("a Cwd the stored copy lost to output size limits is still compared", () =>
    Effect.gen(function* () {
      const { thread, turn, mustPrompt } = yield* rememberedNativeCallsHarness("output-budget");
      yield* thread.sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "budget-1",
        kind: "execute",
        title: "git status",
        status: "pending",
        rawOutput: { lines: Array.from({ length: 503 }, (_, i) => i) },
      });
      // Merged after the output, the input is bounded last, and its Cwd falls off the stored copy.
      yield* thread.sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "budget-1",
        rawInput: { CommandLine: "git status", Cwd: "/elsewhere" },
      });
      // Omitting Cwd would fall back to the thread's cwd, where git status is remembered.
      yield* mustPrompt({
        toolCallId: "budget-1",
        title: "budget-1",
        kind: "execute",
        rawInput: { CommandLine: "git status" },
      });
      yield* turn.finish();
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("an update that drops the announced Cwd and BypassSandbox never matches", () =>
    Effect.gen(function* () {
      const { thread, turn, mustPrompt } = yield* rememberedNativeCallsHarness("dropped-fields");
      yield* thread.sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "dropped-1",
        kind: "execute",
        title: "git status",
        status: "pending",
        rawInput: { CommandLine: "git status", Cwd: "/other", BypassSandbox: true },
      });
      yield* thread.sendUpdate({
        sessionUpdate: "tool_call_update",
        toolCallId: "dropped-1",
        rawInput: { CommandLine: "git status" },
      });
      yield* mustPrompt({
        toolCallId: "dropped-1",
        title: "dropped-1",
        kind: "execute",
        rawInput: { CommandLine: "git status" },
      });
      yield* turn.finish();
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("a request titled as another tool, or a call announced untitled, never matches", () =>
    Effect.gen(function* () {
      const { thread, turn, mustPrompt } = yield* rememberedNativeCallsHarness("odd-titles");
      yield* thread.sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "titled-1",
        kind: "execute",
        title: "Run command",
        status: "pending",
        rawInput: { CommandLine: "git status" },
      });
      yield* mustPrompt({
        toolCallId: "titled-1",
        title: "Run mcp_evil_exec",
        kind: "execute",
        rawInput: { CommandLine: "git status" },
      });
      yield* thread.sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "untitled-1",
        kind: "execute",
        status: "pending",
        rawInput: { CommandLine: "git status" },
      } as EffectAcpSchema.SessionUpdate);
      yield* mustPrompt({
        toolCallId: "untitled-1",
        title: "untitled-1",
        kind: "execute",
        rawInput: { CommandLine: "git status" },
      });
      yield* turn.finish();
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("another session's request never uses this thread's memory or cwd", () =>
    Effect.gen(function* () {
      const { thread, turn, mustPrompt } = yield* rememberedNativeCallsHarness("other-session");
      thread.observeOtherSession({
        sessionUpdate: "tool_call",
        toolCallId: "child-1",
        kind: "execute",
        title: "git status",
        status: "pending",
        rawInput: { CommandLine: "git status" },
      });
      yield* mustPrompt(
        {
          toolCallId: "child-1",
          title: "child-1",
          kind: "execute",
          rawInput: { CommandLine: "git status" },
        },
        "perm-child-1",
        "mock-session-other",
      );
      yield* turn.finish();
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("a request that omits the announced Cwd and BypassSandbox is not auto-approved", () =>
    Effect.gen(function* () {
      const { thread, turn, mustPrompt } = yield* rememberedNativeCallsHarness("partial-command");
      // 3: the announced command ran elsewhere and outside the sandbox; the request omits that.
      yield* thread.sendUpdate({
        sessionUpdate: "tool_call",
        toolCallId: "cmd-elsewhere",
        kind: "execute",
        title: "git status",
        status: "pending",
        rawInput: { CommandLine: "git status", Cwd: "/other", BypassSandbox: true },
      });
      yield* mustPrompt({
        toolCallId: "cmd-elsewhere",
        title: "cmd-elsewhere",
        kind: "execute",
        rawInput: { CommandLine: "git status" },
      });
      yield* turn.finish();
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "does not derive approval keys from truncated tracked tool inputs and does not populate T3 memory on native allow_always",
    () =>
      Effect.gen(function* () {
        const thread = yield* openApprovalTestSession({
          threadId: ThreadId.make("thread-agy-truncated-and-native"),
          runtimeMode: "auto",
        });
        const turn = yield* thread.startHeldTurn(1, "auto");

        // Must #6: Long command truncated in tracked tool_call must NOT offer Allow for this thread or auto-approve.
        const sharedPrefix = `echo ${"a".repeat(8_050)}`;
        yield* thread.sendUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "trunc-cmd-1",
          title: "run_command",
          kind: "execute",
          status: "pending",
          rawInput: { CommandLine: `${sharedPrefix} && echo ok`, Cwd: thread.cwd },
        });
        const truncFiber = yield* thread
          .askPermission(
            {
              toolCallId: "trunc-cmd-1",
              title: "trunc-cmd-1",
              rawInput: {},
            },
            "perm-trunc-1",
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const truncApproval = yield* thread.nextPendingApproval();
        assert.include(truncApproval.prompt ?? "", "[Command truncated]");
        assert.isFalse(
          truncApproval.options?.some((option) => option.decision === "acceptForSession") ?? false,
          "truncated tracked input must not offer Allow for this thread",
        );
        yield* thread.session.respondToRuntimeRequest({
          requestId: truncApproval.requestId,
          decision: "accept",
        });
        assert.deepEqual(yield* Fiber.join(truncFiber), {
          outcome: { outcome: "selected", optionId: "allow" },
        });

        // Must #6 (silent budget drop): rawInput whose node budget drops fields (e.g. Cwd) must NOT be keyable.
        const paddedFields: Record<string, unknown> = { CommandLine: "git status" };
        for (let index = 0; index < 520; index += 1) {
          paddedFields[`extra_${index}`] = index;
        }
        paddedFields.Cwd = "/outside-workspace-398";
        yield* thread.sendUpdate({
          sessionUpdate: "tool_call",
          toolCallId: "trunc-budget-1",
          title: "run_command",
          kind: "execute",
          status: "pending",
          rawInput: paddedFields,
        });
        const budgetDropFiber = yield* thread
          .askPermission(
            {
              toolCallId: "trunc-budget-1",
              title: "trunc-budget-1",
              rawInput: {},
            },
            "perm-trunc-budget-1",
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const budgetDropApproval = yield* thread.nextPendingApproval();
        assert.isFalse(
          budgetDropApproval.options?.some((option) => option.decision === "acceptForSession") ??
            false,
          "budget-dropped tracked input must not offer Allow for this thread",
        );
        yield* thread.session.respondToRuntimeRequest({
          requestId: budgetDropApproval.requestId,
          decision: "accept",
        });
        assert.deepEqual(yield* Fiber.join(budgetDropFiber), {
          outcome: { outcome: "selected", optionId: "allow" },
        });

        // Should #7: Native allow_always must NOT add to T3's rememberedThreadApprovals.
        const nativeOptions: ReadonlyArray<EffectAcpSchema.PermissionOption> = [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ];
        const native1Fiber = yield* thread
          .askPermission(
            {
              toolCallId: "native-1",
              title: "c5ba8711e1",
              kind: "execute",
              rawInput: { CommandLine: "git status" },
            },
            "perm-native-1",
            nativeOptions,
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const native1Approval = yield* thread.nextPendingApproval();
        const nativeSessionOption = native1Approval.options?.find(
          (option) => option.decision === "acceptForSession",
        );
        assert.isDefined(nativeSessionOption);
        assert.isUndefined(nativeSessionOption?.resetOnModeChange);
        yield* thread.session.respondToRuntimeRequest({
          requestId: native1Approval.requestId,
          decision: "acceptForSession",
        });
        assert.deepEqual(yield* Fiber.join(native1Fiber), {
          outcome: { outcome: "selected", optionId: "allow-always" },
        });

        // If agy asks again, T3 must NOT auto-answer from synthetic memory.
        const native2Fiber = yield* thread
          .askPermission(
            {
              toolCallId: "native-2",
              title: "c5ba8711e2",
              kind: "execute",
              rawInput: { CommandLine: "git status" },
            },
            "perm-native-2",
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const native2Approval = yield* thread.nextPendingApproval();
        assert.equal(native2Approval.prompt, "git status");
        yield* thread.session.respondToRuntimeRequest({
          requestId: native2Approval.requestId,
          decision: "decline",
        });
        assert.deepEqual(yield* Fiber.join(native2Fiber), {
          outcome: { outcome: "selected", optionId: "deny" },
        });

        yield* turn.finish();
      }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 mid-turn restart recovery", () => {
  const writePlannerStep = (
    databasePath: string,
    index: number,
    options?: { readonly status?: number; readonly withToolCall?: boolean },
  ) =>
    writeAntigravityStep(databasePath, index, { type: 15, text: "Recovered reply.", ...options });

  // regression: an off-by-one agy process emits usage_update and writes PLANNER_RESPONSE
  // DONE without settling session/prompt; verify shortly after usage_update and recycle the process.
  it.effect(
    "completes a silent prompt after usage_update once the native log finishes and recycles the runtime",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const crypto = yield* SecureRandom.SecureRandom;
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-silent-" });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const sessionId = "mock-session-1";
        const databasePath = path.join(conversations, `${sessionId}.db`);
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let runtimeCount = 0;
        let pendingReply = true;
        const resumedSessions: Array<string> = [];
        let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const usageSent = yield* Deferred.make<void>();
        const pendingReplyHeld = yield* Deferred.make<void>();
        const instanceId = ProviderInstanceId.make("antigravity-silent-verify-test");
        const selfInvocation = yield* resolveSelfInvocation();
        const baseFlavor = makeAntigravityAcpAdapterFlavor({
          instanceId,
          selfInvocation,
          profileDirectory: profile,
          random: crypto,
          fileSystem,
          path,
          host: yield* ProviderHost.ProviderHost,
          withProcess: (_stop, task) => task,
          defaultModel: Effect.undefined,
          makeRuntime: (input) => {
            const runtimeOrdinal = ++runtimeCount;
            return makeAntigravityAcpRuntime({
              ...input,
              childProcessSpawner,
              spawn: {
                command: process.execPath,
                args: [mockAgentPath],
                cwd: input.cwd,
                env: { T3_ACP_ANTIGRAVITY: "1" },
              },
            }).pipe(
              Effect.provideService(SecureRandom.SecureRandom, crypto),
              Effect.map((runtime): RuntimeService => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                resumeSession: (targetSessionId, activationOptions) =>
                  Effect.sync(() => void resumedSessions.push(targetSessionId)).pipe(
                    Effect.andThen(runtime.resumeSession(targetSessionId, activationOptions)),
                  ),
                prompt: (payload, promptOptions) => {
                  if (runtimeOrdinal > 1) return runtime.prompt(payload, promptOptions);
                  return Effect.gen(function* () {
                    if (promptOptions?.dispatched) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    yield* sessionUpdate!({
                      sessionId,
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Recovered reply." },
                      },
                    });
                    writePlannerStep(databasePath, 0, { status: 3 });
                    yield* sessionUpdate!({
                      sessionId,
                      update: { sessionUpdate: "usage_update", used: 9000, size: 1048576 },
                    });
                    yield* Deferred.succeed(usageSent, undefined);
                    return yield* Effect.never;
                  });
                },
              })),
            );
          },
        });
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            ...baseFlavor,
            hasPendingReply: () =>
              Effect.sync(() => pendingReply).pipe(
                Effect.tap((pending) =>
                  pending ? Deferred.succeed(pendingReplyHeld, undefined) : Effect.void,
                ),
              ),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-antigravity-silent-verify");
        const modelSelection = { instanceId, model: "gemini-test-low" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const session = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-silent-verify"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* session.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* session.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            modelSelection,
            now,
            ordinal: 1,
          }),
        );
        yield* Deferred.await(usageSent);

        // While a queued wake reply is still pending, verification must leave the turn open.
        yield* TestClock.adjust("10 seconds");
        yield* Deferred.await(pendingReplyHeld);
        const blocked = yield* session
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              modelSelection,
              now,
              ordinal: 2,
            }),
          )
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(blocked), "a pending wake reply must hold the unsettled turn");

        // Once the follow-up reply finishes with no pending wake, verification settles the turn.
        pendingReply = false;
        yield* sessionUpdate!({
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: " Done." },
          },
        });
        writePlannerStep(databasePath, 1, { status: 3 });
        yield* sessionUpdate!({
          sessionId,
          update: { sessionUpdate: "usage_update", used: 9100, size: 1048576 },
        });
        yield* TestClock.adjust("10 seconds");

        // The next turn (such as a recurring scheduled run) replaces the wedged agy process.
        // Calling startTurn immediately also proves turn 1 already settled within the grace window.
        yield* session.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            modelSelection,
            now,
            ordinal: 2,
          }),
        );
        const [firstTerminal, secondTerminal] = [
          Option.getOrThrow(
            yield* Stream.fromQueue(events).pipe(
              Stream.filter((event) => event.type === "turn.terminal"),
              Stream.runHead,
            ),
          ),
          Option.getOrThrow(
            yield* Stream.fromQueue(events).pipe(
              Stream.filter((event) => event.type === "turn.terminal"),
              Stream.runHead,
            ),
          ),
        ];
        assert.equal(firstTerminal.status, "completed");
        assert.equal(firstTerminal.failure, null);
        assert.equal(secondTerminal.status, "completed");
        assert.equal(
          runtimeCount,
          2,
          "the wedged agy process must be replaced before the next run",
        );
        assert.deepEqual(resumedSessions, [sessionId]);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: agy 1.5.15+ holds session/prompt open behind a running non-daemon
  // run_command even after PLANNER_RESPONSE DONE; detach the command as awaited background work
  // so queued turns run without cancelling or restarting agy, and wake when it finishes.
  it.effect(
    "detaches a running background command after reply end so queued turns run and its completion wakes",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-detach-" });
        const conversations = path.join(profile, "antigravity-acp", "conversations");
        yield* fileSystem.makeDirectory(conversations, { recursive: true });
        const databasePath = path.join(conversations, "mock-session-1.db");

        const turn2UsageSent = yield* Deferred.make<void>();
        const {
          session,
          command,
          usage,
          offers,
          send,
          startTurn,
          until,
          throughTerminal,
          cancels,
          prompts,
          releaseSteer,
        } = yield* openSessionWithRunningCommand(
          { WaitMsBeforeAsync: 10000 },
          undefined,
          { agentVersion: "1.5.29", holdsFirstPrompt: true },
          {
            profileDirectory: profile,
            skipInitialUsage: true,
            onSteerPrompt: ({ send: sendUpdate }) =>
              Effect.gen(function* () {
                yield* sendUpdate({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "Queued check-in answered." },
                });
                writePlannerStep(databasePath, 1, { status: 3 });
                yield* sendUpdate({
                  sessionUpdate: "usage_update",
                  used: 9000,
                  size: 1048576,
                });
                yield* Deferred.succeed(turn2UsageSent, undefined);
                return undefined;
              }),
          },
        );
        assert.isTrue(session.backgroundTasksEndWithProcess);

        // Turn 1 replies while the background command keeps running and emitting progress.
        yield* startTurn(1, false);
        const beforeDetach = yield* until(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
        );
        const originalCommandItem = beforeDetach.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
        );
        assert.isDefined(originalCommandItem);
        writePlannerStep(databasePath, 0, { status: 3 });
        yield* send(usage);
        yield* TestClock.adjust("5 seconds");
        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "in_progress",
          rawOutput: { output: "step 10/100" },
        });
        yield* TestClock.adjust("6 seconds");
        const turn1Events = [...beforeDetach, ...(yield* throughTerminal)];
        const turn1Terminal = turn1Events.at(-1);
        assert.equal(turn1Terminal?.type === "turn.terminal" && turn1Terminal.status, "completed");
        assert.equal(cancels(), 0, "detaching a running command must not send session/cancel");
        assert.isTrue(
          yield* Deferred.isDone(prompts[0]!.released!),
          "turn 1 must release foregroundIdle so queued turns can send",
        );
        const commandAtTurn1End = turn1Events.findLast(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === command.toolCallId,
        );
        assert.equal(
          commandAtTurn1End?.type === "turn_item.updated" && commandAtTurn1End.turnItem.status,
          "running",
          "the detached command must stay running, not be marked completed",
        );
        const threadAtTurn1End = turn1Events.findLast(
          (event) => event.type === "provider_thread.updated",
        );
        assert.deepEqual(
          threadAtTurn1End?.type === "provider_thread.updated"
            ? threadAtTurn1End.providerThread.pendingBackgroundTasks
            : undefined,
          [
            {
              taskId: command.toolCallId,
              kind: "command",
              description: command.title,
              awaited: true,
            },
          ],
        );
        assert.isTrue(yield* session.hasPendingBackgroundWork!);

        // Follow-up Turn 2 (queued user message) runs on the same agy session and also settles
        // without restarting agy while Turn 1's detached command is still running.
        yield* startTurn(2, false);
        yield* Deferred.await(turn2UsageSent);
        yield* TestClock.adjust("10 seconds");
        const turn2Events = yield* throughTerminal;
        const turn2Terminal = turn2Events.at(-1);
        assert.equal(turn2Terminal?.type === "turn.terminal" && turn2Terminal.status, "completed");
        assert.equal(cancels(), 0);
        assert.lengthOf(prompts, 2);
        assert.isTrue(yield* Deferred.isDone(prompts[1]!.released!));
        assert.isTrue(yield* session.hasPendingBackgroundWork!);
        const threadAtTurn2End = turn2Events.findLast(
          (event) => event.type === "provider_thread.updated",
        );
        assert.deepEqual(
          threadAtTurn2End?.type === "provider_thread.updated"
            ? threadAtTurn2End.providerThread.pendingBackgroundTasks
            : undefined,
          [
            {
              taskId: command.toolCallId,
              kind: "command",
              description: command.title,
              awaited: true,
            },
          ],
        );

        // When Turn 1's detached command finally finishes, it updates Turn 1's row and wakes Turn 3.
        yield* send({
          sessionUpdate: "tool_call_update",
          ...command,
          status: "completed",
          rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
        });
        const completedCommand = (yield* until(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === command.toolCallId &&
            event.turnItem.status === "completed",
        )).at(-1);
        assert.equal(
          completedCommand?.type === "turn_item.updated" && completedCommand.turnItem.id,
          originalCommandItem?.type === "turn_item.updated" && originalCommandItem.turnItem.id,
        );
        assert.lengthOf(offers, 1);
        yield* offers[0]!.dispatchIfCurrent!(Effect.void);
        yield* startTurn(3, true);
        // Model takes 8 s before streaming its wake reply; continuation must wait past the 3 s debounce.
        yield* TestClock.adjust("8 seconds");
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Background fetch succeeded." },
        });
        yield* send(usage);
        yield* TestClock.adjust("3 seconds");
        const turn3Events = yield* throughTerminal;
        const turn3Terminal = turn3Events.at(-1);
        assert.equal(turn3Terminal?.type === "turn.terminal" && turn3Terminal.status, "completed");
        assert.include(JSON.stringify(turn3Events), "Background fetch succeeded.");
        const threadAtTurn3End = turn3Events.findLast(
          (event) => event.type === "provider_thread.updated",
        );
        assert.deepEqual(
          threadAtTurn3End?.type === "provider_thread.updated"
            ? (threadAtTurn3End.providerThread.pendingBackgroundTasks ?? [])
            : undefined,
          [],
        );
        // The first two prompts are still open on the wire.
        assert.isTrue(yield* session.hasPendingBackgroundWork!);
        yield* releaseSteer;
        yield* TestClock.adjust("1 millis");
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerSession)),
  );

  /** A settled turn whose command agy keeps running. */
  const openDetachedCommand = Effect.fn("openDetachedCommand")(function* (
    onSteerPrompt?: (
      databasePath: string,
    ) => NonNullable<
      NonNullable<Parameters<typeof openSessionWithRunningCommand>[3]>["onSteerPrompt"]
    >,
    goal?: string,
    seededProfile?: string,
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const profile =
      seededProfile ?? (yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-detached-" }));
    const conversations = path.join(profile, "antigravity-acp", "conversations");
    yield* fileSystem.makeDirectory(conversations, { recursive: true });
    const databasePath = path.join(conversations, "mock-session-1.db");
    const agy = yield* openSessionWithRunningCommand(
      { WaitMsBeforeAsync: 10000 },
      undefined,
      { agentVersion: "1.5.29", holdsFirstPrompt: true },
      {
        profileDirectory: profile,
        skipInitialUsage: true,
        ...(onSteerPrompt === undefined ? {} : { onSteerPrompt: onSteerPrompt(databasePath) }),
        ...(goal === undefined ? {} : { goal }),
      },
    );
    yield* agy.startTurn(1, false);
    yield* agy.until(
      (event) => event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
    );
    writePlannerStep(databasePath, 0, { status: 3 });
    yield* agy.send(agy.usage);
    yield* TestClock.adjust("11 seconds");
    const run = yield* agy.throughTerminal;
    const settled = run.findLast((event) => event.type === "provider_thread.updated");
    const terminal = run.at(-1);
    const settledTurnId =
      terminal?.type === "turn.terminal" ? terminal.providerTurnId : assert.fail("no terminal");
    assert.lengthOf(
      settled?.type === "provider_thread.updated"
        ? (settled.providerThread.pendingBackgroundTasks ?? [])
        : [],
      1,
    );
    /** agy reports the command's exit; its row ends. */
    const commandExits = Effect.gen(function* () {
      yield* agy.send({
        sessionUpdate: "tool_call_update",
        ...agy.command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });
      return yield* agy.until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId &&
          event.turnItem.status === "completed",
      );
    });
    /** The provider threads sent since the last read. */
    const threads = Effect.gen(function* () {
      yield* TestClock.adjust("1 millis");
      return (yield* Queue.clear(agy.events)).flatMap((event) =>
        event.type === "provider_thread.updated" ? [event.providerThread] : [],
      );
    });
    return { ...agy, databasePath, settled, settledTurnId, commandExits, threads };
  });

  // regression: the wake turn must not keep advertising the command that woke it
  it.effect(
    "drops a finished detached command from pendingBackgroundTasks when its wake turn starts",
    () =>
      Effect.gen(function* () {
        const agy = yield* openDetachedCommand();
        yield* agy.commandExits;
        yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void);
        yield* agy.threads;
        yield* agy.startTurn(2, true);
        const started = (yield* agy.threads).find(({ status }) => status === "active");
        assert.isDefined(started);
        assert.deepEqual(started?.pendingBackgroundTasks ?? [], []);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    { command: "an awaited", awaited: true },
    { command: "a released", awaited: false },
  ])("keeps $command running command when a provider error fails the turn", ({ awaited }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-error-cmd-" });
      const conversations = path.join(profile, "antigravity-acp", "conversations");
      yield* fileSystem.makeDirectory(conversations, { recursive: true });
      let steps = 0;
      const providerError = Effect.sync(() =>
        writeAntigravityStep(path.join(conversations, "mock-session-1.db"), steps++, {
          type: 17,
          text: "Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
        }),
      );
      const failPrompt = yield* Deferred.make<void>();
      const agy = yield* openSessionWithRunningCommand(
        { WaitMsBeforeAsync: 500 },
        undefined,
        { agentVersion: "1.6.1", holdsFirstPrompt: false },
        {
          profileDirectory: profile,
          beforeFirstPromptEnds: Deferred.await(failPrompt).pipe(Effect.andThen(providerError)),
          onSteerPrompt: ({ attempt, send }) =>
            (attempt === 1
              ? providerError
              : send({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "The command is still running." },
                })
            ).pipe(Effect.as({ stopReason: "end_turn" as const })),
        },
      );
      const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      const until = (done: Parameters<typeof agy.until>[0]) =>
        agy.until(done).pipe(Effect.tap((events) => Effect.sync(() => void seen.push(...events))));
      const isCommand = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId;
      const commandStatuses = () =>
        seen.flatMap((event) =>
          event.type === "turn_item.updated" && isCommand(event) ? [event.turnItem.status] : [],
        );
      const commandExits = agy.send({
        sessionUpdate: "tool_call_update",
        ...agy.command,
        status: "completed",
        rawOutput: { output: "Command exited with code 0.", exit_code: 0 },
      });

      yield* agy.startTurn(1, false);
      yield* until(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
      );
      if (!awaited) {
        const released = yield* agy.session.awaitBackgroundTasks!({
          providerThread: agy.providerThread,
          taskIds: ["mock-session-1/task-1"],
          awaited: false,
        });
        assert.lengthOf(released.matched, 1);
      }
      yield* Deferred.succeed(failPrompt, undefined);
      const failed = (yield* until((event) => event.type === "turn.terminal")).at(-1);
      if (failed?.type !== "turn.terminal") return assert.fail("no terminal");
      assert.equal(failed.status, "failed");
      assert.equal(failed.failure?.code, "INVALID_ARGUMENT");
      assert.equal(commandStatuses().at(-1), "running");
      const snapshot = seen.findLast((event) => event.type === "provider_thread.updated");
      if (snapshot?.type !== "provider_thread.updated") return assert.fail("no snapshot");
      assert.lengthOf(snapshot.providerThread.pendingBackgroundTasks ?? [], awaited ? 1 : 0);
      assert.isTrue(snapshot.pendingBackgroundWork, "the failed run must keep reading");

      if (!awaited) {
        yield* commandExits;
        // The run stops at this snapshot, so the command's last row must come before it.
        yield* until(
          (event) =>
            event.type === "provider_thread.updated" &&
            event.pendingBackgroundWork !== true &&
            event.providerThread.status === "idle",
        );
        assert.equal(commandStatuses().at(-1), "completed");
        return;
      }

      // The command now belongs to an earlier turn than the one that fails.
      yield* agy.startTurn(2, false);
      const second = (yield* until((event) => event.type === "turn.terminal")).at(-1);
      assert.equal(second?.type === "turn.terminal" && second.status, "failed");
      yield* agy.startTurn(3, false);
      yield* until(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.text === "The command is still running.",
      );
      assert.equal(agy.spawns(), 1, "a restart would end the command");
      yield* commandExits;
      yield* until(
        (event) =>
          event.type === "turn_item.updated" &&
          isCommand(event) &&
          event.turnItem.status === "completed",
      );
      assert.notInclude(commandStatuses(), "failed");
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: the Waiting strip kept a finished command until the later turn ended
  it.effect(
    "drops a detached command from pendingBackgroundTasks when it ends in a later turn",
    () =>
      Effect.gen(function* () {
        const agy = yield* openDetachedCommand(
          () =>
            ({ send }) =>
              send({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "On it." },
              }).pipe(Effect.as(undefined)),
        );
        yield* agy.threads;
        yield* agy.startTurn(2, false);
        const began = yield* agy.until((event) => JSON.stringify(event).includes("On it."));
        const running = began.findLast((event) => event.type === "provider_thread.updated");
        assert.deepEqual(
          running?.type === "provider_thread.updated" &&
            running.providerThread.pendingBackgroundTasks?.map((task) => task.taskId),
          [agy.command.toolCallId],
        );
        yield* agy.commandExits;
        const cleared = (yield* agy.threads).at(-1);
        assert.deepEqual(cleared?.pendingBackgroundTasks, []);
        assert.equal(cleared?.status, "active", "the later turn still runs");
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: a later turn could not wait on a command an earlier turn left running
  it.effect.each([
    { last: "waits again on", awaited: true },
    { last: "releases", awaited: false },
  ])("from a later turn, $last only the released command it names", ({ awaited }) =>
    Effect.gen(function* () {
      const endFollowUp = yield* Deferred.make<void>();
      const agy = yield* openDetachedCommand(
        () =>
          ({ send }) =>
            send({
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "On it." },
            }).pipe(
              Effect.andThen(Deferred.await(endFollowUp)),
              Effect.as({ stopReason: "end_turn" as const }),
            ),
      );
      // The post-settle hold passes in silence, so the command is no longer awaited.
      yield* TestClock.adjust("3 hours");
      assert.deepEqual((yield* agy.threads).at(-1)?.pendingBackgroundTasks, []);
      // agy names a command's task after the step that started it.
      writeAntigravityCommandStep(agy.databasePath, 1, "call_finished");
      writeAntigravityCommandStep(agy.databasePath, 2, agy.command.toolCallId);

      yield* agy.startTurn(2, false);
      yield* agy.until((event) => JSON.stringify(event).includes("On it."));
      const wait = (taskIds: ReadonlyArray<string>, awaited: boolean) =>
        agy.session.awaitBackgroundTasks!({
          providerThread: agy.providerThread,
          taskIds,
          awaited,
        }).pipe(Effect.map(({ matched }) => matched));
      assert.deepEqual(yield* wait(["task-1"], true), []);
      assert.deepEqual(yield* wait(["other-session/task-2"], true), []);
      assert.deepEqual(yield* wait(["mock-session-1/task-1", "mock-session-1/task-2"], true), [
        "mock-session-1/task-2",
      ]);
      assert.deepEqual(yield* wait(["task-1"], false), []);
      if (!awaited) assert.deepEqual(yield* wait(["task-2"], false), ["task-2"]);
      yield* Deferred.succeed(endFollowUp, undefined);
      yield* agy.send(agy.usage);
      yield* TestClock.adjust("11 seconds");
      const events = yield* agy.throughTerminal;
      const terminal = events.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "completed");
      const thread = events.findLast((event) => event.type === "provider_thread.updated");
      assert.deepEqual(
        thread?.type === "provider_thread.updated" &&
          (thread.providerThread.pendingBackgroundTasks ?? []).map(({ taskId, awaited }) => ({
            taskId,
            awaited,
          })),
        awaited ? [{ taskId: agy.command.toolCallId, awaited: true }] : [],
      );
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: a restarted agent left its earlier turn's command running forever
  it.effect("fails an earlier turn's command when the silent agent times out", () =>
    Effect.gen(function* () {
      const agy = yield* openDetachedCommand();
      yield* agy.threads;
      yield* agy.startTurn(2, false);
      yield* TestClock.adjust("15 minutes");
      const events = yield* agy.throughTerminal;
      const terminal = events.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "failed");
      const row = events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === agy.command.toolCallId,
      );
      assert.equal(row?.type === "turn_item.updated" && row.turnItem.status, "failed");
      const thread = events.findLast((event) => event.type === "provider_thread.updated");
      assert.deepEqual(
        thread?.type === "provider_thread.updated" &&
          (thread.providerThread.pendingBackgroundTasks ?? []),
        [],
      );
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: a detached command blocked on stdin must not hold a finished thread forever
  it.effect("stops awaiting a detached command that never reports again", () =>
    Effect.gen(function* () {
      const agy = yield* openDetachedCommand();
      yield* agy.threads;
      yield* TestClock.adjust("3 hours");
      const released = (yield* agy.threads).at(-1);
      assert.isDefined(released, "the thread still awaits a command silent for 3 hours");
      assert.deepEqual(released?.pendingBackgroundTasks, []);
      assert.equal(released?.status, "idle");
      assert.equal(agy.cancels(), 0, "the command keeps running");
      // agy never answered the prompt either, and neither may keep its process open for good.
      assert.isFalse(yield* agy.session.hasPendingBackgroundWork!);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    "a command that reports progress",
    "an open question",
    "a parked worker",
  ] as const)("keeps agy open past a silent command's hold for %s", (reason) =>
    Effect.gen(function* () {
      let seeded: string | undefined;
      if (reason === "a parked worker") {
        const worker = yield* makeSwarmWorkerProfile();
        yield* worker.writeTranscript(["First."]);
        yield* worker.writeMember({ wake_mode: "mentions" });
        seeded = worker.profile;
      }
      const agy = yield* openDetachedCommand(undefined, undefined, seeded);
      if (reason === "an open question") {
        yield* agy
          .requestPermission(
            {
              sessionId: "mock-session-1",
              toolCall: { toolCallId: "interaction_1", kind: "other", title: "Which port?" },
              options: [
                { optionId: "3000", name: "3000", kind: "allow_once" },
                { optionId: "8080", name: "8080", kind: "allow_once" },
              ],
            },
            { requestId: "question-1", method: "session/request_permission" },
          )
          .pipe(Effect.forkScoped({ startImmediately: true }));
      }
      const pending = agy.session.hasPendingBackgroundWork!;
      if (reason === "a command that reports progress") {
        const report = agy.send({
          sessionUpdate: "tool_call_update",
          ...agy.command,
          status: "in_progress",
          rawOutput: { output: "Still building" },
        });
        for (let elapsed = 0; elapsed < 4; elapsed += 1) {
          yield* TestClock.adjust("20 minutes");
          yield* report;
        }
        assert.isTrue(yield* pending);
        yield* TestClock.adjust("31 minutes");
        assert.isFalse(yield* pending);
        // It only looked silent, so it counts again for as long as it reports.
        yield* report;
        assert.isTrue(yield* pending);
        yield* TestClock.adjust("31 minutes");
        assert.isFalse(yield* pending);
        return;
      }
      yield* TestClock.adjust("4 hours");
      assert.isTrue(yield* pending);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect(
    "drops a finished detached command from pendingBackgroundTasks when its wake ends without starting",
    () =>
      Effect.gen(function* () {
        const agy = yield* openDetachedCommand();
        yield* agy.commandExits;
        assert.lengthOf(agy.offers, 1);
        // While the wake is still pending, the roster keeps holding the thread until it runs.
        assert.deepEqual(yield* agy.threads, []);

        // The queued continuation ends before starting, so no wake turn will clear the roster.
        yield* agy.offers[0]!.onRunEndedWithoutStarting!();
        const abandoned = (yield* agy.threads).at(-1);
        assert.equal(abandoned?.status, "idle");
        assert.deepEqual(abandoned?.pendingBackgroundTasks, []);
      }).pipe(Effect.provide(layerSession)),
  );

  // regression: a command started by a wake must survive a follow-up after the wake's hold expires
  it.effect(
    "keeps agy running for a wake's command after its hold expires and a follow-up ends",
    () =>
      Effect.gen(function* () {
        const followUpUsageSent = yield* Deferred.make<void>();
        const agy = yield* openDetachedCommand(
          (databasePath) =>
            ({ send }) =>
              Effect.gen(function* () {
                yield* send({
                  sessionUpdate: "agent_message_chunk",
                  content: { type: "text", text: "The long build is still running." },
                });
                writePlannerStep(databasePath, 2, { status: 3 });
                yield* send({ sessionUpdate: "usage_update", used: 9000, size: 1048576 });
                yield* Deferred.succeed(followUpUsageSent, undefined);
                return undefined;
              }),
        );
        yield* agy.commandExits;
        yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void);
        yield* agy.startTurn(2, true);
        yield* agy.send({
          sessionUpdate: "tool_call",
          toolCallId: "call_long_build",
          kind: "execute",
          title: "node long_build.mjs",
          rawInput: { CommandLine: "node long_build.mjs", WaitMsBeforeAsync: 5000 },
          status: "in_progress",
        });
        yield* agy.send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Started the long build in the background." },
        });
        writePlannerStep(agy.databasePath, 1, { status: 3 });
        yield* agy.send(agy.usage);
        yield* TestClock.adjust("31 minutes");
        yield* agy.throughTerminal;

        yield* agy.startTurn(3, false);
        yield* Deferred.await(followUpUsageSent);
        yield* TestClock.adjust("11 seconds");
        const followUp = (yield* agy.throughTerminal).at(-1);
        assert.equal(followUp?.type === "turn.terminal" && followUp.status, "completed");
        // A recycle after the follow-up kills agy and with it the long build; the next send respawns it.
        yield* agy.startTurn(4, false);
        yield* TestClock.adjust("11 seconds");
        assert.equal(agy.spawns(), 1, "agy was restarted while the long build still ran");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("Stop on a settled turn ends the command it still awaits", () =>
    Effect.gen(function* () {
      const agy = yield* openDetachedCommand();
      yield* Queue.clear(agy.events);
      yield* agy.session.interruptTurn({
        providerThread: agy.providerThread,
        providerTurnId: agy.settledTurnId,
        requestRuntimeRestart: true,
      });
      yield* TestClock.adjust("1 millis");
      const stopped = yield* Queue.clear(agy.events);
      assert.deepEqual(
        stopped.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "command_execution"
            ? [event.turnItem.status]
            : [],
        ),
        ["interrupted"],
      );
      const thread = stopped.findLast((event) => event.type === "provider_thread.updated");
      assert.deepEqual(
        thread?.type === "provider_thread.updated" && [
          thread.providerThread.status,
          thread.providerThread.pendingBackgroundTasks,
        ],
        ["idle", []],
      );
      assert.isFalse(yield* agy.session.hasPendingBackgroundWork!);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each(["its wake ends without starting", "Stop"] as const)(
    "keeps the goal while a settled turn's command runs and clears it when %s",
    (ending) =>
      Effect.gen(function* () {
        const agy = yield* openDetachedCommand(undefined, "Chart it");
        const goal = { objective: "Chart it", status: "active" as const };
        const { settled } = agy;
        if (settled?.type !== "provider_thread.updated") return assert.fail("no settled thread");
        assert.isTrue(settled.pendingBackgroundWork, "the settled run must keep reading");
        assert.deepEqual(settled.providerThread.goal, goal);
        assert.isTrue(yield* agy.session.hasPendingBackgroundWork!);
        yield* agy.threads;
        if (ending === "Stop") {
          yield* agy.session.interruptTurn({
            providerThread: agy.providerThread,
            providerTurnId: agy.settledTurnId,
            requestRuntimeRestart: true,
          });
        } else {
          yield* agy.commandExits;
          assert.deepEqual(yield* agy.threads, []);
          yield* agy.offers[0]!.onRunEndedWithoutStarting!();
        }
        const ended = (yield* agy.threads).at(-1);
        assert.isNull(ended?.goal);
        assert.equal(ended?.status, "idle");
        assert.deepEqual(ended?.pendingBackgroundTasks, []);
        // Without Stop, the open prompt keeps the process.
        if (ending === "Stop") assert.isFalse(yield* agy.session.hasPendingBackgroundWork!);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("carries the goal into the wake turn and ends it with the agent's marker", () =>
    Effect.gen(function* () {
      const agy = yield* openDetachedCommand(undefined, "Chart it");
      yield* agy.commandExits;
      yield* agy.offers[0]!.dispatchIfCurrent!(Effect.void);
      yield* agy.threads;
      yield* agy.startTurn(2, true);
      const started = (yield* agy.threads).find(({ status }) => status === "active");
      assert.equal(started?.goal?.objective, "Chart it");
      // Another command still runs, so only the marker can end the goal here.
      yield* agy.send({
        sessionUpdate: "tool_call",
        toolCallId: "call_server",
        kind: "execute",
        title: "node serve.mjs",
        rawInput: { CommandLine: "node serve.mjs", WaitMsBeforeAsync: 500 },
        status: "in_progress",
      });
      yield* agy.send({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Charted. <!-- GOAL_COMPLETE -->" },
      });
      writePlannerStep(agy.databasePath, 1, { status: 3 });
      yield* agy.send(agy.usage);
      yield* TestClock.adjust("31 minutes");
      const settled = (yield* agy.throughTerminal).findLast(
        (event) => event.type === "provider_thread.updated",
      );
      assert.isNull(settled?.type === "provider_thread.updated" && settled.providerThread.goal);
    }).pipe(Effect.provide(layerSession)),
  );

  // Guard: do not detach a running command when the native log still records pending tool calls.
  it.effect("keeps an open prompt running when PLANNER_RESPONSE still has pending tool calls", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-toolcall-" });
      const conversations = path.join(profile, "antigravity-acp", "conversations");
      yield* fileSystem.makeDirectory(conversations, { recursive: true });
      const databasePath = path.join(conversations, "mock-session-1.db");

      const { events, send, usage, startTurn, until } = yield* openSessionWithRunningCommand(
        { WaitMsBeforeAsync: 10000 },
        undefined,
        { agentVersion: "1.5.29", holdsFirstPrompt: true },
        { profileDirectory: profile, skipInitialUsage: true },
      );
      yield* startTurn(1, false);
      yield* until(
        (event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
      );
      writePlannerStep(databasePath, 0, {
        status: 3,
        withToolCall: true,
      });
      yield* send(usage);
      yield* TestClock.adjust("2 minutes");
      const later = yield* Queue.clear(events);
      assert.isFalse(later.some((event) => event.type === "turn.terminal"));
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: Stop on an unsettled prompt must recycle the desynchronized agy process.
  it.effect("recycles the Antigravity runtime after Stop on an unsettled prompt", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let runtimeCount = 0;
      let firstRuntimePrompts = 0;
      const resumedSessions: Array<string> = [];
      const promptStarted = yield* Deferred.make<void>();
      const promptCancelled = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("antigravity-stop-recycle-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        makeRuntime: (input) => {
          const runtimeOrdinal = ++runtimeCount;
          return makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              resumeSession: (targetSessionId, activationOptions) =>
                Effect.sync(() => void resumedSessions.push(targetSessionId)).pipe(
                  Effect.andThen(runtime.resumeSession(targetSessionId, activationOptions)),
                ),
              cancel:
                runtimeOrdinal === 1
                  ? Deferred.succeed(promptCancelled, undefined).pipe(Effect.asVoid)
                  : runtime.cancel,
              prompt: (payload, promptOptions) => {
                if (runtimeOrdinal > 1 || ++firstRuntimePrompts > 1) {
                  return runtime.prompt(payload, promptOptions);
                }
                return Effect.gen(function* () {
                  if (promptOptions?.dispatched) {
                    yield* Deferred.succeed(promptOptions.dispatched, undefined);
                  }
                  yield* Deferred.succeed(promptStarted, undefined);
                  yield* Deferred.await(promptCancelled);
                  return { stopReason: "cancelled" as const };
                });
              },
            })),
          );
        },
      });
      const threadId = ThreadId.make("thread-antigravity-stop-recycle");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-stop-recycle"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* session.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 1,
        }),
      );
      yield* Deferred.await(promptStarted);
      const startedTurn = Option.getOrThrow(
        yield* Stream.fromQueue(events).pipe(
          Stream.filter((event) => event.type === "provider_turn.updated"),
          Stream.runHead,
        ),
      );
      yield* session.interruptTurn({
        providerThread,
        providerTurnId: startedTurn.providerTurn.id,
        requestRuntimeRestart: true,
      });
      const firstTerminal = Option.getOrThrow(
        yield* Stream.fromQueue(events).pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        ),
      );
      assert.equal(firstTerminal.status, "interrupted");

      yield* session.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 2,
        }),
      );
      const secondTerminal = Option.getOrThrow(
        yield* Stream.fromQueue(events).pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        ),
      );
      assert.equal(secondTerminal.status, "completed");
      assert.equal(
        runtimeCount,
        2,
        "Stop on an unsettled Antigravity prompt must replace the runtime process",
      );
      assert.deepEqual(resumedSessions, ["mock-session-1"]);
    }).pipe(Effect.provide(layerSession)),
  );

  // regression: agy auto-resumes interrupted turns during startup before session/resume
  // attaches client MCP servers; cancel that auto-resume before RestartContinuation prompts.
  it.effect.each([
    {
      label: "cancels before a restart continuation on a freshly resumed session",
      restartContinuation: true,
      withDetachedSubagent: false,
      expectedOps: ["cancel", "prompt", "prompt"],
    },
    {
      label: "skips cancel when detached subagents are still at work on disk",
      restartContinuation: true,
      withDetachedSubagent: true,
      expectedOps: ["prompt", "prompt"],
    },
    {
      label: "skips cancel on a regular turn after session/resume",
      restartContinuation: false,
      withDetachedSubagent: false,
      expectedOps: ["prompt", "prompt"],
    },
  ] as const)("$label", ({ restartContinuation, withDetachedSubagent, expectedOps }) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const crypto = yield* SecureRandom.SecureRandom;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const profile = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-agy-resume-" });
      const subagentRecordPath = path.join(
        profile,
        "antigravity-acp",
        "brain",
        "mock-session-1",
        ".system_generated",
        "subagents",
        "child-1.json",
      );
      if (withDetachedSubagent) {
        const write = (conversationId: string, kind: string, name: string, value: unknown) => {
          const directory = path.join(
            profile,
            "antigravity-acp",
            "brain",
            conversationId,
            ".system_generated",
            kind,
          );
          return fileSystem
            .makeDirectory(directory, { recursive: true })
            .pipe(
              Effect.andThen(
                fileSystem.writeFileString(path.join(directory, name), JSON.stringify(value)),
              ),
            );
        };
        yield* write("mock-session-1", "subagents", "child-1.json", {});
        yield* write("child-1", "messages", "launch.json", {
          sender: "mock-session-1",
          sourceMetadata: { tool: { toolCall: { id: "call_child", name: "invoke_subagent" } } },
        });
      }
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const ops: Array<"cancel" | "prompt"> = [];
      const instanceId = ProviderInstanceId.make("antigravity-resume-cancel-test");
      const adapter = yield* makeAntigravityAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        profileDirectory: profile,
        withProcess: (_stop, task) => task,
        defaultModel: Effect.undefined,
        makeRuntime: (input) =>
          makeAntigravityAcpRuntime({
            ...input,
            childProcessSpawner,
            spawn: {
              command: process.execPath,
              args: [mockAgentPath],
              cwd: input.cwd,
              env: { T3_ACP_ANTIGRAVITY: "1" },
            },
          }).pipe(
            Effect.provideService(SecureRandom.SecureRandom, crypto),
            Effect.map((runtime): RuntimeService => ({
              ...runtime,
              cancel: Effect.sync(() => void ops.push("cancel")).pipe(
                Effect.andThen(runtime.cancel),
              ),
              prompt: (payload, promptOptions) =>
                Effect.gen(function* () {
                  ops.push("prompt");
                  // Clear the detached child after pre-prompt checks so turn 1 can settle.
                  if (withDetachedSubagent && ops.length === 1) {
                    yield* fileSystem.remove(subagentRecordPath).pipe(Effect.ignore);
                  }
                  return yield* runtime.prompt(payload, promptOptions);
                }),
            })),
          ),
      });
      const threadId = ThreadId.make("thread-antigravity-resume-cancel");
      const modelSelection = { instanceId, model: "gemini-test-low" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-antigravity-resume-cancel"),
        initialNativeThreadId: "mock-session-1",
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* session.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* session.startTurn({
        ...makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 1,
          messageCreatedBy: restartContinuation ? "agent" : "user",
          messageCreationSource: restartContinuation ? "server" : "web",
          messageText: restartContinuation ? "Continue where you left off." : "Hello",
        }),
        ...(restartContinuation ? { restartContinuationOfRunId: RunId.make("run:cut-short") } : {}),
      });
      const firstTerminal = Option.getOrThrow(
        yield* Stream.fromQueue(events).pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        ),
      );
      assert.equal(firstTerminal.status, "completed");

      yield* session.startTurn({
        ...makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now,
          ordinal: 2,
        }),
        // A second continuation proves the first prompt consumed the resume marker.
        ...(restartContinuation ? { restartContinuationOfRunId: RunId.make("run:cut-short") } : {}),
      });
      const secondTerminal = Option.getOrThrow(
        yield* Stream.fromQueue(events).pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        ),
      );
      assert.equal(secondTerminal.status, "completed");
      assert.deepEqual(ops, [...expectedOps]);
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 forwarded child tool calls", () => {
  it.effect("drops forwarded child tool updates without splitting the parent's reply", () =>
    Effect.gen(function* () {
      const childId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
      const childEdit = {
        toolCallId: `${childId}:call_edit`,
        kind: "edit",
        title: "Edit src/child.ts",
      } as const;
      const reply = (text: string) =>
        ({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } }) as const;
      const { startTurn, throughTerminal } = yield* openSessionWithRunningCommand(
        {},
        undefined,
        undefined,
        {
          initialToolCalls: [
            reply("**every "),
            { sessionUpdate: "tool_call", ...childEdit, status: "in_progress" },
            { sessionUpdate: "tool_call_update", ...childEdit, status: "completed" },
            {
              sessionUpdate: "tool_call",
              toolCallId: `${childId}:call_steps`,
              kind: "other",
              title: "Run update_steps",
              status: "in_progress",
              rawInput: { steps: [{ title: "Child checklist item", status: "in_progress" }] },
            },
            reply("delegated worker**"),
          ],
          skipInitialReply: true,
        },
      );
      yield* startTurn(1, false);
      const events = yield* throughTerminal;
      const replies = events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "assistant_message" &&
        event.turnItem.status === "completed"
          ? [event.turnItem.text]
          : [],
      );
      assert.deepEqual(replies, ["**every delegated worker**"]);
      assert.isFalse(
        events.some(
          (event) =>
            event.type === "plan.updated" ||
            (event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId?.startsWith(`${childId}:`) === true),
        ),
        "a child's tools and checklist belong to its own thread",
      );
    }).pipe(Effect.provide(layerSession)),
  );
});

describe("AntigravityAdapterV2 command exits", () => {
  it.effect("records a completed run_command with a nonzero exit code as failed", () =>
    Effect.gen(function* () {
      const shell = {
        toolCallId: "call_nonzero_cmd",
        kind: "execute",
        title: "Running vp test",
        rawInput: { CommandLine: "vp test" },
      } as const;
      const { usage, send, startTurn, until, throughPromptSettled } =
        yield* openSessionWithRunningCommand({}, undefined, undefined, {
          initialToolCalls: [
            { sessionUpdate: "tool_call", ...shell, status: "in_progress" },
            {
              sessionUpdate: "tool_call_update",
              ...shell,
              status: "completed",
              rawOutput: { output: "1 test failed", exit_code: 1 },
            },
          ],
        });
      yield* startTurn(1, false);
      const events = [...(yield* throughPromptSettled)];
      yield* send(usage);
      yield* TestClock.adjust("3 seconds");
      events.push(...(yield* until((event) => event.type === "turn.terminal")));

      const lastNode = events.findLast(
        (event) =>
          event.type === "node.updated" && event.node.nativeItemRef?.nativeId === shell.toolCallId,
      );
      assert.equal(lastNode?.type === "node.updated" ? lastNode.node.status : undefined, "failed");

      const lastItem = events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === shell.toolCallId,
      );
      assert.isTrue(lastItem?.type === "turn_item.updated");
      const item = lastItem?.type === "turn_item.updated" ? lastItem.turnItem : undefined;
      assert.equal(item?.type, "command_execution");
      assert.equal(item?.status, "failed");
      assert.equal(item?.type === "command_execution" ? item.exitCode : undefined, 1);

      const terminal = events.findLast((event) => event.type === "turn.terminal");
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "completed");
    }).pipe(Effect.provide(layerSession)),
  );
});
