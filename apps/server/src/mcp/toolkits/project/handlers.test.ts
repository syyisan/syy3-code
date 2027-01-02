// @effect-diagnostics nodeBuiltinImport:off - a directory junction needs no privilege on Windows.
import * as NodeFSP from "node:fs/promises";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  GitCommandError,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  type ServerProvider,
  type Project as ProjectRecord,
  type ModelSelection,
  type ProjectScript,
  type RuntimeMode,
  type OrchestrationV2ThreadShell,
  ThreadId,
  VcsRepositoryDetectionError,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import * as DocumentText from "../../../provider/DocumentText.ts";
import { OrchestratorRuntimeModeAboveCeilingError } from "../../../orchestration-v2/Orchestrator.ts";
import * as ThreadImportService from "../../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as ProjectCloneTracker from "../../../project/ProjectCloneTracker.ts";
import * as ManagedProjectFolders from "../../../project/ManagedProjectFolders.ts";
import * as WorkspacePaths from "../../../workspace/WorkspacePaths.ts";
import * as HandoffImport from "../../../peer/handoff/HandoffImport.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as SourceControlProviderRegistry from "../../../sourceControl/SourceControlProviderRegistry.ts";
import * as Repositories from "../../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../../vcs/VcsProcess.ts";
import * as LaunchNotices from "../../LaunchNotices.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ProjectHandlers from "./handlers.ts";
import { ProjectToolkit } from "./tools.ts";

const clientLaunchHarness = (input: {
  readonly runtimeModeCeiling: RuntimeMode;
  readonly pullRequests?: boolean;
  readonly linked?: boolean;
  readonly defaultRuntimeMode?: RuntimeMode;
  readonly newWorktreesStartFromOrigin?: boolean;
  readonly defaultThreadEnvMode?: "local" | "worktree";
  readonly fallbackModel?: ModelSelection;
  readonly providers?: readonly ServerProvider[];
  /** The folders scanned for models. */
  readonly scanned?: Array<string>;
  /** Where Settings saves a project's model; the legacy project field stays null. */
  readonly overrideModel?: ModelSelection;
  readonly overrideScripts?: readonly ProjectScript[];
  readonly overrideThreadEnvMode?: "local" | "worktree";
  /** The environment's default model, for a project without its own, turned off in the model list. */
  readonly hiddenEnvironmentModel?: ModelSelection;
  readonly defaultAutoPull?: boolean;
  readonly launched: Array<ThreadLaunch.ThreadLaunchInput>;
  readonly workspaceRoot?: string;
  readonly checkWorktreeBase?: ThreadLaunch.ThreadLaunchService["Service"]["checkWorktreeBase"];
  readonly hostedAppUrl?: string;
  /** The orchestrator refuses the new thread's mode, as under a managed ceiling. */
  readonly refusedByCeiling?: true;
  /** A thread making the call, instead of a client. */
  readonly callerThread?: OrchestrationV2ThreadShell;
  /** The launched thread's first run ends with this status as soon as something waits for it. */
  readonly firstRunEnds?: "completed" | "failed";
  /** Runs while something waits for that run, before it ends. */
  readonly whileWaiting?: Effect.Effect<void>;
  /** A linked environment the call can name. */
  readonly forwarding?: Partial<PeerForwarding.PeerForwarding["Service"]>;
  readonly onDispatch?: (
    command: Parameters<ThreadManagement.ThreadManagementServiceShape["dispatch"]>[0],
  ) => Effect.Effect<void>;
}) => {
  const projectId = ProjectId.make("project:client-target");
  const modelSelection = {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    model: "claude-opus",
  };
  // The project's own default model, which a test can clear between launches.
  const projectDefaults: { model: ModelSelection | null } = {
    model:
      input.overrideModel === undefined && input.hiddenEnvironmentModel === undefined
        ? modelSelection
        : null,
  };
  const layerServices = Layer.mergeAll(
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed(input.providers ?? []),
      refreshWorkspaceSnapshot: ({ cwd }) =>
        Effect.sync(() => {
          input.scanned?.push(cwd);
          return input.providers ?? [];
        }),
    }),
    ServerSettings.layerTest({
      fallbackModelSelection: input.fallbackModel ?? null,
      ...(input.hiddenEnvironmentModel === undefined
        ? {}
        : {
            defaultModelSelection: input.hiddenEnvironmentModel,
            providerModelPreferences: {
              [input.hiddenEnvironmentModel.instanceId]: {
                hiddenModels: [input.hiddenEnvironmentModel.model],
                modelOrder: [],
              },
            },
          }),
      ...(input.defaultAutoPull === undefined ? {} : { defaultAutoPull: input.defaultAutoPull }),
      ...(input.defaultRuntimeMode === undefined
        ? {}
        : { defaultRuntimeMode: input.defaultRuntimeMode }),
      ...(input.newWorktreesStartFromOrigin === undefined
        ? {}
        : { newWorktreesStartFromOrigin: input.newWorktreesStartFromOrigin }),
      ...(input.defaultThreadEnvMode === undefined
        ? {}
        : { defaultThreadEnvMode: input.defaultThreadEnvMode }),
      ...(input.overrideModel === undefined && input.overrideThreadEnvMode === undefined
        ? {}
        : {
            projectSettingsFolded: true,
            projectSettingsOverrides: {
              [projectId]: {
                ...(input.overrideModel === undefined
                  ? {}
                  : { defaultModelSelection: input.overrideModel }),
                ...(input.overrideThreadEnvMode === undefined
                  ? {}
                  : { defaultThreadEnvMode: input.overrideThreadEnvMode }),
                ...(input.overrideScripts === undefined
                  ? {}
                  : { defaultProjectScripts: input.overrideScripts }),
              },
            },
          }),
    }),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("environment"),
      requestNamespace: "client:session-1",
      thread:
        input.callerThread === undefined
          ? undefined
          : {
              threadId: input.callerThread.id,
              providerSessionId: "provider-session-caller",
              providerInstanceId: input.callerThread.modelSelection.instanceId,
            },
      client:
        input.callerThread === undefined
          ? {
              sessionId: "session-1",
              label: "Claude Code",
              access: input.runtimeModeCeiling,
              ...(input.linked ? { linked: true } : {}),
              hostedAppUrl: input.hostedAppUrl,
            }
          : undefined,
      issuedAt: 0,
      capabilities: new Set([
        "orchestration" as const,
        ...(input.pullRequests ? ["pull-requests" as const] : []),
      ]),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      waitForThread: ({ threadId, runId }) =>
        (input.whileWaiting ?? Effect.void).pipe(
          Effect.as({
            threadId,
            run: { id: runId, status: input.firstRunEnds },
            timedOut: false,
          } as unknown as ThreadManagement.ThreadManagementWaitResult),
        ),
      dispatch: (command) =>
        (input.onDispatch?.(command) ?? Effect.void).pipe(Effect.as({} as never)),
      getThreadEventSequence: () => Effect.succeed(0),
      streamStoredEventsFrom: () => Stream.empty,
      // A thread exists once a launch started it.
      getThreadShell: (threadId) => {
        if (input.callerThread?.id === threadId) return Effect.succeed(input.callerThread);
        const launch = input.launched.find((candidate) => candidate.threadId === threadId);
        return Effect.succeed(
          launch === undefined
            ? null
            : ({
                id: launch.threadId,
                projectId: launch.projectId,
                modelSelection: launch.modelSelection,
                deletedAt: null,
              } as unknown as OrchestrationV2ThreadShell),
        );
      },
    }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      checkWorktreeBase: input.checkWorktreeBase ?? (() => Effect.void),
      launch: (launch) => {
        input.launched.push(launch);
        if (input.refusedByCeiling) {
          return Effect.fail(
            new ThreadLaunch.ThreadLaunchError({
              operation: "create-thread",
              commandId: launch.commandId,
              projectId: launch.projectId,
              cause: new OrchestratorRuntimeModeAboveCeilingError({
                commandId: launch.commandId,
                threadId: launch.threadId ?? ThreadId.make("thread:refused"),
                refused: "mode",
                runtimeMode: launch.runtimeMode,
                maxRuntimeMode: "approval-required",
                organization: "Example Corp",
              }),
            }),
          );
        }
        return Effect.succeed({
          threadId: launch.threadId,
          projection: {
            thread: {
              id: launch.threadId,
              projectId: launch.projectId,
              title: launch.title,
              modelSelection: launch.modelSelection,
            },
            runs:
              input.firstRunEnds === undefined
                ? []
                : [
                    {
                      id: `run:${launch.threadId}`,
                      userMessageId: launch.initialMessage?.messageId,
                      status: "running",
                    },
                  ],
          },
          resumed: false,
        } as unknown as ThreadLaunch.ThreadLaunchResult);
      },
    }),
    Layer.mock(Project.ProjectService)({
      getById: (id) =>
        Effect.succeed(
          id === projectId
            ? Option.some({
                id,
                workspaceRoot: input.workspaceRoot ?? "/projects/client-target",
                defaultModelSelection: projectDefaults.model,
              } as unknown as ProjectRecord)
            : Option.none(),
        ),
      workspaceScanDirectory: Effect.succeed,
    }),
    Layer.mock(PeerForwarding.PeerForwarding)(input.forwarding ?? {}),
    Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
      namedProjectsRoot: "/projects",
      isScratchProject: () => Effect.succeed(false),
    }),
    DocumentText.layer.pipe(Layer.provideMerge(NodeServices.layer)),
  ).pipe(
    Layer.provideMerge(GitVcsDriver.layer),
    Layer.provideMerge(VcsProcess.layer),
    Layer.provideMerge(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-client-launch-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  // Build this once around a test that awaits a notice: its waits end with the layer.
  const layerDependencies = LaunchNotices.layer.pipe(
    Layer.provide(
      Layer.merge(
        SqlitePersistence.layerMemory,
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("environment")),
        }),
      ),
    ),
    Layer.provideMerge(layerServices),
  );
  return { projectId, modelSelection, projectDefaults, dependencies: layerDependencies };
};

it.effect(
  "a client launches with the project's default model and mode, capped at its ceiling",
  () =>
    Effect.gen(function* () {
      const launchWith = Effect.fn("test.launchWith")(function* (
        runtimeModeCeiling: RuntimeMode,
        defaultRuntimeMode: RuntimeMode,
        params: {
          readonly title: string;
          readonly generateTitle?: boolean;
          readonly message?: string;
          readonly outputSchema?: { readonly type: "object" };
          readonly runtimeMode?: RuntimeMode;
          readonly targeted?: false;
          readonly overrideModel?: ModelSelection;
          readonly hostedAppUrl?: string;
          readonly refusedByCeiling?: true;
        },
      ) {
        const { targeted, overrideModel, hostedAppUrl, refusedByCeiling, ...input } = params;
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, modelSelection, dependencies } = clientLaunchHarness({
          runtimeModeCeiling,
          defaultRuntimeMode,
          launched,
          ...(overrideModel === undefined ? {} : { overrideModel }),
          ...(hostedAppUrl === undefined ? {} : { hostedAppUrl }),
          ...(refusedByCeiling === undefined ? {} : { refusedByCeiling }),
        });
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        const result = yield* toolkit
          .handle("t3_thread_launch", targeted === false ? input : { ...input, projectId })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
        return { result: result.at(-1)?.result, launched, projectId, modelSelection };
      });

      const belowCeiling = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        message: "Fix the bug",
      });
      expect(belowCeiling.result).toMatchObject({
        projectId: belowCeiling.projectId,
        modelSelection: belowCeiling.modelSelection,
        link: `[Fix](t3-thread://v2/environment/${belowCeiling.launched[0]?.threadId})`,
      });
      expect(belowCeiling.launched[0]?.runtimeMode).toBe("approval-required");
      expect(belowCeiling.launched[0]?.initialMessage?.senderThreadId).toBeUndefined();
      expect(belowCeiling.launched[0]?.generateTitle).toBeUndefined();
      expect(belowCeiling.launched[0]?.titleRenamed).toBe(true);

      const titled = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        generateTitle: true,
        message: "Fix the bug",
      });
      expect(titled.launched[0]).toMatchObject({ title: "Fix", generateTitle: true });
      expect(titled.launched[0]?.titleRenamed).toBeUndefined();

      for (const message of [undefined, "", " \n "]) {
        const idleTitled = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          generateTitle: true,
          ...(message === undefined ? {} : { message }),
        });
        expect(idleTitled.result).toMatchObject({ code: "invalid_request" });
        expect(idleTitled.launched).toHaveLength(0);
      }

      // Clients that fill every optional field send a blank `message`: the thread starts idle.
      for (const message of ["", " \n "]) {
        const idle = yield* launchWith("full-access", "full-access", { title: "Fix", message });
        expect(idle.launched).toHaveLength(1);
        expect(idle.launched[0]?.initialMessage).toBeUndefined();
        const schemaWithoutAsk = yield* launchWith("full-access", "full-access", {
          title: "Fix",
          message,
          outputSchema: { type: "object" },
        });
        expect(schemaWithoutAsk.result).toMatchObject({ code: "invalid_request" });
        expect(schemaWithoutAsk.launched).toHaveLength(0);
      }

      const aboveCeiling = yield* launchWith("auto-accept-edits", "full-access", {
        title: "Fix",
        hostedAppUrl: "https://t3.example.com",
      });
      expect(aboveCeiling.launched[0]?.runtimeMode).toBe("auto-accept-edits");
      expect(aboveCeiling.result).toMatchObject({
        link: `https://t3.example.com/threads/environment/${encodeURIComponent(aboveCeiling.launched[0]?.threadId ?? "")}`,
      });

      const requested = yield* launchWith("full-access", "approval-required", {
        title: "Fix",
        runtimeMode: "auto",
      });
      expect(requested.launched[0]?.runtimeMode).toBe("auto");

      const escalated = yield* launchWith("auto-accept-edits", "auto-accept-edits", {
        title: "Fix",
        runtimeMode: "full-access",
      });
      expect(escalated.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(escalated.launched).toHaveLength(0);

      const untargeted = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        targeted: false,
      });
      expect(untargeted.result).toMatchObject({ code: "target_required" });

      const overrideModel = {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-settings",
      };
      const fromSettings = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        overrideModel,
      });
      expect(fromSettings.launched[0]?.modelSelection).toEqual(overrideModel);

      // An administrator's ceiling the orchestrator enforces is named, not reported as unavailable.
      const managed = yield* launchWith("full-access", "full-access", {
        title: "Fix",
        refusedByCeiling: true,
      });
      expect(managed.result).toMatchObject({
        code: "invalid_request",
        message: "Example Corp limits threads to Supervised.",
      });
    }),
);

/** As the real one answers a move that names its project. */
const toNamedProject: HandoffImport.HandoffImport["Service"]["destination"] = ({ projectId }) =>
  projectId === undefined ? Effect.die("no project") : Effect.succeed({ projectId });

it.effect("a launch steps an inherited mode down to the provider's, and refuses one it lacks", () =>
  Effect.gen(function* () {
    // Pi offers no Auto; a mode a provider lacks would run as Supervised.
    const pi = ProviderInstanceId.make("pi");
    const launchPi = Effect.fn("test.launchPi")(function* (runtimeMode?: RuntimeMode) {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        providers: [
          {
            instanceId: pi,
            driver: ProviderDriverKind.make("pi"),
            enabled: true,
            installed: true,
            status: "ready",
            version: null,
            auth: { status: "authenticated" },
            checkedAt: "2026-01-01T00:00:00Z",
            models: [],
            slashCommands: [],
            skills: [],
            supportedRuntimeModes: ["approval-required", "auto-accept-edits", "full-access"],
          },
        ],
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = yield* toolkit
        .handle("t3_thread_launch", {
          projectId,
          title: "Fix",
          modelSelection: { instanceId: pi, model: "pi-model" },
          ...(runtimeMode === undefined ? {} : { runtimeMode }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      return { result: result.at(-1)?.result, launched };
    });

    const inherited = yield* launchPi();
    expect(inherited.launched[0]?.runtimeMode).toBe("auto-accept-edits");

    const requested = yield* launchPi("auto");
    expect(requested.result).toMatchObject({ code: "invalid_request" });
    expect(requested.launched).toHaveLength(0);

    const offered = yield* launchPi("approval-required");
    expect(offered.launched[0]?.runtimeMode).toBe("approval-required");
  }),
);

it.effect("launches a review only with PR access and a recognized URL", () =>
  Effect.gen(function* () {
    const url = "https://github.com/Acme/App/pull/42";
    const launchReview = Effect.fn("test.launchReview")(function* (
      reviewPullRequest: string,
      pullRequests: boolean,
      environmentId?: EnvironmentId,
    ) {
      const forwarded: Array<unknown> = [];
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, modelSelection, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
        pullRequests,
        forwarding: {
          call: (_scope, _tool, _environmentId, params) =>
            Effect.sync(() => {
              forwarded.push(params);
              return {
                threadId: "thread:elsewhere",
                projectId: "project:elsewhere",
                modelSelection: { instanceId: "codex", model: "gpt-5.4" },
                runId: null,
                status: null,
              } as never;
            }),
        },
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = yield* toolkit
        .handle("t3_thread_launch", {
          projectId,
          modelSelection,
          title: "Review",
          reviewPullRequest,
          ...(environmentId === undefined ? {} : { environmentId }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      return { result: result.at(-1)?.result, launched, forwarded };
    });

    const denied = yield* launchReview(url, false);
    expect(denied.result).toMatchObject({ code: "capability_denied" });
    expect(denied.launched).toHaveLength(0);

    const elsewhere = EnvironmentId.make("elsewhere");
    const deniedElsewhere = yield* launchReview(url, false, elsewhere);
    expect(deniedElsewhere.result).toMatchObject({ code: "capability_denied" });
    expect(deniedElsewhere.forwarded).toHaveLength(0);
    const sentElsewhere = yield* launchReview(url, true, elsewhere);
    expect(sentElsewhere.forwarded).toMatchObject([{ reviewPullRequest: url }]);

    const notAPullRequest = yield* launchReview("https://github.com/Acme/App/issues/42", true);
    expect(notAPullRequest.result).toMatchObject({ code: "invalid_request" });
    expect(notAPullRequest.launched).toHaveLength(0);

    const review = yield* launchReview(url, true);
    expect(review.launched[0]?.reviewPullRequest).toEqual({
      host: "github.com",
      repository: "acme/app",
      number: 42,
      url,
    });
  }),
);

it.effect("a worker launched by a thread starts with that thread's tool overrides", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const toolOverrides = { mcpServers: { github: true }, skills: { "grill-me": false } };
    const { projectId, modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      callerThread: {
        id: ThreadId.make("thread:bot"),
        projectId: ProjectId.make("project:client-target"),
        modelSelection: {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          model: "claude-opus",
        },
        runtimeMode: "full-access",
        interactionMode: "default",
        toolOverrides,
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        activeRunId: "run:bot",
        archivedAt: null,
        deletedAt: null,
      } as unknown as OrchestrationV2ThreadShell,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    yield* toolkit
      .handle("t3_thread_launch", { projectId, title: "Worker", modelSelection })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(launched[0]?.toolOverrides).toEqual(toolOverrides);
  }),
);

it.effect("a launch with a model its provider does not advertise creates no thread", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [
        driver === "claudeAgent"
          ? {
              slug: "claude-opus",
              name: "Opus",
              aliases: ["opus"],
              isCustom: false,
              capabilities: null,
            }
          : { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: null },
      ],
      slashCommands: [],
      skills: [],
      // The project folder's own provider config adds a model the machine catalog lacks.
      workspaceSnapshots:
        driver === "codex"
          ? [
              {
                cwd: "/projects/client-target",
                checkedAt: "2026-01-01T00:00:00Z",
                slashCommands: [],
                skills: [],
                models: [
                  { slug: "gpt-5.4", name: "GPT", isCustom: false, capabilities: null },
                  { slug: "folder-local", name: "Local", isCustom: false, capabilities: null },
                ],
              },
            ]
          : [],
    }));
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      providers,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchWith = (instanceId: string, model: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((result) => result.at(-1)?.result),
          Effect.provide(dependencies),
        );

    for (const [instanceId, model] of [
      ["claudeAgent", "claude-unadvertised"],
      ["codex", "opus"],
    ] as const) {
      expect(yield* launchWith(instanceId, model)).toMatchObject({
        code: "model_unavailable",
        message: expect.stringContaining(
          `Model ${model} is not advertised by provider ${instanceId}. Advertised models: `,
        ),
      });
    }
    expect(launched).toHaveLength(0);

    expect(yield* launchWith("claudeAgent", "Opus")).toMatchObject({
      modelSelection: { instanceId: "claudeAgent", model: "Opus" },
    });
    expect(yield* launchWith("codex", "folder-local")).toMatchObject({
      modelSelection: { instanceId: "codex", model: "folder-local" },
    });
    expect(launched).toHaveLength(2);
  }),
);

it.effect(
  "a launch rejects options its model does not declare and normalizes legacy ultracode effort",
  () =>
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const providers: ServerProvider[] = [
        {
          instanceId: ProviderInstanceId.make("claudeAgent"),
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          status: "ready",
          version: null,
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00Z",
          models: [
            {
              slug: "claude-opus-5-5",
              name: "Claude Opus 5.5",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "effort",
                    role: "reasoning",
                    label: "Effort",
                    type: "select",
                    options: [
                      { id: "high", label: "High" },
                      { id: "xhigh", label: "Extra High" },
                    ],
                  },
                  { id: "ultracode", label: "Ultracode", type: "boolean" },
                ],
              },
            },
          ],
          slashCommands: [],
          skills: [],
        },
      ];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        providers,
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const launchWith = (options: NonNullable<ModelSelection["options"]>) =>
        toolkit
          .handle("t3_thread_launch", {
            title: "Options check",
            projectId,
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claude-opus-5-5",
              options,
            },
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((result) => result.at(-1)?.result),
            Effect.provide(dependencies),
          );

      expect(yield* launchWith([{ id: "thought_level", value: "high" }])).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("Unknown option thought_level"),
      });
      expect(launched).toHaveLength(0);

      yield* launchWith([{ id: "effort", value: "ultracode" }]);
      expect(launched.map((launch) => launch.modelSelection.options)).toEqual([
        [
          { id: "effort", value: "xhigh" },
          { id: "ultracode", value: true },
        ],
      ]);
    }),
);

it.effect("a launch can pick the option that reveals its model on an ACP agent", () =>
  Effect.gen(function* () {
    const agent = ProviderInstanceId.make("acp-agent");
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      providers: [
        {
          instanceId: agent,
          driver: ProviderDriverKind.make("acpRegistry"),
          enabled: true,
          installed: true,
          status: "ready",
          version: null,
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00Z",
          models: [
            {
              slug: "free-model",
              name: "Free",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: "provider",
                    label: "Provider",
                    type: "select",
                    currentValue: "free",
                    options: [
                      { id: "free", label: "Free" },
                      { id: "pass", label: "Pass" },
                    ],
                  },
                ],
              },
            },
          ],
          slashCommands: [],
          skills: [],
        },
      ],
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchWith = (provider: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Pass model",
          projectId,
          modelSelection: {
            instanceId: agent,
            model: "pass-model",
            options: [{ id: "provider", value: provider }],
          },
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((result) => result.at(-1)?.result),
          Effect.provide(dependencies),
        );

    expect(yield* launchWith("free")).toMatchObject({ code: "model_unavailable" });
    expect(launched).toHaveLength(0);
    yield* launchWith("pass");
    expect(launched.map((launch) => launch.modelSelection)).toEqual([
      { instanceId: agent, model: "pass-model", options: [{ id: "provider", value: "pass" }] },
    ]);
  }),
);

it.effect("a launch takes saved effort, but the agent's own mode only by a full-access pick", () =>
  Effect.gen(function* () {
    const agent = ProviderInstanceId.make("acp-agent");
    const effort = { id: "effort", value: "high" };
    const yolo = { id: "_t3/session-mode", value: "yolo" };
    const launchAs = (
      runtimeModeCeiling: "approval-required" | "full-access",
      options?: ModelSelection["options"],
    ) =>
      Effect.gen(function* () {
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const { projectId, dependencies } = clientLaunchHarness({
          runtimeModeCeiling,
          launched,
          fallbackModel: { instanceId: agent, model: "default", options: [effort, yolo] },
          providers: [
            {
              instanceId: agent,
              driver: ProviderDriverKind.make("acpRegistry"),
              enabled: true,
              installed: true,
              status: "ready",
              version: null,
              auth: { status: "authenticated" },
              checkedAt: "2026-01-01T00:00:00Z",
              models: [
                {
                  slug: "default",
                  name: "Default",
                  isCustom: false,
                  capabilities: {
                    optionDescriptors: [
                      {
                        id: "_t3/session-mode",
                        label: "Mode",
                        type: "select",
                        options: [
                          { id: "default", label: "Default" },
                          { id: "yolo", label: "YOLO" },
                        ],
                        currentValue: "default",
                      },
                      {
                        id: "effort",
                        label: "Effort",
                        type: "select",
                        options: [
                          { id: "medium", label: "Medium" },
                          { id: "high", label: "High" },
                        ],
                      },
                    ],
                  },
                },
              ],
              slashCommands: [],
              skills: [],
            },
          ],
        });
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        const result = yield* toolkit
          .handle("t3_thread_launch", {
            projectId,
            title: "Fix",
            message: "Fix the bug",
            modelSelection: {
              instanceId: agent,
              model: "default",
              ...(options === undefined ? {} : { options }),
            },
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((collected) => collected.at(-1)?.result),
            Effect.provide(dependencies),
          );
        return { result, launched };
      });

    const supervised = yield* launchAs("approval-required", [yolo]);
    expect(supervised.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
    expect(supervised.launched).toHaveLength(0);

    const saved = yield* launchAs("approval-required");
    expect(saved.launched.map((launch) => launch.modelSelection.options)).toEqual([[effort]]);

    const fullAccess = yield* launchAs("full-access", [yolo]);
    expect(fullAccess.launched.map((launch) => launch.modelSelection.options)).toEqual([[yolo]]);
  }),
);

/** A full-access thread that launches with `notifyOnCompletion`; a test may archive or delete it. */
const notifiedCaller = () =>
  ({
    id: ThreadId.make("thread:bot"),
    projectId: ProjectId.make("project:client-target"),
    modelSelection: {
      instanceId: ProviderInstanceId.make("claudeAgent"),
      model: "claude-opus",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    activeRunId: "run:bot",
    archivedAt: null,
    deletedAt: null,
  }) as unknown as OrchestrationV2ThreadShell;

it.effect("a launch wakes its caller when the first run ends only if it asked for that", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const woken = yield* Queue.unbounded<unknown>();
    const {
      projectId,
      modelSelection,
      dependencies: layer,
    } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      firstRunEnds: "failed",
      onDispatch: (command) => Queue.offer(woken, command).pipe(Effect.asVoid),
      callerThread: notifiedCaller(),
    });
    const dependencies = Layer.succeedContext(yield* Layer.build(layer));
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = (title: string, notifyOnCompletion?: boolean) =>
      toolkit
        .handle("t3_thread_launch", {
          projectId,
          title,
          modelSelection,
          message: "Fix the bug",
          ...(notifyOnCompletion === undefined ? {} : { notifyOnCompletion }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    yield* launch("Quiet");
    yield* launch("Reports back", true);

    const notice = yield* Queue.take(woken);
    expect(notice).toMatchObject({
      type: "message.dispatch",
      threadId: "thread:bot",
      text: expect.stringContaining(`t3_thread_read threadId ${launched[1]?.threadId}`),
      notification: {
        source: { kind: "system", launchedThreadId: launched[1]?.threadId },
        threads: [{ threadId: launched[1]?.threadId }],
        outcome: "failed",
      },
      dispatchMode: { type: "queue_after_active" },
    });
    // The service's first read of stored notices can follow this one too; its ids make that a replay.
    for (const again of yield* Queue.clear(woken)) expect(again).toEqual(notice);
  }),
);

it.effect.each(["archivedAt", "deletedAt"] as const)(
  "a launch notice is dropped when the caller has %s by the time the run ends",
  (gone) =>
    Effect.gen(function* () {
      const caller = notifiedCaller();
      const ended = yield* Deferred.make<void>();
      const woken: Array<unknown> = [];
      const {
        projectId,
        modelSelection,
        dependencies: layer,
      } = clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: [],
        firstRunEnds: "completed",
        whileWaiting: Effect.suspend(() => {
          Object.assign(caller, { [gone]: "2026-12-01T00:00:00Z" });
          return Deferred.succeed(ended, undefined);
        }),
        onDispatch: (command) => Effect.sync(() => void woken.push(command)),
        callerThread: caller,
      });
      const dependencies = Layer.succeedContext(yield* Layer.build(layer));
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      yield* toolkit
        .handle("t3_thread_launch", {
          projectId,
          title: "Fix",
          modelSelection,
          message: "Fix the bug",
          notifyOnCompletion: true,
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      // The notice fiber only calls synchronous mocks after this, so one yield lets it finish.
      yield* Deferred.await(ended);
      yield* Effect.yieldNow;
      expect(woken).toEqual([]);
    }),
);

it.effect("a retried launch with notifyOnCompletion sends the notice with the same ids", () =>
  Effect.gen(function* () {
    const woken = yield* Queue.unbounded<unknown>();
    const {
      projectId,
      modelSelection,
      dependencies: layer,
    } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched: [],
      firstRunEnds: "completed",
      onDispatch: (command) => Queue.offer(woken, command).pipe(Effect.asVoid),
      callerThread: notifiedCaller(),
    });
    const dependencies = Layer.succeedContext(yield* Layer.build(layer));
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = toolkit
      .handle("t3_thread_launch", {
        projectId,
        title: "Fix",
        modelSelection,
        message: "Fix the bug",
        notifyOnCompletion: true,
        clientRequestId: "fix-1",
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    yield* launch;
    const first = yield* Queue.take(woken);
    yield* launch;
    const replayed = yield* Queue.take(woken);
    // Both ids repeat, so the orchestrator replays the first notice instead of queuing another.
    expect(replayed).toEqual(first);
    expect(first).toMatchObject({
      commandId: expect.stringContaining("server:launch-notice:here:mcp:launch:"),
      messageId: expect.stringContaining("message:launch-notice:here:mcp:launch:"),
    });
  }),
);

it.effect.each(["stays", "archivedAt", "deletedAt"] as const)(
  "waiting on a launch elsewhere, caller %s",
  (callerState) =>
    Effect.gen(function* () {
      const caller = notifiedCaller();
      const environmentId = EnvironmentId.make("elsewhere");
      const threadId = ThreadId.make("thread:there");
      const runId = "run:there";
      const polls = yield* Queue.unbounded<void>();
      const woken = yield* Queue.unbounded<unknown>();
      let polled = 0;
      const {
        projectId,
        modelSelection,
        dependencies: layer,
      } = clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: [],
        callerThread: caller,
        onDispatch: (command) => Queue.offer(woken, command).pipe(Effect.asVoid),
        forwarding: {
          call: (() =>
            Effect.succeed({
              threadId,
              projectId: ProjectId.make("project:client-target"),
              modelSelection: {
                instanceId: ProviderInstanceId.make("claudeAgent"),
                model: "claude-opus",
              },
              runId,
              status: "running",
            })) as unknown as PeerForwarding.PeerForwarding["Service"]["call"],
          waitForThread: () =>
            Effect.suspend(() => {
              polled += 1;
              if (polled === 1 && callerState !== "stays")
                Object.assign(caller, { [callerState]: "2026-12-01T00:00:00Z" });
              return Queue.offer(polls, undefined).pipe(
                Effect.as({
                  status: "completed",
                  timedOut: polled === 1,
                } as unknown as Effect.Success<
                  ReturnType<PeerForwarding.PeerForwarding["Service"]["waitForThread"]>
                >),
              );
            }),
        },
      });
      const dependencies = Layer.succeedContext(yield* Layer.build(layer));
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      yield* toolkit
        .handle("t3_thread_launch", {
          environmentId,
          projectId,
          title: "Fix",
          modelSelection,
          message: "Fix the bug",
          notifyOnCompletion: true,
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      yield* Queue.take(polls);
      yield* TestClock.adjust("5 seconds");
      if (callerState === "stays") {
        expect(yield* Queue.take(woken)).toMatchObject({
          commandId: `server:launch-notice:elsewhere:${threadId}:${runId}`,
          threadId: caller.id,
          text: expect.stringContaining(`threadId ${threadId} environmentId elsewhere`),
          notification: { threads: [{ threadId, environmentId }] },
        });
      } else {
        // Nobody is left to wake, so the other environment is not asked again.
        expect(polled).toBe(1);
        expect(yield* Queue.size(woken)).toBe(0);
      }
    }),
);

it.effect("a launch retried with the same clientRequestId replays the first one", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = (clientRequestId: string | undefined) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          message: "Fix the bug",
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    yield* launch("fix-1");
    yield* launch("fix-1");
    yield* launch("fix-2");
    yield* launch(undefined);
    yield* launch(undefined);
    const ids = launched.map((input) => [input.commandId, input.threadId]);
    // The same key sends the same command and thread ids, which the launch
    // service replays instead of starting a second thread.
    expect(ids[0]).toEqual(ids[1]);
    expect(ids[0]?.[0]).toMatch(/^mcp:launch:[0-9a-f]{64}$/);
    expect(ids[2]).not.toEqual(ids[0]);
    // Without a key every launch is new.
    expect(ids[3]).not.toEqual(ids[4]);
  }),
);

it.effect("a launch key of any length or content gives a short id and never a defect", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = (clientRequestId: string) =>
      toolkit
        .handle("t3_thread_launch", { title: "Fix", projectId, clientRequestId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    // Percent-encoding would grow this six times; scratch folders are named from the id.
    yield* launch("\u00e9".repeat(256));
    expect(launched.map((input) => input.commandId)).toEqual([
      expect.stringMatching(/^mcp:launch:[0-9a-f]{64}$/),
    ]);

    const loneSurrogate = yield* launch("key-\ud800").pipe(Effect.exit);
    expect(Exit.isFailure(loneSurrogate) && Cause.hasDies(loneSurrogate.cause)).toBe(false);
    expect(launched).toHaveLength(1);
  }),
);

it.effect("a retried launch replays after the project loses its default model", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, modelSelection, projectDefaults, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = toolkit
      .handle("t3_thread_launch", { title: "Fix", projectId, clientRequestId: "fix-1" })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    yield* launch;
    projectDefaults.model = null;
    const retried = (yield* launch).at(-1)?.result;
    expect(retried).toMatchObject({ projectId, modelSelection });
    expect(launched.map((input) => input.threadId)).toEqual([
      launched[0]?.threadId,
      launched[0]?.threadId,
    ]);
  }),
);

it.effect("a retried launch keeps the launched thread's modelSelection", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchWith = (selection: typeof modelSelection) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          clientRequestId: "fix-replay-model",
          modelSelection: selection,
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    yield* launchWith(modelSelection);
    yield* launchWith({
      instanceId: ProviderInstanceId.make("codex"),
      model: "unadvertised-retry-model",
    });

    expect(launched.map((input) => input.modelSelection)).toEqual([modelSelection, modelSelection]);
  }),
);

it.effect("a launch binds only an existing checkout that is one of the project's worktrees", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Git registers resolved paths, and a launch keeps the registered one.
    const root = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-worktree-" }),
    );
    const repo = path.join(root, "repo");
    const worktree = path.join(root, "feature");
    const outside = path.join(root, "outside");
    const alias = path.join(root, "alias");
    yield* fileSystem.makeDirectory(repo);
    yield* fileSystem.makeDirectory(outside);

    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      workspaceRoot: repo,
      linked: true,
    });
    const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
    for (const args of [
      ["init", "-b", "main"],
      ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ["worktree", "add", "-b", "feature", worktree],
    ]) {
      yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
    }
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchInto = (worktreePath: string, clientRequestId?: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          ...(clientRequestId === undefined ? {} : { clientRequestId }),
          workspaceStrategy: { type: "existing_worktree", worktreePath },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect((yield* launchInto(worktree, "existing-checkout")).at(-1)?.result).toMatchObject({
      projectId,
    });
    expect((yield* launchInto(outside, "existing-checkout")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
    expect((yield* launchInto(repo)).at(-1)?.result).toMatchObject({ projectId });
    for (const elsewhere of [outside, path.join(worktree, "..", "outside"), "/"]) {
      expect((yield* launchInto(elsewhere)).at(-1)?.result).toMatchObject({
        code: "invalid_request",
      });
    }
    // The thread keeps the registered worktree path when launched through a link to it.
    yield* Effect.promise(() => NodeFSP.symlink(worktree, alias, "junction"));
    expect((yield* launchInto(alias)).at(-1)?.result).toMatchObject({ projectId });
    expect(launched.map((launch) => launch.workspaceStrategy)).toEqual([
      { type: "existing_worktree", worktreePath: worktree },
      { type: "existing_worktree", worktreePath: repo },
      { type: "existing_worktree", worktreePath: worktree },
    ]);

    const imports = Layer.mock(ThreadImportService.ThreadImportService)({
      importThread: (input) => {
        expect(input.worktreePath).toBe(worktree);
        return Effect.succeed({
          threadId: ThreadId.make("thread:import:test"),
          projectId,
          created: true,
          runId: null,
        });
      },
    });
    const imported = yield* toolkit
      .handle("t3_thread_import", {
        source: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: ThreadId.make("thread-there"),
          handoffId: "handoff-alias",
        },
        projectId,
        title: "Moved",
        modelSelection,
        messages: [],
        worktreePath: alias,
      })
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provide(
          Layer.mergeAll(
            dependencies,
            imports,
            Layer.mock(HandoffImport.HandoffImport)({ destination: toNamedProject }),
          ),
        ),
      );
    expect(imported.at(-1)?.result).toMatchObject({ projectId, created: true });

    yield* fileSystem.remove(worktree, { recursive: true });
    yield* fileSystem.makeDirectory(worktree);
    expect((yield* launchInto(worktree)).at(-1)?.result).toMatchObject({
      code: "invalid_request",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a launch into a new worktree creates nothing when its base ref has no commit", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
        workspaceStrategy.type !== "worktree"
          ? Effect.void
          : workspaceStrategy.baseRef === "t3/renamed"
            ? Effect.fail(
                new ThreadLaunch.ThreadLaunchBaseRefError({
                  projectId,
                  projectTitle: "Client target",
                  workspaceRoot: "/projects/client-target",
                  baseRef: workspaceStrategy.baseRef,
                }),
              )
            : workspaceStrategy.branch === "feature/taken"
              ? Effect.fail(
                  new ThreadLaunch.ThreadLaunchBranchExistsError({
                    projectId,
                    projectTitle: "Client target",
                    branch: workspaceStrategy.branch,
                  }),
                )
              : Effect.void,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launchFrom = (baseRef: string, branch?: string) =>
      toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef,
            ...(branch === undefined ? {} : { branch }),
            startFromOrigin: false,
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    const refused = (yield* launchFrom("t3/renamed")).at(-1)?.result;
    expect(refused).toMatchObject({ code: "invalid_request" });
    expect((refused as { message: string }).message).toContain(
      'Base ref "t3/renamed" does not resolve to a commit in project "Client target" (/projects/client-target). No thread was created. Pass a branch, tag, or commit that exists there',
    );
    expect((yield* launchFrom("main", "feature/taken")).at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message:
        'Branch "feature/taken" already exists in project "Client target". No thread was created. Pass a branch name that does not exist yet, or omit branch to get a generated name.',
    });
    expect(launched).toHaveLength(0);

    expect((yield* launchFrom("main")).at(-1)?.result).toMatchObject({ projectId });
    expect(launched).toHaveLength(1);
  }),
);

it.effect("a worktree launch that omits startFromOrigin follows the new-worktree setting", () =>
  Effect.gen(function* () {
    const cases = [
      { setting: true, given: undefined, expected: true },
      { setting: false, given: undefined, expected: false },
      { setting: true, given: false, expected: false },
    ];
    for (const { setting, given, expected } of cases) {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const checked: Array<ThreadLaunch.ThreadLaunchInput["workspaceStrategy"]> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        newWorktreesStartFromOrigin: setting,
        checkWorktreeBase: ({ workspaceStrategy }) =>
          Effect.sync(() => {
            checked.push(workspaceStrategy);
          }),
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      yield* toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId,
          workspaceStrategy: {
            type: "worktree",
            baseRef: "main",
            ...(given === undefined ? {} : { startFromOrigin: given }),
          },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

      const strategy = { type: "worktree", baseRef: "main", startFromOrigin: expected };
      expect(checked).toEqual([strategy]);
      expect(launched.map((launch) => launch.workspaceStrategy)).toEqual([strategy]);
    }
  }),
);

it.effect("a launch that omits its workspace follows the new-threads-in-a-worktree default", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const branch = "topic\u00a0";
    for (const source of ["setting", "t3.json"] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-env-mode-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        ...(source === "setting" ? { defaultThreadEnvMode: "worktree" as const } : {}),
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
      for (const args of [
        ["init", "-b", branch],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ]) {
        yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
      }
      if (source === "t3.json")
        yield* fileSystem.writeFileString(
          `${repo}/t3.json`,
          JSON.stringify({ defaultThreadEnvMode: "worktree" }),
        );
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      for (const workspaceStrategy of [undefined, { type: "root" as const }]) {
        yield* toolkit
          .handle("t3_thread_launch", {
            title: "Fix",
            projectId,
            ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
          })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      }

      expect(
        launched.map((launch) => launch.workspaceStrategy),
        source,
      ).toMatchObject([{ type: "worktree", baseRef: branch }, { type: "root" }]);
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

// Elsewhere `//tmp/x` opens `/tmp/x` while reading as a share, so a real link can stand in for one.
it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "a launch ignores the default of a t3.json that links onto another share",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-link-" });
      const outside = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-link-" });
      yield* fileSystem.writeFileString(
        `${outside}/t3.json`,
        JSON.stringify({ defaultThreadEnvMode: "worktree" }),
      );
      yield* fileSystem.symlink(`/${outside}/t3.json`, `${repo}/t3.json`);
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
      ]) {
        yield* git.execute({ operation: "test.setupRepo", cwd: repo, args });
      }
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const launch = toolkit
        .handle("t3_thread_launch", { title: "Fix", projectId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      yield* launch;
      yield* launch.pipe(Effect.provideService(HostProcess.Platform, "win32"));

      expect(launched.map(({ workspaceStrategy }) => workspaceStrategy.type)).toEqual([
        "worktree",
        "root",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a defaulted worktree launch stays shared only when Git says HEAD has no commit", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const commitArgs = ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty"];
    for (const [checkout, expected] of [
      ["not a repository", "root"],
      ["no commit yet", "root"],
      ["branch tip object missing", "worktree"],
      ["git refuses the repository", "refused"],
    ] as const) {
      const repo = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-launch-head-" });
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "auto",
        launched,
        workspaceRoot: repo,
        defaultThreadEnvMode: "worktree",
      });
      const git = yield* GitVcsDriver.GitVcsDriver.pipe(Effect.provide(dependencies));
      if (checkout !== "not a repository")
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: ["init", "-b", "main"],
        });
      if (checkout === "branch tip object missing")
        yield* fileSystem.writeFileString(`${repo}/.git/refs/heads/main`, `${"1".repeat(40)}\n`);
      if (checkout === "git refuses the repository") {
        yield* git.execute({
          operation: "test.setupRepo",
          cwd: repo,
          args: [...commitArgs, "-m", "init"],
        });
        // Git quotes the broken file's path in its refusal; that path must not read as "not a repository".
        yield* fileSystem.writeFileString(`${repo}/not a git repository`, "[core\n");
        yield* fileSystem.writeFileString(
          `${repo}/.git/config`,
          `[include]\n\tpath = ${repo}/not a git repository\n`,
        );
      }
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = (yield* toolkit
        .handle("t3_thread_launch", { title: "Fix", projectId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies))).at(-1)?.result;

      if (expected === "refused") {
        expect(result, checkout).toMatchObject({ code: "orchestration_error" });
        expect(launched, checkout).toHaveLength(0);
      } else {
        expect(
          launched.map((launch) => launch.workspaceStrategy.type),
          checkout,
        ).toEqual([expected]);
      }
    }
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a launch into a new worktree creates nothing when its branch collides", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
        Effect.fail(
          new ThreadLaunch.ThreadLaunchBranchConflictError({
            projectId,
            projectTitle: "Client target",
            branch: workspaceStrategy.branch ?? "",
            conflictingBranch: "werkstatt",
          }),
        ),
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const refused = (yield* toolkit
      .handle("t3_thread_launch", {
        title: "Fix",
        projectId,
        workspaceStrategy: { type: "worktree", baseRef: "main", branch: "werkstatt/baseline" },
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies))).at(-1)?.result;

    expect(refused).toMatchObject({
      code: "invalid_request",
      message:
        'Branch "werkstatt/baseline" cannot be created in project "Client target": branch "werkstatt" exists. No thread was created. Use a name that does not nest under or contain an existing branch, such as "werkstatt-baseline".',
    });
    expect(launched).toHaveLength(0);
  }),
);

it.effect("a launch into an unknown project says the project was not found", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const { modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    for (const workspaceStrategy of [
      undefined,
      { type: "worktree", baseRef: "main", startFromOrigin: false } as const,
    ]) {
      const result = yield* toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          message: "Fix the bug",
          projectId: ProjectId.make("current"),
          modelSelection,
          ...(workspaceStrategy === undefined ? {} : { workspaceStrategy }),
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      expect(result.at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message: "The project was not found.",
      });
    }
    expect(launched).toHaveLength(0);
  }),
);

it.effect("a client that is not a linked environment cannot import a thread", () =>
  Effect.gen(function* () {
    const { modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched: [],
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const result = yield* toolkit
      .handle("t3_thread_import", {
        source: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: ThreadId.make("thread-there"),
          handoffId: "handoff-1",
        },
        projectId: ProjectId.make("project:client-target"),
        title: "Moved",
        modelSelection,
        messages: [],
      })
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provide(
          Layer.mergeAll(
            dependencies,
            Layer.mock(ThreadImportService.ThreadImportService)({}),
            Layer.mock(HandoffImport.HandoffImport)({ destination: toNamedProject }),
          ),
        ),
      );
    expect(result.at(-1)?.result).toMatchObject({ code: "capability_denied" });
  }),
);

it.effect.each([
  { caller: "a client", linked: false, access: "auto", scans: true },
  { caller: "a full-access link", linked: true, access: "full-access", scans: true },
  { caller: "a limited link", linked: true, access: "auto", scans: false },
] as const)(
  "looks for a launch's unknown model in the folder's config for $caller: $scans",
  ({ linked, access, scans }) =>
    Effect.gen(function* () {
      const scanned: Array<string> = [];
      const { projectId, modelSelection, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: access,
        launched: [],
        linked,
        scanned,
        providers: [
          {
            instanceId: ProviderInstanceId.make("claudeAgent"),
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: true,
            installed: true,
            version: "1.0.0",
            status: "ready",
            auth: { status: "authenticated" },
            checkedAt: "2026-11-07T00:00:00.000Z",
            models: [{ slug: "claude-opus", name: "Opus", isCustom: false, capabilities: null }],
            slashCommands: [],
            skills: [],
          },
        ],
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = yield* toolkit
        .handle("t3_thread_launch", {
          projectId,
          title: "Unknown model",
          message: "Hello",
          modelSelection: { ...modelSelection, model: "folder/model" },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies), Effect.exit);
      expect(JSON.stringify(result)).toContain("folder/model");
      expect(scanned).toEqual(scans ? ["/projects/client-target"] : []);
    }),
);

const savedFolderProvider = (saved: {
  readonly environment: ServerProvider["models"];
  readonly folder: ServerProvider["models"];
}): ServerProvider => ({
  instanceId: ProviderInstanceId.make("claudeAgent"),
  driver: ProviderDriverKind.make("claudeAgent"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-07T00:00:00.000Z",
  models: saved.environment,
  slashCommands: [],
  skills: [],
  workspaceSnapshots: [
    {
      cwd: "/projects/client-target",
      checkedAt: "2026-11-07T00:00:00.000Z",
      models: saved.folder,
      slashCommands: [],
      skills: [],
    },
  ],
});

it.effect.each([
  { caller: "a linked agent", linked: true, tier: [{ id: "serviceTier", value: "default" }] },
  { caller: "an outside app", linked: false, tier: undefined },
] as const)(
  "a launch by $caller that names no tier on a model configured to run Fast",
  ({ linked, tier }) =>
    Effect.gen(function* () {
      const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
      const configuredFast = (slug: string): ServerProvider["models"][number] => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: {
          optionDescriptors: [
            {
              id: "serviceTier",
              label: "Service Tier",
              type: "select",
              options: [
                { id: "default", label: "Standard" },
                { id: "priority", label: "Fast", isDefault: true },
              ],
              currentValue: "priority",
            },
          ],
        },
      });
      const { projectId, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched: [],
        linked,
        overrideModel: codex,
        providers: [
          {
            ...savedFolderProvider({
              environment: [configuredFast("gpt-5.4")],
              folder: [configuredFast("gpt-5.4"), configuredFast("folder-local")],
            }),
            instanceId: codex.instanceId,
            driver: ProviderDriverKind.make("codex"),
          },
        ],
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      // The project's default model, and one only the project folder's Codex config has.
      for (const modelSelection of [undefined, { ...codex, model: "folder-local" }]) {
        const result = yield* toolkit
          .handle("t3_thread_launch", {
            title: "Fix",
            projectId,
            ...(modelSelection === undefined ? {} : { modelSelection }),
          })
          .pipe(
            Stream.unwrap,
            Stream.runCollect,
            Effect.map((result) => result.at(-1)?.result),
            Effect.provide(dependencies),
          );
        expect(result).toMatchObject({ modelSelection: modelSelection ?? codex });
        expect((result as { modelSelection: ModelSelection }).modelSelection.options).toEqual(tier);
      }
    }),
);

it.effect.each([
  { caller: "a client", linked: false, access: "auto", launches: 1 },
  { caller: "a full-access link", linked: true, access: "full-access", launches: 1 },
  { caller: "a limited link", linked: true, access: "auto", launches: 0 },
] as const)(
  "a model only the folder's saved list has starts $launches threads for $caller",
  ({ linked, access, launches }) =>
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const model = (slug: string) => ({
        slug,
        name: slug,
        isCustom: false,
        capabilities: null,
      });
      const { projectId, modelSelection, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: access,
        launched,
        linked,
        providers: [
          savedFolderProvider({
            environment: [model("claude-opus")],
            folder: [model("claude-opus"), model("folder/model")],
          }),
        ],
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      yield* toolkit
        .handle("t3_thread_launch", {
          projectId,
          title: "Folder model",
          message: "Hello",
          modelSelection: { ...modelSelection, model: "folder/model" },
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies), Effect.exit);
      expect(launched).toHaveLength(launches);
    }),
);

it.effect("an import over a limited link reads the environment's options, not the folder's", () =>
  Effect.gen(function* () {
    const { modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched: [],
      linked: true,
      providers: [
        savedFolderProvider({
          environment: [
            {
              slug: "claude-opus",
              name: "Opus",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  { id: "agentMode", label: "Mode", type: "select", role: "mode", options: [] },
                ],
              },
            },
          ],
          folder: [{ slug: "claude-opus", name: "Opus", isCustom: false, capabilities: null }],
        }),
      ],
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const result = yield* toolkit
      .handle("t3_thread_import", {
        source: {
          environmentId: EnvironmentId.make("elsewhere"),
          threadId: ThreadId.make("thread-there"),
          handoffId: "handoff-1",
        },
        projectId: ProjectId.make("project:client-target"),
        title: "Moved",
        modelSelection: { ...modelSelection, options: [{ id: "agentMode", value: "yolo" }] },
        messages: [],
      })
      .pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.provide(
          Layer.mergeAll(
            dependencies,
            Layer.mock(ThreadImportService.ThreadImportService)({
              importThread: () =>
                Effect.succeed({
                  threadId: ThreadId.make("thread:imported"),
                  projectId: ProjectId.make("project:client-target"),
                  created: true,
                  runId: null,
                }),
            }),
            Layer.mock(HandoffImport.HandoffImport)({ destination: toNamedProject }),
          ),
        ),
      );
    expect(JSON.stringify(result)).toContain("Option agentMode sets the agent's own mode");
  }),
);

it.effect("an import takes a repeated subagent branch once, and refuses two commits for one", () =>
  Effect.gen(function* () {
    const { modelSelection, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched: [],
      linked: true,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const branch = "t3code/moved/abcd1234/1-sub-bisect";
    const other = "t3code/moved/abcd1234/2-sub-docs";
    const [one, two] = ["1".repeat(40), "2".repeat(40)];
    const applied: Array<unknown> = [];
    const imported: Array<unknown> = [];
    // As the import service does: a move that landed is confirmed without its workspace, and a
    // failure of the workspace is what it records as a refusal.
    let landed = false;
    const refused: Array<unknown> = [];
    const importWith = (
      subagentBranches: ReadonlyArray<{ readonly branch: string; readonly commit: string }>,
      withBundle = true,
    ) =>
      toolkit
        .handle("t3_thread_import", {
          source: {
            environmentId: EnvironmentId.make("elsewhere"),
            threadId: ThreadId.make("thread-there"),
            handoffId: "handoff-1",
          },
          projectId: ProjectId.make("project:client-target"),
          title: "Moved",
          modelSelection,
          messages: [],
          ...(withBundle
            ? { bundle: { attachmentId: "pending-bundle", branch: null, tip: one, snapshot: two } }
            : {}),
          subagentBranches,
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provide(
            Layer.mergeAll(
              dependencies,
              Layer.mock(ThreadImportService.ThreadImportService)({
                importThread: (input) =>
                  Effect.gen(function* () {
                    if (!landed && input.workspace !== undefined) {
                      yield* input.workspace(ThreadId.make("thread:imported")).pipe(
                        Effect.catchTags({
                          OrchestratorMcpFailure: ({ message }) => {
                            refused.push(message);
                            return Effect.fail(
                              new ThreadImportService.ThreadImportRefusedError({
                                threadId: ThreadId.make("thread:imported"),
                                reason: message,
                              }),
                            );
                          },
                        }),
                      );
                    }
                    imported.push(input.subagentBranches);
                    return {
                      threadId: ThreadId.make("thread:imported"),
                      projectId: input.projectId,
                      created: !landed,
                      runId: null,
                    };
                  }),
              }),
              Layer.mock(HandoffImport.HandoffImport)({
                destination: toNamedProject,
                applyBundle: (input) => {
                  applied.push(input.subagentBranches);
                  return Effect.succeed({
                    worktreePath: "/worktrees/moved",
                    branch: null,
                    undo: Effect.succeed(null),
                    commit: Effect.void,
                  });
                },
              }),
            ),
          ),
          Effect.map((results) => results.at(-1)?.result),
        );

    const distinct = [
      { branch, commit: one },
      { branch: other, commit: two },
    ];
    expect(yield* importWith([...distinct, { branch, commit: one }])).toMatchObject({
      created: true,
    });
    expect(applied).toEqual([distinct]);
    expect(imported).toEqual([distinct]);

    const conflict = [...distinct, { branch, commit: two }];
    const twice = `Subagent branch ${branch} is listed twice with different commits.`;
    const bundleless = "Subagent branches require a Git bundle.";
    expect(yield* importWith(conflict)).toMatchObject({
      message: HandoffImport.refusedForGood(twice),
    });
    expect(yield* importWith(distinct, false)).toMatchObject({
      message: HandoffImport.refusedForGood(bundleless),
    });
    expect(refused).toEqual([twice, bundleless]);
    expect(applied).toHaveLength(1);
    expect(imported).toHaveLength(1);

    landed = true;
    expect(yield* importWith(conflict)).toMatchObject({ created: false });
    expect(yield* importWith(distinct, false)).toMatchObject({ created: false });
  }),
);

it.effect.each([
  {
    ceiling: "full-access",
    kept: { mcpServers: { linear: false, notes: true }, skills: { qa: false, review: true } },
  },
  { ceiling: "auto", kept: { mcpServers: { linear: false }, skills: { qa: false } } },
] as const)(
  "an import over a $ceiling link takes the tool switches it may set",
  ({ ceiling, kept }) =>
    Effect.gen(function* () {
      const scanned: Array<string> = [];
      const { modelSelection, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: ceiling,
        launched: [],
        linked: true,
        scanned,
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const imported: Array<unknown> = [];
      const fenced: Array<boolean> = [];
      yield* toolkit
        .handle("t3_thread_import", {
          source: {
            environmentId: EnvironmentId.make("elsewhere"),
            threadId: ThreadId.make("thread-there"),
            handoffId: "handoff-1",
          },
          projectId: ProjectId.make("project:client-target"),
          title: "Moved",
          modelSelection: { ...modelSelection, options: [{ id: "effort", value: "high" }] },
          messages: [],
          toolOverrides: {
            mcpServers: { linear: false, notes: true },
            skills: { qa: false, review: true },
          },
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provide(
            Layer.mergeAll(
              dependencies,
              Layer.mock(ThreadImportService.ThreadImportService)({
                importThread: (input) => {
                  imported.push(input.toolOverrides);
                  return Effect.succeed({
                    threadId: ThreadId.make("thread:imported"),
                    projectId: input.projectId,
                    created: true,
                    runId: null,
                  });
                },
              }),
              Layer.mock(HandoffImport.HandoffImport)({
                destination: (input, sender) => {
                  fenced.push(sender.fenced);
                  return toNamedProject(input, sender);
                },
              }),
            ),
          ),
        );
      expect(imported).toEqual([kept]);
      expect(fenced).toEqual([ceiling !== "full-access"]);
      // A scan can run what the folder configures.
      expect(scanned).toEqual([]);
    }),
);

it.effect(
  "an import above a lowered mode ceiling does not tell an older sender it was refused",
  () =>
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { modelSelection, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "approval-required",
        launched,
        linked: true,
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const imported: Array<unknown> = [];
      const result = yield* toolkit
        .handle("t3_thread_import", {
          source: {
            environmentId: EnvironmentId.make("elsewhere"),
            threadId: ThreadId.make("thread-there"),
            handoffId: "handoff-1",
          },
          projectId: ProjectId.make("project:client-target"),
          title: "Moved",
          modelSelection,
          runtimeMode: "full-access",
          messages: [],
        })
        .pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.provide(
            Layer.mergeAll(
              dependencies,
              Layer.mock(ThreadImportService.ThreadImportService)({
                importThread: (input) => Effect.sync(() => imported.push(input)) as never,
              }),
              Layer.mock(HandoffImport.HandoffImport)({ destination: toNamedProject }),
            ),
          ),
        );
      // An earlier request may have landed the thread before the ceiling was lowered.
      expect(result.at(-1)?.result).toMatchObject({
        code: "orchestration_error",
        message: expect.stringContaining("full-access"),
      });
      expect(imported).toEqual([]);

      const launch = yield* toolkit
        .handle("t3_thread_launch", {
          title: "Fix",
          projectId: ProjectId.make("project:client-target"),
          runtimeMode: "full-access",
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      expect(launch.at(-1)?.result).toMatchObject({ code: "runtime_mode_escalation_denied" });
      expect(launched).toEqual([]);
    }),
);

it.effect(
  "only a linked agent's delegated worktree must start from the exact commit it names",
  () =>
    Effect.gen(function* () {
      const commit = "0123456789abcdef0123456789abcdef01234567";
      const launchFrom = Effect.fn("test.launchFrom")(function* (options: {
        readonly linked: boolean;
        readonly delegated: boolean;
        readonly refusal?: "commit" | "timeout" | "repository" | "unusable" | "nested";
      }) {
        const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
        const exact: Array<boolean | undefined> = [];
        const refused = { projectTitle: "app", workspaceRoot: "/projects/app" };
        const { projectId, dependencies } = clientLaunchHarness({
          runtimeModeCeiling: "auto",
          launched,
          linked: options.linked,
          checkWorktreeBase: ({ projectId, exactCommit }) =>
            Effect.gen(function* () {
              exact.push(exactCommit);
              if (options.refusal === "commit" || options.refusal === "timeout")
                return yield* new ThreadLaunch.ThreadLaunchBaseRefError({
                  ...refused,
                  projectId,
                  baseRef: commit,
                  fetchTimedOut: options.refusal === "timeout",
                });
              if (options.refusal === "nested")
                return yield* new ThreadLaunch.ThreadLaunchNestedRepositoriesError({
                  ...refused,
                  projectId,
                  repositoryCount: 2,
                });
              if (options.refusal === "unusable")
                return yield* new ThreadLaunch.ThreadLaunchRepositoryUnusableError({
                  ...refused,
                  projectId,
                  cause: new VcsRepositoryDetectionError({
                    operation: "test",
                    cwd: refused.workspaceRoot,
                    detail: "Git's work tree is elsewhere.",
                  }),
                });
              if (options.refusal === "repository")
                return yield* new ThreadLaunch.ThreadLaunchNotRepositoryError({
                  ...refused,
                  projectId,
                });
            }),
        });
        const toolkit = yield* ProjectToolkit.pipe(
          Effect.provide(
            McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
              Layer.provide(dependencies),
            ),
          ),
        );
        const result = yield* toolkit
          .handle("t3_thread_launch", {
            title: "Fix",
            projectId,
            message: "Fix it",
            workspaceStrategy: { type: "worktree", baseRef: commit, startFromOrigin: false },
            ...(options.delegated
              ? {
                  delegatedFrom: {
                    environmentId: EnvironmentId.make("laptop"),
                    threadId: ThreadId.make("thread:laptop"),
                    title: "Laptop",
                  },
                }
              : {}),
          })
          .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
        return { result: result.at(-1)?.result, exact, launched };
      });

      const accepted = yield* launchFrom({ linked: true, delegated: true });
      expect(accepted.exact).toEqual([true]);
      expect(accepted.launched[0]?.workspaceStrategy).toEqual({
        type: "worktree",
        baseRef: commit,
        startFromOrigin: false,
      });
      expect((yield* launchFrom({ linked: true, delegated: false })).exact).toEqual([undefined]);
      // The field means nothing from a client that is not a linked environment.
      expect((yield* launchFrom({ linked: false, delegated: true })).exact).toEqual([undefined]);

      const missing = yield* launchFrom({ linked: true, delegated: true, refusal: "commit" });
      expect(missing.launched).toEqual([]);
      expect(missing.result).toMatchObject({
        code: "invalid_request",
        message: expect.stringMatching(/No thread was created\. .*Push it/),
      });
      const timedOut = yield* launchFrom({ linked: true, delegated: true, refusal: "timeout" });
      expect(timedOut.launched).toEqual([]);
      expect(timedOut.result).toMatchObject({ message: expect.stringContaining("Retry") });
      expect(timedOut.result).toMatchObject({ message: expect.not.stringContaining("Push") });
      const nested = yield* launchFrom({ linked: true, delegated: true, refusal: "nested" });
      expect(nested.launched).toEqual([]);
      expect(nested.result).toMatchObject({
        message: expect.stringMatching(/other Git repositories .*Omit isolation/),
      });
      const plain = yield* launchFrom({ linked: true, delegated: true, refusal: "repository" });
      expect(plain.launched).toEqual([]);
      expect(plain.result).toMatchObject({ message: expect.stringContaining("Omit isolation") });
      const unusable = yield* launchFrom({ linked: true, delegated: true, refusal: "unusable" });
      expect(unusable.launched).toEqual([]);
      expect(unusable.result).toMatchObject({
        message: expect.stringMatching(/ is not a Git repository\. .*Omit isolation/),
      });
    }),
);

it.effect("a retried worktree launch replays after its base ref is gone", () =>
  Effect.gen(function* () {
    const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
    const base = { exists: true };
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "auto",
      launched,
      checkWorktreeBase: ({ projectId, workspaceStrategy }) =>
        base.exists || workspaceStrategy.type !== "worktree"
          ? Effect.void
          : Effect.fail(
              new ThreadLaunch.ThreadLaunchBaseRefError({
                projectId,
                projectTitle: "Client target",
                workspaceRoot: "/projects/client-target",
                baseRef: workspaceStrategy.baseRef,
              }),
            ),
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const launch = toolkit
      .handle("t3_thread_launch", {
        title: "Fix",
        projectId,
        clientRequestId: "fix-worktree",
        workspaceStrategy: { type: "worktree", baseRef: "feature", startFromOrigin: false },
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    yield* launch;
    base.exists = false;
    expect((yield* launch).at(-1)?.result).toMatchObject({ projectId });
    expect(launched.map((input) => input.threadId)).toEqual([
      launched[0]?.threadId,
      launched[0]?.threadId,
    ]);
  }),
);

it.effect("a client's launch passes over a hidden environment default", () =>
  Effect.gen(function* () {
    const launched: ThreadLaunch.ThreadLaunchInput[] = [];
    const instanceId = ProviderInstanceId.make("claudeAgent");
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      hiddenEnvironmentModel: { instanceId, model: "claude-opus" },
      providers: [
        {
          instanceId,
          driver: ProviderDriverKind.make("claudeAgent"),
          enabled: true,
          installed: true,
          status: "ready",
          version: null,
          auth: { status: "authenticated" },
          checkedAt: "2026-01-01T00:00:00Z",
          models: ["claude-opus", "claude-sonnet"].map((slug) => ({
            slug,
            name: slug,
            isCustom: false,
            capabilities: null,
          })),
          slashCommands: [],
          skills: [],
        },
      ],
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    yield* toolkit
      .handle("t3_thread_launch", { projectId, title: "Hidden default" })
      .pipe(Stream.unwrap, Stream.runLast, Effect.provide(dependencies));
    expect(launched[0]?.modelSelection).toEqual({ instanceId, model: "claude-sonnet" });
  }),
);

it.effect("a client launches with the fallback for an exhausted default", () =>
  Effect.gen(function* () {
    const launched: ThreadLaunch.ThreadLaunchInput[] = [];
    const fallbackModel = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
    const providers: ServerProvider[] = ["claudeAgent", "codex"].map((driver) => ({
      instanceId: ProviderInstanceId.make(driver),
      driver: ProviderDriverKind.make(driver),
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [],
      slashCommands: [],
      skills: [],
      ...(driver === "claudeAgent"
        ? {
            usageLimits: {
              checkedAt: "2026-01-01T00:00:00Z",
              windows: [{ id: "session", kind: "session", label: "Session", usedPercent: 100 }],
            },
          }
        : {}),
    }));
    const { projectId, dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched,
      fallbackModel,
      providers,
    });
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );
    const result = yield* toolkit
      .handle("t3_thread_launch", {
        projectId,
        title: "Fallback",
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(result.at(-1)?.result).toMatchObject({
      modelSelection: fallbackModel,
    });
    expect(launched[0]?.modelSelection).toEqual(fallbackModel);
  }),
);

it.effect("creating a project through MCP refuses a model default instead of dropping it", () =>
  Effect.gen(function* () {
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const named: Array<{ readonly scripts?: readonly unknown[] }> = [];
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mergeAll(
        Layer.mock(Project.ProjectService)({
          create: () => Effect.die("the project was created without its model default"),
          getById: (id) => Effect.succeedSome({ ...deletedProject(id), deletedAt: null }),
        }),
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          createNamedProject: (input) =>
            Effect.sync(() => named.push(input)).pipe(
              Effect.as({
                projectId: harness.projectId,
                workspaceRoot: "/projects/client-target",
              }),
            ),
        }),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    for (const workspaceRoot of ["/projects/client-target", undefined]) {
      const refused = yield* toolkit
        .handle("t3_project_create", {
          title: "client-target",
          ...(workspaceRoot === undefined ? {} : { workspaceRoot }),
          defaultModelSelection: harness.modelSelection,
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

      expect(refused.at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("t3_project_update"),
      });
    }

    const accepted = yield* toolkit
      .handle("t3_project_create", { title: "client-target", defaultModelSelection: null })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(accepted.at(-1)?.result).toMatchObject({
      id: harness.projectId,
      defaultModelSelection: null,
    });

    // An empty scripts list is an override (no scripts), not a request for the defaults.
    for (const empty of [{ scripts: [] }, { trackedFolders: [] }]) {
      const created = yield* toolkit
        .handle("t3_project_create", { title: "client-target", ...empty })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      expect(created.at(-1)?.result).toMatchObject({ id: harness.projectId });
    }
    expect(named.slice(-2).map((input) => input.scripts)).toEqual([[], undefined]);
  }),
);

it.effect("an agent's clone is not cut off while git is still transferring", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const parent = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-clone-" });
    const destinationPath = path.join(parent, "repo");
    const started = yield* Deferred.make<void>();
    const transferred = yield* Deferred.make<void>();
    const { dependencies } = clientLaunchHarness({
      runtimeModeCeiling: "full-access",
      launched: [],
    });
    const repositories = Repositories.layer.pipe(
      Layer.provide(
        Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
          resolveLink: () => undefined,
        }),
      ),
      Layer.provide(
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          invalidateRefs: () => Effect.void,
          // Like the real driver, the clone fails once it outlives the deadline it was given.
          execute: (input) =>
            Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Deferred.await(transferred)),
              Effect.as({
                exitCode: ChildProcessSpawner.ExitCode(0),
                stdout: "",
                stderr: "",
                stdoutTruncated: false,
                stderrTruncated: false,
              }),
              Effect.timeoutOrElse({
                duration: input.timeoutMs ?? Infinity,
                orElse: () =>
                  Effect.fail(
                    new GitCommandError({
                      operation: input.operation,
                      command: "git",
                      cwd: input.cwd,
                      detail: "Git command timed out.",
                    }),
                  ),
              }),
            ),
        }),
      ),
      Layer.provideMerge(dependencies),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(repositories)),
      ),
    );

    const clone = yield* toolkit
      .handle("t3_project_clone", { remoteUrl: "https://example.test/repo.git", destinationPath })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(repositories), Effect.forkChild);
    yield* Deferred.await(started);
    // A large repository over a slow link; agents' MCP calls get a far longer budget.
    yield* TestClock.adjust("10 minutes");
    yield* Deferred.succeed(transferred, undefined);

    expect((yield* Fiber.join(clone)).at(-1)?.result).toMatchObject({ cwd: destinationPath });
  }).pipe(Effect.provide(NodeServices.layer)),
);

const deletedProject = (id: ProjectId) => ({
  id,
  title: "client-target",
  workspaceRoot: "/projects/client-target",
  repositoryIdentity: null,
  faviconPath: null,
  defaultModelSelection: null,
  defaultThreadEnvMode: null,
  autoPull: false,
  projectIcon: null,
  scripts: [],
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  deletedAt: "2026-01-01T00:00:00.000Z",
});

it.effect("deleting a project through MCP also discards its clone record", () =>
  Effect.gen(function* () {
    const discarded: Array<ProjectId> = [];
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mergeAll(
        Layer.mock(Project.ProjectService)({
          delete: (input) => Effect.succeed(deletedProject(input.projectId)),
        }),
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({
          discard: (projectId) => Effect.sync(() => void discarded.push(projectId)),
        }),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    yield* toolkit
      .handle("t3_project_delete", { projectId: harness.projectId })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(discarded).toEqual([harness.projectId]);
  }),
);

it.effect("an agent cannot delete the built-in scratch project, even with force", () =>
  Effect.gen(function* () {
    const deleted: Array<ProjectId> = [];
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mergeAll(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/projects",
          isScratchProject: (projectId) => Effect.succeed(projectId === harness.projectId),
        }),
        Layer.mock(Project.ProjectService)({
          delete: (input) =>
            Effect.sync(() => {
              deleted.push(input.projectId);
              return deletedProject(input.projectId);
            }),
        }),
        Layer.mock(ProjectCloneTracker.ProjectCloneTracker)({ discard: () => Effect.void }),
      ),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const refused = yield* toolkit
      .handle("t3_project_delete", { projectId: harness.projectId, force: true })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(deleted).toEqual([]);
    expect(refused.at(-1)?.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringMatching(/scratch|no project/i),
    });
  }),
);

it.effect(
  "reading a project shows the default model, workspace, actions and automatic pull that Settings applies",
  () =>
    Effect.gen(function* () {
      const overrideModel = {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-sonnet",
      };
      const overrideScripts = [
        {
          id: "test",
          name: "Test",
          command: "pnpm test",
          icon: "test",
          runOnWorktreeCreate: false,
        },
      ] satisfies ProjectScript[];
      const harness = clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        overrideModel,
        overrideScripts,
        defaultThreadEnvMode: "local",
        overrideThreadEnvMode: "worktree",
        defaultAutoPull: true,
        launched: [],
      });
      const dependencies = Layer.merge(
        harness.dependencies,
        Layer.mock(Project.ProjectService)({
          getById: (projectId) =>
            Effect.succeedSome({
              id: projectId,
              title: "Client target",
              workspaceRoot: "/projects/client-target",
              defaultModelSelection: null,
              // The record keeps its legacy value; Settings decides whether pulls run.
              autoPull: false,
              scripts: [
                {
                  id: "stale",
                  name: "Stale",
                  command: "true",
                  icon: "play",
                  runOnWorktreeCreate: false,
                },
              ],
              createdAt: "2026-01-01T00:00:00.000Z",
              updatedAt: "2026-01-01T00:00:00.000Z",
              deletedAt: null,
            }),
        }),
      );
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );

      const read = yield* toolkit
        .handle("t3_project_read", { projectId: harness.projectId })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

      expect(read.at(-1)?.result).toMatchObject({
        defaultModelSelection: overrideModel,
        defaultThreadEnvMode: "worktree",
        scripts: overrideScripts,
        autoPull: true,
      });
    }),
);

it.effect("a project update or create that is refused tells the agent why", () =>
  Effect.gen(function* () {
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const detail = "Project monograms must contain at most two characters.";
    const dependencies = Layer.merge(
      harness.dependencies,
      Layer.mock(Project.ProjectService)({
        update: (input) =>
          Effect.fail(new Project.ProjectInvalidError({ projectId: input.projectId, detail })),
      }),
    );
    const toolkit = yield* ProjectToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(Layer.provide(dependencies)),
      ),
    );

    const refused = yield* toolkit
      .handle("t3_project_update", {
        projectId: harness.projectId,
        projectIcon: { kind: "monogram", text: "ABC", color: "blue" },
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

    expect(refused.at(-1)?.result).toMatchObject({ code: "invalid_request", message: detail });

    // A project started from its title has no folder yet for tracked folders to be checked against.
    const dropped = yield* toolkit
      .handle("t3_project_create", {
        title: "Wrapper",
        trackedFolders: [{ path: "/repos/api", name: "api" }],
      })
      .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
    expect(dropped.at(-1)?.result).toMatchObject({ code: "invalid_request" });
  }),
);

it.effect("a launch refusing a sent attachment says how to prepare a fresh upload", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const launched: Array<ThreadLaunch.ThreadLaunchInput> = [];
      const { projectId, modelSelection, dependencies } = clientLaunchHarness({
        runtimeModeCeiling: "full-access",
        launched,
      });
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const result = yield* toolkit
        .handle("t3_thread_launch", {
          projectId,
          modelSelection,
          title: "Reuse",
          message: "Look at this",
          attachments: [
            {
              type: "image",
              id: "thread-source-c4d0134a-3f9e-4384-bcc1-74a09c5eadc7",
              name: "shot.png",
              mimeType: "image/png",
              sizeBytes: 68,
            },
          ],
        })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));

      expect(launched).toHaveLength(0);
      expect(result.at(-1)?.result).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("t3_attachment_prepare_upload"),
      });
    }),
  ),
);

it.effect("creating a project through MCP says why its folder was refused", () =>
  Effect.gen(function* () {
    const harness = clientLaunchHarness({ runtimeModeCeiling: "full-access", launched: [] });
    const folder = { workspaceRoot: "~/gone", normalizedWorkspaceRoot: "/home/user/gone" };
    for (const [cause, code, message] of [
      [
        new WorkspacePaths.WorkspaceRootNotExistsError(folder),
        "invalid_request",
        "Workspace root does not exist: /home/user/gone",
      ],
      [
        new WorkspacePaths.WorkspaceRootNotDirectoryError(folder),
        "invalid_request",
        "Workspace root is not a directory: /home/user/gone",
      ],
      [new Error("private detail"), "orchestration_error", expect.not.stringContaining("private")],
    ] as const) {
      const dependencies = Layer.merge(
        harness.dependencies,
        Layer.mock(Project.ProjectService)({
          create: () =>
            Effect.fail(
              new Project.ProjectOperationError({ operation: "normalize-workspace", cause }),
            ),
        }),
      );
      const toolkit = yield* ProjectToolkit.pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(ProjectHandlers.layer).pipe(
            Layer.provide(dependencies),
          ),
        ),
      );
      const refused = yield* toolkit
        .handle("t3_project_create", { title: "gone", workspaceRoot: "~/gone" })
        .pipe(Stream.unwrap, Stream.runCollect, Effect.provide(dependencies));
      expect(refused.at(-1)?.result).toMatchObject({ code, message });
    }
  }),
);
