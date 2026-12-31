import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ChatAttachmentId,
  ComposerContextId,
  CommandId,
  EnvironmentId,
  EventId,
  GitRefName,
  NodeId,
  linkOriginIsFenced,
  MessageId,
  OrchestratorMcpFailure,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
  PlanId,
  type Project,
  type TaskFolder,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ThreadGroup,
  type ThreadToolOverrides,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Context from "effect/Context";
import * as Queue from "effect/Queue";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import { FetchHttpClient } from "effect/http";

import { ATTACHMENT_UPLOAD_ROUTE_PREFIX } from "../../assets/AttachmentUpload.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerHttp from "../../http.ts";
import { gatewayServesThread } from "../../mcp/mcpGatewayPolicy.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EffectOutbox from "../../orchestration-v2/EffectOutbox.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadLaunch from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../orchestration-v2/testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../orchestration-v2/testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as GitWorkflow from "../../git/GitWorkflowService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlRepositoryService from "../../sourceControl/SourceControlRepositoryService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "../PeerLinks.testkit.ts";
import * as RemoteDelegation from "../RemoteDelegation.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import * as HandoffScratch from "./HandoffScratch.ts";
import * as ThreadHandoff from "./ThreadHandoff.ts";
import * as PeerLinkRequests from "../PeerLinkRequests.ts";

// A thread on the laptop moves to the box: both are real orchestrators, the
// box behind its real /mcp, OAuth and upload route, the laptop linked to it,
// and both with a real clone of the same repository. The thread arrives with
// its conversation and its git work, and only one copy stays live.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

const git = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "ThreadHandoff.test",
        command: "git",
        cwd,
        args,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }),
    ),
    Effect.map((result) => result.stdout),
    Effect.orDie,
  );

/** An origin and the laptop's and the box's clones of it. */
const makeRepos = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  yield* fileSystem.makeDirectory(seed);
  yield* git(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  yield* git(seed, ["init", "--quiet", "--initial-branch=main"]);
  yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const version = 1;\n");
  yield* git(seed, ["add", "."]);
  yield* git(seed, ["commit", "--quiet", "-m", "start"]);
  yield* git(seed, ["remote", "add", "origin", origin]);
  yield* git(seed, ["push", "--quiet", "origin", "main"]);
  const laptopRepo = path.join(root, "laptop");
  const boxRepo = path.join(root, "box");
  yield* git(root, ["clone", "--quiet", origin, laptopRepo]);
  yield* git(root, ["clone", "--quiet", origin, boxRepo]);
  // A local remote names no repository to match on, so each clone knows the origin by a
  // forge address that git rewrites to the local one.
  const forgeUrl = "https://github.com/acme/handoff-app.git";
  for (const repo of [laptopRepo, boxRepo]) {
    yield* git(repo, ["remote", "set-url", "origin", forgeUrl]);
    yield* git(repo, ["config", `url.${origin}.insteadOf`, forgeUrl]);
  }
  return { root, laptopRepo, boxRepo, origin, forgeUrl };
});

const projectAt = (id: string, workspaceRoot: string): Project => ({
  id: ProjectId.make(id),
  title: "app",
  workspaceRoot,
  // Blank, as a cold enrichment cache leaves it: both sides resolve the
  // clones' shared origin themselves.
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  deletedAt: null,
});

/** Projects whose repository identity is read from their real checkouts, as the service does. */
const layerProjects = (projects: ReadonlyArray<Project>) =>
  Layer.effect(
    ProjectService.ProjectService,
    Effect.gen(function* () {
      const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
      return ProjectService.ProjectService.of({
        getById: (id: ProjectId) =>
          Effect.succeed(Option.fromNullishOr(projects.find((project) => project.id === id))),
        snapshot: Effect.succeed({ projects, updatedAt: projects[0]!.updatedAt }),
        listPage: () =>
          Effect.forEach(projects, (project) =>
            identities
              .resolve(project.workspaceRoot)
              .pipe(Effect.map((repositoryIdentity) => ({ ...project, repositoryIdentity }))),
          ).pipe(Effect.map((listed) => ({ projects: listed, nextCursor: null }))),
        getByWorkspaceRoot: (root: string) =>
          Effect.succeed(
            Option.fromNullishOr(projects.find((project) => project.workspaceRoot === root)),
          ),
        // The No project project exists already, as after the first thread without a project.
        bootstrap: ({ workspaceRoot }: { readonly workspaceRoot: string }) =>
          Effect.fromNullishOr(
            projects.find((project) => project.workspaceRoot === workspaceRoot),
          ).pipe(
            Effect.map((project) => ({ project, created: false })),
            Effect.orDie,
          ),
      } as unknown as ProjectService.ProjectService["Service"]);
    }),
  );

/** What each test runs on: a test HTTP server, git, and Node. */
const layerTestHost = Layer.mergeAll(NodeHttpServer.layerTest, VcsProcess.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** The one provider instance an environment has. */
const layerProvider = (
  name: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  providerSelection: typeof modelSelection,
  holdTurn?: Effect.Effect<void>,
) =>
  ProviderAdapterRegistry.layerSingle({
    ...makeCapturingCodexAdapter(captured, {
      response: `${name} replied.`,
      modelSelection: providerSelection,
      ...(holdTurn === undefined ? {} : { holdTurn }),
    }),
    instanceId: providerSelection.instanceId,
    withholdsProjectConfig: true,
  });

/** A real orchestrator on an in-memory database, with a capturing provider. */
const layerOrchestration = (
  name: string,
  workspace: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  holdTurn?: Effect.Effect<void>,
  providerSelection: typeof modelSelection = modelSelection,
) => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provideMerge(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provideMerge(layerDatabase)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    {
      name,
      runtimePolicyOverride: {
        cwd: workspace,
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
      },
    },
    layerProvider(name, captured, providerSelection, holdTurn),
    { databaseLayer: layerDatabase, threadGroupsEnabled: true },
  );
  return ThreadManagement.layer.pipe(
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
};

const unusedServices = Layer.mergeAll(
  Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({ list: () => Effect.succeed([]) }),
  Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
  Layer.mock(SecretRequests.SecretRequests)({}),
  Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
  Layer.mock(SourceControlRepositoryService.SourceControlRepositoryService)({}),
  Layer.mock(RemoteDelegation.RemoteDelegation)({}),
  Layer.mock(PeerForwarding.PeerForwarding)({}),
  Layer.mock(PeerLinkRequests.PeerLinkRequests)({}),
  Layer.mock(PeerLinks.PeerLinks)({}),
  // The box takes moves; it never starts one.
  Layer.mock(ThreadHandoff.ThreadHandoff)({}),
);

/** The box: its real tools on a real /mcp, with uploads, on its own repo. */
const serveBox = (
  boxRepo: string,
  stateDir: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  projects: ReadonlyArray<Project> = [projectAt("project:box", boxRepo)],
  providerSelection: typeof modelSelection = modelSelection,
  /** Runs before each write of an imported thread, which it can fail. */
  beforeImportWrite: Effect.Effect<void, EventSink.EventSinkWriteError> = Effect.void,
  descriptor = box,
) =>
  Effect.gen(function* () {
    const core = yield* Layer.mergeAll(
      ThreadImportService.layer.pipe(
        Layer.provide(
          Layer.effect(
            EventSink.EventSinkV2,
            EventSink.EventSinkV2.pipe(
              Effect.map((sink) =>
                EventSink.EventSinkV2.of({
                  ...sink,
                  write: (input) => beforeImportWrite.pipe(Effect.andThen(sink.write(input))),
                }),
              ),
            ),
          ),
        ),
        Layer.provide(CommandReceiptStore.layer),
        Layer.provide(EffectOutbox.layer),
        Layer.provide(layerProvider("box", captured, providerSelection)),
        Layer.provideMerge(
          layerOrchestration("box", boxRepo, captured, undefined, providerSelection),
        ),
      ),
      VcsProcess.layer,
    ).pipe(
      Layer.provide(NodeCrypto.layer),
      // Not merged out: uploads are signed, stored and read with the served peer's own.
      Layer.provide(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), stateDir)),
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
      Layer.build,
    );
    const layerCore = Layer.succeedContext(core);
    // One signer for the tool that signs an upload URL and the route that checks it.
    const layerUploads = Layer.succeedContext(
      yield* Layer.mergeAll(AssetSigner.layer, DocumentText.layer).pipe(
        Layer.provide(
          ServerSecretStore.layer.pipe(
            Layer.provideMerge(ServerConfig.layerTest(process.cwd(), stateDir)),
          ),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.build,
      ),
    );
    const tools = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerAttachmentToolkit,
    ).pipe(
      Layer.provide(HandoffImport.layer.pipe(Layer.provide(HandoffGit.layer))),
      Layer.provide(
        ManagedProjectFolders.layer.pipe(
          Layer.provide(
            Layer.mock(GitWorkflow.GitWorkflowService)({
              repositoryRoot: () => Effect.succeed(null),
            }),
          ),
          Layer.provide(ServerConfig.layerTest(process.cwd(), stateDir)),
        ),
      ),
      Layer.provide(
        layerProjects(projects).pipe(Layer.provideMerge(RepositoryIdentityResolver.layer)),
      ),
      Layer.provide(
        Layer.mock(GitVcsDriver.GitVcsDriver)({
          listWorktreePaths: () => Effect.succeed([]),
        }),
      ),
      Layer.provide(unusedServices),
      Layer.provide(layerCore),
      Layer.provide(layerUploads),
      Layer.provide(NodeCrypto.layer),
    );
    const served = yield* servePeer(descriptor, tools, ServerHttp.layerAttachmentUploadRoute).pipe(
      Effect.provide(Layer.merge(layerCore, layerUploads)),
    );
    return {
      ...served,
      orchestrator: Context.get(core, Orchestrator.OrchestratorV2),
      threads: Context.get(core, ThreadManagement.ThreadManagementService),
      settings: Context.get(core, ServerSettings.ServerSettingsService),
    };
  });

/** The laptop: a real orchestrator with a thread mid-conversation, linked to the box. */
const makeLaptop = (
  laptopRepo: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  holdTurn?: Effect.Effect<void>,
  lostImportReplies?: Ref.Ref<number>,
  pauseFirstPack?: Effect.Effect<void>,
  /** Holds each import's reply (by call number from 0) after the box has answered it. */
  holdImportReply?: (call: number) => Effect.Effect<void>,
  laptopProjects: ReadonlyArray<Project> = [projectAt("project:laptop", laptopRepo)],
  taskFolder?: TaskFolder,
  onImport?: {
    /** Answers a refused import as another version of the box would. */
    readonly answerRefusal?: (refusal: OrchestratorMcpFailure) => OrchestratorMcpFailure;
    /** Answers an import here, without the box, as another version of the box would. */
    readonly answerBefore?: (input: unknown) => OrchestratorMcpFailure | undefined;
    /** Fails the first two imports here and keeps them, still to reach the box. */
    readonly delayed?: Array<Effect.Effect<unknown, OrchestratorMcpFailure>>;
    /** Sends the imports after the delayed ones with an upload the box cannot use. */
    readonly unusableUpload?: boolean;
    /** Damages the first move's bundle before it is uploaded. */
    readonly damageFirstBundle?: "junk" | "cut off" | "with another base";
    /** Runs before each import (by call number from 0) leaves for the box. */
    readonly beforeSend?: (call: number) => Effect.Effect<void>;
  },
  // Runs after each settle reads a thread's turns, before it acts on them.
  afterSettleReadsTurns?: Effect.Effect<void>,
  /** Whether its project is the No project one. */
  scratch = false,
) =>
  Effect.gen(function* () {
    const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
    const core = yield* layerOrchestration("laptop", laptopRepo, captured, holdTurn).pipe(
      Layer.provideMerge(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-laptop-" }),
          ),
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
      Layer.build,
    );
    const forwarding =
      lostImportReplies === undefined && holdImportReply === undefined && onImport === undefined
        ? PeerForwarding.layer
        : Layer.effect(
            PeerForwarding.PeerForwarding,
            Effect.gen(function* () {
              const peer = yield* PeerForwarding.PeerForwarding;
              const importCalls = yield* Ref.make(0);
              const sentImports = yield* Ref.make(0);
              return PeerForwarding.PeerForwarding.of({
                ...peer,
                call: (scope, tool, environmentId, input) => {
                  const sent =
                    tool.name === "t3_thread_import" &&
                    onImport?.unusableUpload === true &&
                    (onImport.delayed?.length ?? 2) >= 2 &&
                    typeof input === "object" &&
                    input !== null &&
                    "bundle" in input &&
                    typeof input.bundle === "object"
                      ? {
                          ...input,
                          bundle: {
                            ...input.bundle,
                            attachmentId: "pending-00000000-0000-4000-8000-000000000000",
                          },
                        }
                      : input;
                  const beforeSend =
                    tool.name === "t3_thread_import" ? onImport?.beforeSend : undefined;
                  const leaving =
                    beforeSend === undefined
                      ? Effect.void
                      : Ref.getAndUpdate(sentImports, (count) => count + 1).pipe(
                          Effect.flatMap(beforeSend),
                        );
                  const answered = leaving.pipe(
                    Effect.andThen(peer.call(scope, tool, environmentId, sent)),
                    Effect.tap(() =>
                      tool.name === "t3_thread_import" && lostImportReplies !== undefined
                        ? Ref.getAndUpdate(lostImportReplies, (count) =>
                            Math.max(0, count - 1),
                          ).pipe(
                            Effect.flatMap((count) =>
                              count > 0
                                ? Effect.fail(
                                    new OrchestratorMcpFailure({
                                      code: "orchestration_error",
                                      message: "The linked environment stopped answering.",
                                    }),
                                  )
                                : Effect.void,
                            ),
                          )
                        : Effect.void,
                    ),
                    Effect.mapError((failure) =>
                      tool.name === "t3_thread_import"
                        ? (onImport?.answerRefusal?.(failure) ?? failure)
                        : failure,
                    ),
                  );
                  const before =
                    tool.name === "t3_thread_import" ? onImport?.answerBefore?.(input) : undefined;
                  if (before !== undefined) return Effect.fail(before);
                  const delayed = onImport?.delayed;
                  if (tool.name === "t3_thread_import" && delayed && delayed.length < 2) {
                    return Effect.suspend(() => {
                      delayed.push(answered);
                      return Effect.fail(
                        new OrchestratorMcpFailure({
                          code: "orchestration_error",
                          message: "The linked environment stopped answering.",
                        }),
                      );
                    });
                  }
                  return holdImportReply === undefined || tool.name !== "t3_thread_import"
                    ? answered
                    : Ref.getAndUpdate(importCalls, (count) => count + 1).pipe(
                        Effect.flatMap((call) =>
                          answered.pipe(Effect.ensuring(holdImportReply(call))),
                        ),
                      );
                },
              });
            }),
          ).pipe(Layer.provide(PeerForwarding.layer));
    const damage = onImport?.damageFirstBundle;
    const handoffGit =
      pauseFirstPack === undefined && damage === undefined
        ? HandoffGit.layer
        : Layer.effect(
            HandoffGit.HandoffGit,
            Effect.gen(function* () {
              const git = yield* HandoffGit.HandoffGit;
              const fileSystem = yield* FileSystem.FileSystem;
              const first = yield* Ref.make(true);
              // Names other commits as the base: the bundle still reads, but its base is nowhere.
              const withOtherBase = (whole: Uint8Array) => {
                const header = new TextDecoder("latin1").decode(whole.subarray(0, 4096));
                const head = header.slice(0, header.indexOf("\n\n"));
                if (!/^-[0-9a-f]{40}/m.test(head)) throw new Error("The bundle names no base.");
                const other = head.replace(
                  /^-([0-9a-f]{40})/gm,
                  (_, oid: string) =>
                    `-${[...oid].map((digit) => (15 - parseInt(digit, 16)).toString(16)).join("")}`,
                );
                const bytes = whole.slice();
                bytes.set(new TextEncoder().encode(other));
                return bytes;
              };
              const damaged = (packed: HandoffGit.HandoffPackage) =>
                Effect.gen(function* () {
                  const whole = yield* fileSystem.readFile(packed.bundlePath);
                  const bytes =
                    damage === "junk"
                      ? new TextEncoder().encode("not a bundle\n")
                      : damage === "with another base"
                        ? withOtherBase(whole)
                        : whole.subarray(0, packed.bundleBytes / 2);
                  yield* fileSystem.writeFile(packed.bundlePath, bytes);
                  return { ...packed, bundleBytes: bytes.byteLength };
                }).pipe(Effect.orDie);
              return HandoffGit.HandoffGit.of({
                ...git,
                pack: (input) =>
                  Ref.getAndSet(first, false).pipe(
                    Effect.flatMap((isFirst) =>
                      (isFirst ? (pauseFirstPack ?? Effect.void) : Effect.void).pipe(
                        Effect.andThen(
                          isFirst && damage !== undefined
                            ? git.pack(input).pipe(Effect.flatMap(damaged))
                            : git.pack(input),
                        ),
                      ),
                    ),
                  ),
              });
            }),
          ).pipe(Layer.provide(HandoffGit.layer));
    const threadsHere =
      afterSettleReadsTurns === undefined
        ? Layer.empty
        : Layer.effect(
            ThreadManagement.ThreadManagementService,
            Effect.gen(function* () {
              const threads = yield* ThreadManagement.ThreadManagementService;
              return ThreadManagement.ThreadManagementService.of({
                ...threads,
                getThreadRecords: (id, kinds, options) => {
                  const read: ReadonlyArray<string> = kinds;
                  return threads
                    .getThreadRecords(id, kinds, options)
                    .pipe(
                      Effect.tap(() =>
                        read.includes("runs") && read.includes("messages")
                          ? afterSettleReadsTurns
                          : Effect.void,
                      ),
                    );
                },
              });
            }),
          ).pipe(Layer.provide(Layer.succeedContext(core)));
    const layerHere = ThreadHandoff.layer.pipe(
      Layer.provideMerge(forwarding),
      Layer.provide(handoffGit),
      Layer.provide(
        Layer.mock(TaskFolders.TaskFolders)({
          find: (target) =>
            Effect.succeed(
              taskFolder !== undefined && target.startsWith(taskFolder.root) ? taskFolder : null,
            ),
        }),
      ),
      Layer.provide(
        Layer.mock(ManagedProjectFolders.ManagedProjectFolders)({
          namedProjectsRoot: "/p",
          isScratchProject: () => Effect.succeed(scratch),
        }),
      ),
      Layer.provide(
        layerProjects(laptopProjects).pipe(Layer.provideMerge(RepositoryIdentityResolver.layer)),
      ),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(laptop.environmentId),
          getDescriptor: Effect.succeed(laptop),
        }),
      ),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(threadsHere),
      Layer.provide(Layer.succeedContext(core)),
      Layer.provide(VcsProcess.layer),
      Layer.provide(NodeCrypto.layer),
      // Uploads go to the box's own address, not the test server's.
      Layer.provide(FetchHttpClient.layer),
      Layer.provideMerge(NodeServices.layer),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    return {
      links: Context.get(linking, PeerLinks.PeerLinks),
      sink: Context.get(core, EventSink.EventSinkV2),
      orchestrator: Context.get(core, Orchestrator.OrchestratorV2),
      threads: Context.get(core, ThreadManagement.ThreadManagementService),
      handoff: Context.get(here, ThreadHandoff.ThreadHandoff),
      attachmentsDir: Context.get(core, ServerConfig.ServerConfig).attachmentsDir,
    };
  });

const threadId = ThreadId.make("thread:laptop-login");

/** The laptop's thread: one finished turn about the bug, on the laptop's checkout. */
const createThread = (
  laptopEnv: Pick<Effect.Success<ReturnType<typeof makeLaptop>>, "orchestrator">,
  laptopRepo: string,
  id = threadId,
) =>
  laptopEnv.orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:create:${id}`),
    threadId: id,
    projectId: ProjectId.make("project:laptop"),
    title: "Flaky login test",
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: laptopRepo,
  });

const seedThread = (laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>, laptopRepo: string) =>
  Effect.gen(function* () {
    yield* laptopEnv.orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:create:laptop-login"),
      threadId,
      projectId: ProjectId.make("project:laptop"),
      title: "Flaky login test",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: laptopRepo,
    });
    yield* laptopEnv.orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:send:laptop-login"),
      threadId,
      messageId: MessageId.make("message:laptop-login:1"),
      text: "LAPTOP_QUESTION: why does the login test flake?",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    yield* idle(laptopEnv.orchestrator, threadId);
  });

it.live.each([
  { lost: 2, rejected: 0, access: "full-access" as const },
  { lost: 0, rejected: 2, access: "auto" as const },
])(
  "a move keeps its attachments after $lost lost replies and $rejected failed writes",
  ({ lost, rejected, access }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const failures = yield* Ref.make(rejected);
        const b = yield* serveBox(
          boxRepo,
          path.join(root, "box-state"),
          turns,
          undefined,
          undefined,
          Ref.getAndUpdate(failures, (left) => Math.max(0, left - 1)).pipe(
            Effect.flatMap((left) =>
              left === 0
                ? Effect.void
                : Effect.fail(new EventSink.EventSinkWriteError({ eventCount: 1 })),
            ),
          ),
          descriptorOf(box.environmentId, "Box", { threadHandoffAttachments: true }),
        );
        const dropped = yield* Ref.make(lost);
        const a = yield* makeLaptop(laptopRepo, turns, undefined, dropped);
        yield* linkTo(a.links, b, access);
        yield* createThread(a, laptopRepo);
        const now = yield* DateTime.now;
        const id = ChatAttachmentId.make(
          "thread-laptop-login-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        );
        const bytes = Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jqHcAAAAASUVORK5CYII=",
          "base64",
        );
        const image = {
          type: "image" as const,
          id,
          name: "screenshot.png",
          mimeType: "image/png",
          sizeBytes: bytes.length,
        };
        const contextId = ComposerContextId.make("image-login");
        const answerId = MessageId.make("message:laptop-answer");
        const replyId = ComposerContextId.make("reply-login");
        const text =
          "This is the screenshot: [screenshot](t3-context://v1/image/image-login), fix [cart.js L2](t3-context://v1/review-comment/comment)";
        const comment = {
          version: 1 as const,
          kind: "review-comment" as const,
          contextId: ComposerContextId.make("comment"),
          label: "cart.js L2",
          sectionId: "section",
          sectionTitle: "Changes",
          filePath: "cart.js",
          startIndex: 1,
          endIndex: 1,
          rangeLabel: "L2",
          text: "Rename this to grandTotal73.",
          diff: "+const total = 0;",
        };
        const annotation = {
          version: 1 as const,
          kind: "preview-annotation" as const,
          contextId: ComposerContextId.make("annotation"),
          label: "Login form",
          annotationId: "annotation-1",
          pageUrl: "https://example.test/login",
          pageTitle: "Login",
          comment: "Center the submit button.",
          targetSummary: "button.submit",
          styleChanges: [],
          screenshotContextId: contextId,
        };
        const withoutScreenshot = {
          ...annotation,
          contextId: ComposerContextId.make("annotation-alone"),
          screenshotContextId: ComposerContextId.make("image-that-stays"),
        };
        const oversized = Array.from({ length: 64 }, (_, index) => ({
          version: 1 as const,
          kind: "terminal" as const,
          contextId: ComposerContextId.make(`terminal-${index}`),
          label: "Terminal",
          terminalId: "terminal",
          terminalLabel: "Terminal",
          lineStart: 1,
          lineEnd: 1,
          text: "x".repeat(64_000),
        }));
        const fileText = "Saved notes for this thread.";
        const fileId = ChatAttachmentId.make(
          "thread-laptop-login-bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee-txt",
        );
        const file = {
          type: "file" as const,
          id: fileId,
          name: "notes.txt",
          mimeType: "text/plain",
          sizeBytes: Buffer.byteLength(fileText),
        };
        const common = {
          threadId,
          runId: null,
          nodeId: null,
          creationSource: "web" as const,
          streaming: false,
        };
        yield* fs.writeFile(path.join(a.attachmentsDir, `${id}.png`), bytes);
        yield* fs.writeFileString(path.join(a.attachmentsDir, `${fileId}.txt`), fileText);
        yield* a.sink.write({
          events: [
            ...shownMessage(1, {
              ...common,
              id: answerId,
              role: "assistant",
              createdBy: "agent",
              text: "Open the log",
              attachments: [],
              createdAt: now,
              updatedAt: now,
            }),
            ...shownMessage(2, {
              id: MessageId.make("message:laptop-attachment"),
              threadId,
              runId: null,
              nodeId: null,
              role: "user",
              text,
              context: {
                version: 1,
                records: [
                  {
                    version: 1,
                    contextId,
                    label: image.name,
                    kind: "image",
                    attachmentId: id,
                    name: image.name,
                    mimeType: image.mimeType,
                    sizeBytes: image.sizeBytes,
                  },
                  {
                    version: 1,
                    contextId: replyId,
                    kind: "response",
                    label: "Open the log",
                    itemId: TurnItemId.make("item:laptop-answer"),
                    citation: {
                      version: 1,
                      threadId,
                      environmentId: laptop.environmentId,
                      messageId: answerId,
                      text: "Open the log",
                      start: 0,
                      end: 12,
                      prefix: "",
                      suffix: "",
                    },
                  },
                  comment,
                  annotation,
                  withoutScreenshot,
                ],
              },
              attachments: [image],
              createdBy: "user",
              creationSource: "web",
              createdAt: DateTime.add(now, { milliseconds: 1 }),
              updatedAt: DateTime.add(now, { milliseconds: 1 }),
              streaming: false,
            }),
            ...shownMessage(3, {
              ...common,
              id: MessageId.make("message:laptop-file"),
              role: "user",
              createdBy: "user",
              text: "",
              attachments: [file],
              createdAt: DateTime.add(now, { milliseconds: 2 }),
              updatedAt: DateTime.add(now, { milliseconds: 2 }),
            }),
            ...shownMessage(4, {
              ...common,
              id: MessageId.make("message:laptop-oversized"),
              role: "user",
              createdBy: "user",
              text: "Explain this output",
              attachments: [],
              context: { version: 1, records: oversized },
              createdAt: DateTime.add(now, { milliseconds: 3 }),
              updatedAt: DateTime.add(now, { milliseconds: 3 }),
            }),
          ],
        });

        yield* a.handoff.start({ threadId, environmentId: box.environmentId }).pipe(Effect.flip);
        if (rejected > 0) {
          expect((yield* b.orchestrator.getShellSnapshot()).threads).toHaveLength(0);
          expect(
            (yield* fs.readDirectory(b.attachmentsDir)).filter((name) =>
              name.startsWith("thread-"),
            ),
          ).toEqual([]);
        }
        yield* a.handoff.settle(threadId);
        const move = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
        expect(move?.state).toBe("departed");
        if (move?.state !== "departed") return;
        const received = yield* idle(b.orchestrator, move.threadId);
        const answer = received.messages.find((message) => message.text === "Open the log")!;
        const message = received.messages.find((message) => message.text === text);
        expect(message?.attachments).toEqual([
          expect.objectContaining({
            ...image,
            id: expect.not.stringMatching(id),
          }),
        ]);
        const [attachment] = message!.attachments;
        expect(message?.context?.records).toMatchObject([
          { contextId, attachmentId: attachment!.id },
          {
            contextId: replyId,
            citation: {
              environmentId: box.environmentId,
              threadId: move.threadId,
              messageId: answer.id,
            },
          },
          comment,
          annotation,
          { contextId: withoutScreenshot.contextId, comment: withoutScreenshot.comment },
        ]);
        expect(message?.context?.records.at(-1)).not.toHaveProperty("screenshotContextId");
        // More context than a move carries stays behind; its message does not.
        const explain = received.messages.find(({ text }) => text === "Explain this output");
        expect(explain).toBeDefined();
        expect(explain?.context).toBeUndefined();
        const fileMessage = received.messages.find(({ attachments }) =>
          attachments.some(({ name }) => name === file.name),
        )!;
        expect(fileMessage.text).toBe("");
        expect(received.messages.indexOf(answer)).toBeLessThan(received.messages.indexOf(message!));
        expect(received.messages.indexOf(message!)).toBeLessThan(
          received.messages.indexOf(fileMessage),
        );
        expect(
          yield* fs.readFileString(
            path.join(b.attachmentsDir, `${fileMessage.attachments[0]!.id}.txt`),
          ),
        ).toBe(fileText);
        expect(yield* fs.readFileString(path.join(a.attachmentsDir, `${fileId}.txt`))).toBe(
          fileText,
        );
        expect((yield* Ref.get(turns))[0]?.text).toContain(file.name);
        expect(yield* fs.readFile(path.join(b.attachmentsDir, `${attachment!.id}.png`))).toEqual(
          bytes,
        );
        expect(yield* fs.readFile(path.join(a.attachmentsDir, `${id}.png`))).toEqual(bytes);
        expect(
          (yield* fs.readDirectory(b.attachmentsDir)).filter((name) => name.endsWith(".png")),
        ).toHaveLength(1);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

/** The thread's projection once `done` holds, read after each of its events. */
const until = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  id: ThreadId,
  done: (projection: OrchestrationV2ThreadProjection) => boolean,
) =>
  orchestrator.streamStoredEvents.pipe(
    Stream.filter((stored) => stored.event.threadId === id),
    Stream.mapEffect(() => orchestrator.getThreadProjection(id)),
    Stream.filter(done),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.orDie,
  );

/** The records one message leaves: the message and its row in the timeline, which a move reads. */
const shownMessage = (
  ordinal: number,
  message: OrchestrationV2ConversationMessage,
): ReadonlyArray<OrchestrationV2DomainEvent> => {
  const common = {
    id: TurnItemId.make(`turn-item:${message.id}`),
    threadId: message.threadId,
    runId: message.runId,
    nodeId: message.nodeId,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1_000 + ordinal,
    status: "completed" as const,
    title: null,
    startedAt: message.createdAt,
    completedAt: message.updatedAt,
    updatedAt: message.updatedAt,
    messageId: message.id,
    text: message.text,
    attachments: message.attachments,
  };
  return [
    {
      id: EventId.make(`event:${message.id}`),
      threadId: message.threadId,
      type: "message.updated",
      occurredAt: message.createdAt,
      payload: message,
    },
    {
      id: EventId.make(`event:item:${message.id}`),
      threadId: message.threadId,
      type: "turn-item.updated",
      occurredAt: message.createdAt,
      payload:
        message.role === "user"
          ? {
              ...common,
              type: "user_message",
              createdBy: message.createdBy,
              creationSource: message.creationSource,
              inputIntent: "turn_start",
              ...(message.context === undefined ? {} : { context: message.context }),
            }
          : { ...common, type: "assistant_message", streaming: message.streaming },
    },
  ];
};

const idle = (orchestrator: Orchestrator.OrchestratorV2["Service"], id: ThreadId) =>
  until(
    orchestrator,
    id,
    (projection) =>
      projection.runs.length > 0 &&
      projection.runs.every(
        (run) => !["queued", "starting", "running", "waiting", "preparing"].includes(run.status),
      ),
  );

it.live.each([{ client: "current" }, { client: "older" }])(
  "a box without attachment support gets the text once a $client client starts the move",
  ({ client }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const a = yield* makeLaptop(laptopRepo, turns);
        yield* linkTo(a.links, b, "full-access");
        yield* createThread(a, laptopRepo);
        const now = yield* DateTime.now;
        yield* a.sink.write({
          events: [
            ...shownMessage(4, {
              id: MessageId.make("message:laptop-attachment"),
              threadId,
              runId: null,
              nodeId: null,
              role: "user",
              text: "See the screenshot",
              attachments: [
                {
                  type: "image",
                  id: ChatAttachmentId.make(
                    "thread-laptop-login-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
                  ),
                  name: "screenshot.png",
                  mimeType: "image/png",
                  sizeBytes: 10,
                },
              ],
              createdBy: "user",
              creationSource: "web",
              createdAt: now,
              updatedAt: now,
              streaming: false,
            }),
          ],
        });

        const options = yield* a.handoff.options(threadId);
        expect(options).toMatchObject({
          attachments: { legacy: { omitted: [{ name: "screenshot.png", reason: "unsupported" }] } },
        });
        yield* a.handoff
          .start({ threadId, environmentId: box.environmentId, attachmentNoticeKey: null })
          .pipe(Effect.flip);
        expect((yield* b.orchestrator.getShellSnapshot()).threads).toHaveLength(0);
        const moved = yield* a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          // An older client does not know the notice, and moved such a thread before.
          ...(client === "older" ? {} : { attachmentNoticeKey: options.attachments?.legacy.key }),
        });
        expect(moved.state).toBe("departed");
        if (moved.state !== "departed") return;
        const received = yield* b.orchestrator.getThreadProjection(moved.threadId);
        expect(
          received.messages.find(({ text }) => text === "See the screenshot")?.attachments,
        ).toEqual([]);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("picks the active clone of the fork over its upstream and an archived clone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo, origin, forgeUrl } = yield* makeRepos;
      const oldRepo = path.join(root, "old");
      yield* git(root, ["clone", "--quiet", origin, oldRepo]);
      yield* git(oldRepo, ["remote", "set-url", "origin", forgeUrl]);
      const upstream = path.join(root, "upstream");
      const upstreamUrl = "https://github.com/company/handoff-app.git";
      yield* git(laptopRepo, ["remote", "add", "upstream", upstreamUrl]);
      yield* git(root, ["clone", "--quiet", origin, upstream]);
      yield* git(upstream, ["remote", "set-url", "origin", upstreamUrl]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const active = projectAt("project:box", boxRepo);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        projectAt("project:upstream", upstream),
        active,
        { ...projectAt("project:old", oldRepo), title: "old", archivedAt: active.updatedAt },
      ]);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);

      expect((yield* a.handoff.options(threadId)).options).toMatchObject([
        { environmentId: box.environmentId, projectId: active.id, reason: null },
      ]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("finishes the original thread move after disconnecting during packaging", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const packaging = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        Deferred.succeed(packaging, undefined).pipe(Effect.andThen(Deferred.await(resume))),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);

      const request = yield* a.handoff
        .start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(packaging);
      const source = yield* a.orchestrator.getThreadProjection(threadId);
      // A WebSocket disconnect interrupts its outstanding request.
      const disconnect = yield* Fiber.interrupt(request).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(disconnect);

      const after = yield* until(
        a.orchestrator,
        threadId,
        ({ thread }) => thread.handoff?.state === "departed",
      );
      expect(after.thread.handoff?.handoffId).toBe(source.thread.handoff?.handoffId);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  { lost: 0, checkoutRemoved: false },
  { lost: 2, checkoutRemoved: false },
  { lost: 2, checkoutRemoved: true },
])(
  "a thread moves with its conversation and work after $lost lost import replies (checkout removed: $checkoutRemoved)",
  ({ lost, checkoutRemoved }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), boxTurns);
        const dropped = yield* Ref.make(lost);
        const a = yield* makeLaptop(laptopRepo, laptopTurns, undefined, dropped);
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, laptopRepo);
        yield* a.orchestrator.dispatch({
          type: "thread.pin",
          commandId: CommandId.make("command:pin:laptop-login"),
          threadId,
          orderKey: "gm",
        });
        const { pinnedAt } = (yield* a.orchestrator.getThreadProjection(threadId)).thread;

        // The thread's work on the laptop: an unpushed commit, then uncommitted edits.
        yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 2;\n",
        );
        yield* git(laptopRepo, ["commit", "--quiet", "-am", "unpushed fix"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 3;\n",
        );
        yield* fileSystem.writeFileString(path.join(laptopRepo, "notes.md"), "# findings\n");

        expect((yield* a.handoff.options(threadId)).options).toEqual([
          {
            environmentId: box.environmentId,
            label: "Box",
            projectId: "project:box",
            reason: null,
          },
        ]);
        const start = a.handoff.start({ threadId, environmentId: box.environmentId });
        if (lost > 0) {
          yield* Effect.flip(start);
          const before = yield* a.orchestrator.getThreadProjection(threadId);
          expect(before.thread.handoff?.state).toBe("departing");
          if (checkoutRemoved) {
            expect((yield* b.orchestrator.getShellSnapshot()).threads).toHaveLength(1);
            yield* fileSystem.remove(laptopRepo, { recursive: true });
          }
          yield* a.handoff.settle(threadId);
        } else {
          yield* start;
        }
        const source = yield* a.orchestrator.getThreadProjection(threadId);
        const moved = source.thread.handoff;
        expect(moved?.state).toBe("departed");
        if (moved?.state !== "departed") return;

        // On the box: the thread, its history, its first run with that context.
        const there = yield* idle(b.orchestrator, moved.threadId);
        expect(there.thread.historyOrigin).toBe("v1_import");
        expect(pinnedAt).toBeDefined();
        expect(there.thread).toMatchObject({ pinnedAt, pinOrderKey: "gm" });
        expect(there.messages.some((message) => message.text.includes("LAPTOP_QUESTION"))).toBe(
          true,
        );
        const [firstTurn] = yield* Ref.get(boxTurns);
        expect(firstTurn?.text).toContain("LAPTOP_QUESTION");
        expect(firstTurn?.text).toContain("Continue where it left off.");
        // ...in a new worktree on the branch, with the commit and the edits.
        const worktree = there.thread.worktreePath!;
        expect(there.thread.branch).toBe("fix/login");
        expect((yield* git(worktree, ["log", "-1", "--format=%s"])).trim()).toBe("unpushed fix");
        expect(yield* fileSystem.readFileString(path.join(worktree, "app.ts"))).toBe(
          "export const version = 3;\n",
        );
        expect(yield* fileSystem.readFileString(path.join(worktree, "notes.md"))).toBe(
          "# findings\n",
        );

        // On the laptop: read-only, pointing at the box.
        const here = yield* a.orchestrator.getThreadProjection(threadId);
        expect(here.thread.handoff).toMatchObject({ state: "departed", threadId: moved.threadId });
        const refused = yield* a.orchestrator
          .dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:send:after-move"),
            threadId,
            messageId: MessageId.make("message:after-move"),
            text: "Still here?",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          })
          .pipe(Effect.flip);
        expect(refused.message).toBe("This thread moved to Box. Continue it there.");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moves with the conversation it shows, across forks and rewinds", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      const forkId = ThreadId.make("thread:laptop-login:fork");
      const send = Effect.fnUntraced(function* (id: ThreadId, text: string) {
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:send:${text}`),
          threadId: id,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        return (yield* idle(a.orchestrator, id)).runs.at(-1)!;
      });
      // What "Edit from here" records for each turn it takes back.
      const rewind = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
        const now = yield* DateTime.now;
        yield* a.sink.write({
          events: [
            {
              type: "run.updated",
              id: EventId.make(`event:rewind:${run.id}`),
              threadId: run.threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "rolled_back", completedAt: now },
            },
          ],
        });
      });
      const moved = Effect.fnUntraced(function* (id: ThreadId) {
        const handoff = yield* a.handoff.start({ threadId: id, environmentId: box.environmentId });
        if (handoff.state !== "departed") return yield* Effect.die("the thread did not move");
        const { messages } = yield* idle(b.orchestrator, handoff.threadId);
        return messages.flatMap((message) =>
          message.runId === null ? [`${message.role}: ${message.text}`] : [],
        );
      });

      yield* createThread(a, laptopRepo);
      yield* send(threadId, "BEFORE_FORK");
      const later = yield* send(threadId, "REWOUND_AFTER_FORK");
      yield* a.orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("command:fork:laptop-login"),
        sourceThreadId: threadId,
        targetThreadId: forkId,
        sourcePoint: { type: "run", runId: later.id },
        createdBy: "user",
        creationSource: "web",
      });
      yield* rewind(later);
      yield* send(forkId, "IN_FORK");
      const planTime = yield* DateTime.now;
      const projection = yield* a.orchestrator.getThreadProjection(forkId);
      const replied = projection.turnItems.find((item) => item.type === "assistant_message")!;
      const lastOrdinal = Math.max(...projection.turnItems.map((item) => item.ordinal));
      yield* a.sink.write({
        events: Array.from({ length: 1_995 }, (_, index) => ({
          type: "turn-item.updated" as const,
          id: EventId.make(`event:plan:${index}`),
          threadId: forkId,
          occurredAt: planTime,
          payload: {
            ...replied,
            id: TurnItemId.make(`turn-item:plan:${index}`),
            nativeItemRef: null,
            ordinal: lastOrdinal + index + 1,
            type: "proposed_plan" as const,
            planId: PlanId.make(`plan:${index}`),
            markdown: "A plan that is not part of the conversation.",
            streaming: false,
            startedAt: planTime,
            completedAt: planTime,
            updatedAt: planTime,
          },
        })),
      });
      yield* rewind(yield* send(forkId, "REWOUND_IN_FORK"));

      const reply = "assistant: laptop replied.";
      // A fork keeps showing a turn its source rewound later, so that turn moves too.
      expect(yield* moved(forkId)).toEqual([
        "user: BEFORE_FORK",
        reply,
        "user: REWOUND_AFTER_FORK",
        reply,
        "user: IN_FORK",
        reply,
      ]);
      expect(yield* moved(threadId)).toEqual(["user: BEFORE_FORK", reply]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread whose subagents were stopped moves with their task and their work", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const releases = yield* Queue.unbounded<void>();
      const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
      yield* linkTo(a.links, b, "full-access");
      const seeding = yield* seedThread(a, laptopRepo).pipe(Effect.forkScoped);
      const asked = (yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      )).runs.at(-1)!;
      yield* a.orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("command:delegate:laptop-login"),
        parentThreadId: threadId,
        parentRunId: asked.id,
        parentNodeId: asked.rootNodeId!,
        task: "SUBAGENT_TASK: bisect the flake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      // The thread's own turn ends; its subagent is still at work.
      yield* Queue.offer(releases, undefined);
      yield* Fiber.join(seeding);
      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused.message).toContain("subagents are still working");

      yield* a.threads.stopDelegatedTasks({
        threadId,
        commandId: CommandId.make("command:delegate:laptop-login:stop"),
      });
      // The subagent worked in a checkout of its own, and left a file there.
      const child = (yield* a.orchestrator.getThreadProjection(threadId)).subagents[0]!
        .childThreadId!;
      const own = path.join(root, "laptop-subagent");
      yield* git(laptopRepo, ["worktree", "add", "--quiet", "-b", "sub/bisect", own]);
      // Only the subagent branch uses LFS.
      yield* fileSystem.writeFileString(
        path.join(own, "asset.bin"),
        `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 123\n`,
      );
      yield* git(own, ["add", "asset.bin"]);
      yield* git(own, ["commit", "--quiet", "-m", "Add LFS asset"]);
      yield* git(own, ["push", "--quiet", "--no-verify", "origin", "HEAD"]);
      yield* fileSystem.writeFileString(path.join(own, "bisect.md"), "# first bad commit\n");
      yield* a.orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:delegate:laptop-login:checkout"),
        threadId: child,
        branch: "sub/bisect",
        worktreePath: own,
      });
      const [stopped] = (yield* until(a.orchestrator, threadId, (projection) =>
        ["cancelled", "interrupted"].includes(projection.subagents[0]?.status ?? ""),
      )).subagents;
      // Nothing here delivers the stop note to the thread, which is what clears the task.
      yield* a.orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("command:delegate:laptop-login:dispose"),
        parentThreadId: threadId,
        taskId: stopped!.id,
      });
      const answer = "LAPTOP_ANSWER: retry race. " + "trace ".repeat(1000);
      const replied = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.find(
        (item) => item.type === "assistant_message",
      )!;
      // The newest result alone exceeds one report chunk. Older reports exhaust both budgets.
      const newest = "結果".repeat(3900) + " NEWEST_RESULT";
      yield* a.sink.write({
        events: [
          {
            type: "message.updated",
            threadId,
            runId: asked.id,
            id: EventId.make("event:laptop:answer"),
            occurredAt: stopped!.updatedAt,
            payload: {
              id: MessageId.make("message:laptop:answer"),
              threadId,
              runId: asked.id,
              nodeId: asked.rootNodeId,
              role: "assistant",
              text: answer,
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: stopped!.updatedAt,
              updatedAt: stopped!.updatedAt,
            },
          },
          {
            type: "turn-item.updated",
            threadId,
            runId: asked.id,
            id: EventId.make("event:laptop:answer:item"),
            occurredAt: stopped!.updatedAt,
            payload: {
              ...replied,
              id: TurnItemId.make("turn-item:laptop:answer"),
              messageId: MessageId.make("message:laptop:answer"),
              text: answer,
              ordinal: replied.ordinal + 1,
            },
          },
          {
            type: "subagent.updated",
            threadId,
            id: EventId.make("event:report:latest"),
            occurredAt: stopped!.updatedAt,
            payload: { ...stopped!, startedAt: stopped!.updatedAt, result: newest },
          },
          ...Array.from({ length: 21 }, (_, index) => ({
            type: "subagent.updated" as const,
            threadId,
            id: EventId.make(`event:report:${index}`),
            occurredAt: stopped!.updatedAt,
            payload: {
              ...stopped!,
              id: NodeId.make(`node:report:${index}`),
              childThreadId: null,
              startedAt: null,
              origin: "provider_native" as const,
              status: "completed" as const,
              prompt: `Check log ${index} for retries`,
              result: `LOG_RESULT ${index} found retries ` + "x".repeat(7900),
            },
          })),
        ],
      });
      yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      if (moved?.state !== "departed") return yield* Effect.die("the thread did not move");
      const there = yield* idle(b.orchestrator, moved.threadId);
      const reports = there.messages.find((message) =>
        message.text.includes("Task: SUBAGENT_TASK: bisect the flake"),
      );
      expect(reports?.role).toBe("assistant");
      expect(reports?.text).toContain("(interrupted)");
      const branch = `t3code/moved/${moved.handoffId.slice(0, 8)}/1-sub-bisect`;
      expect(there.thread.movedSubagentBranches).toEqual([branch]);
      const first = (yield* Ref.get(turns)).find((turn) => turn.threadId === moved.threadId);
      expect(first?.text).toContain(`${branch} (Git LFS pointers)`);
      expect(first?.text).toContain("LFS endpoint already trusted on this machine");
      expect(first?.text).toContain("LOG_RESULT");
      expect(first?.text).toContain("SUBAGENT_TASK");
      expect(first?.text).toContain("NEWEST_RESULT");
      expect(first?.text).toContain("LAPTOP_QUESTION");
      expect(first?.text).toContain("LAPTOP_ANSWER");
      // The history as a later move reads it.
      const byTime = (yield* b.threads.getThreadRecords(moved.threadId, ["messages"], {
        messageRoles: ["user", "assistant"],
        recentMessageLimit: 2_000,
      })).messages;
      expect(byTime.map((message) => message.id)).toEqual(
        there.messages
          .filter((message) => message.role === "user" || message.role === "assistant")
          .map((message) => message.id),
      );
      const ordered = byTime.map((message) => message.text).join("\n");
      const at = (text: string) => ordered.indexOf(text);
      // Oldest subagent first, as they ran, and the newest just before the last exchange.
      expect(at("Check log 0 for")).toBeGreaterThan(-1);
      expect(at("Check log 0 for")).toBeLessThan(at("Check log 1 for"));
      expect(at("Check log 1 for")).toBeLessThan(at("Check log 10 for"));
      expect(at("Check log 9 for")).toBeLessThan(at("Task: SUBAGENT_TASK"));
      expect(at("Task: SUBAGENT_TASK")).toBeLessThan(at("LAPTOP_QUESTION"));
      expect(at("LAPTOP_QUESTION")).toBeLessThan(at("LAPTOP_ANSWER"));
      const summary = there.contextHandoffs[0]?.summaryText;
      expect(summary).toContain("LAPTOP_QUESTION");
      expect(summary).toContain("LAPTOP_ANSWER");
      const history = there.messages.map((message) => message.text).join("\n");
      expect(history).toContain("Check log 0 for retries");
      expect(history).toContain("LOG_RESULT 0 found retries");
      expect(reports?.text).toContain(`here as the branch ${branch}, whose last commit holds`);
      expect((yield* git(boxRepo, ["show", `${branch}:bisect.md`])).trim()).toBe(
        "# first bad commit",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** As a box from before moves carried groups, tool switches, pins and subagent branches answers them. */
const olderBox = (input: unknown) => {
  const unknown = ["group", "toolOverrides", "pin", "subagentBranches"].filter(
    (name) => typeof input === "object" && input !== null && name in input,
  );
  return unknown.length === 0
    ? undefined
    : new OrchestratorMcpFailure({
        code: "invalid_request",
        message: `Invalid parameters for tool 't3_thread_import': Unknown argument${unknown.length === 1 ? "" : "s"} ${unknown.map((name) => `"${name}"`).join(", ")}. Accepted arguments: source, projectId, bundle, messages.`,
      });
};

/** A finished subagent left an unpushed commit in a checkout of its own, which this returns. */
const leaveSubagentWork = Effect.fnUntraced(function* (
  a: Effect.Success<ReturnType<typeof makeLaptop>>,
  laptopRepo: string,
  root: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const own = path.join(root, "laptop-subagent");
  yield* git(laptopRepo, ["worktree", "add", "--quiet", "-b", "sub/bisect", own]);
  yield* fileSystem.writeFileString(path.join(own, "bisect.md"), "# first bad commit\n");
  yield* git(own, ["add", "bisect.md"]);
  yield* git(own, ["commit", "--quiet", "-m", "subagent: bisect notes"]);
  const child = ThreadId.make("thread:laptop-login:subagent");
  yield* createThread(a, own, child);
  const run = (yield* a.orchestrator.getThreadProjection(threadId)).runs.at(-1)!;
  const now = yield* DateTime.now;
  yield* a.sink.write({
    events: [
      {
        type: "subagent.updated",
        threadId,
        id: EventId.make("event:subagent:bisect"),
        occurredAt: now,
        payload: {
          id: NodeId.make("node:subagent:bisect"),
          threadId,
          runId: run.id,
          parentNodeId: run.rootNodeId!,
          origin: "app_owned",
          createdBy: "agent",
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId: modelSelection.instanceId,
          providerThreadId: null,
          childThreadId: child,
          nativeTaskRef: null,
          prompt: "SUBAGENT_TASK: bisect the flake",
          title: null,
          model: null,
          status: "completed",
          result: "SUBAGENT_RESULT: commit 3 broke it",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      },
    ],
  });
  return own;
});

const switchTools = (
  a: Effect.Success<ReturnType<typeof makeLaptop>>,
  toolOverrides: ThreadToolOverrides,
) =>
  a.orchestrator.dispatch({
    type: "thread.tool-overrides.set",
    commandId: CommandId.make("command:tools:laptop-login"),
    threadId,
    toolOverrides,
  });

// regression: #398 what was switched off for the thread came back on in the other environment.
it.live("a moved thread keeps the MCP servers and skills chosen for it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      const toolOverrides = { mcpServers: { linear: false, notes: true }, skills: { qa: false } };
      yield* switchTools(a, toolOverrides);

      yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      if (moved?.state !== "departed") return yield* Effect.die("the thread did not move");
      const there = yield* idle(b.orchestrator, moved.threadId);
      expect(there.thread.toolOverrides).toEqual(toolOverrides);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

const movesSubagentWorkToOlderBox = (group?: ThreadGroup, toolOverrides?: ThreadToolOverrides) =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { answerBefore: olderBox },
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      if (group !== undefined) {
        yield* a.orchestrator.dispatch({
          type: "thread.group.set",
          commandId: CommandId.make("command:group:laptop-login"),
          threadId,
          group,
          expectedGroup: null,
        });
      }
      if (toolOverrides !== undefined) yield* switchTools(a, toolOverrides);
      yield* a.orchestrator.dispatch({
        type: "thread.pin",
        commandId: CommandId.make("command:pin:laptop-login"),
        threadId,
        orderKey: "gm",
      });
      const own = yield* leaveSubagentWork(a, laptopRepo, root);

      yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      if (moved?.state !== "departed") return yield* Effect.die("the thread did not move");
      const there = yield* idle(b.orchestrator, moved.threadId);
      expect(there.thread.movedSubagentBranches).toBeUndefined();
      expect(there.thread.toolOverrides).toBeUndefined();
      expect(there.thread.pinnedAt).toBeNull();
      expect(there.thread.group ?? undefined).toBeUndefined();
      const reports = there.messages.find((message) =>
        message.text.includes("Task: SUBAGENT_TASK: bisect the flake"),
      );
      expect(reports?.text).toContain("SUBAGENT_RESULT");
      expect(reports?.text).toContain(
        "stayed on that machine. The other machine runs an older version that cannot receive subagent branches.",
      );
      expect(reports?.text).not.toContain("t3code/moved/");
      expect((yield* git(boxRepo, ["branch", "--list", "t3code/moved/*"])).trim()).toBe("");
      // The work is still where the subagent left it.
      expect((yield* git(own, ["log", "-1", "--format=%s"])).trim()).toBe("subagent: bisect notes");
    }),
  ).pipe(Effect.provide(layerTestHost));

it.live("a thread with subagent work moves to an older box, which keeps it as it was", () =>
  movesSubagentWorkToOlderBox(),
);

it.live(
  "an older box that knows no groups, tool switches or subagent branches takes the move",
  () =>
    movesSubagentWorkToOlderBox({ id: "group-login", name: "Login" }, { skills: { qa: false } }),
);

it.live("a branch an earlier move saved twice travels once", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const imports: Array<unknown> = [];
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          answerBefore: (input) => {
            imports.push(input);
            return undefined;
          },
        },
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      const branch = GitRefName.make("t3code/moved/abcd1234/1-sub-bisect");
      yield* git(laptopRepo, ["branch", branch]);
      const { thread } = yield* a.orchestrator.getThreadProjection(threadId);
      const now = yield* DateTime.now;
      yield* a.sink.write({
        events: [
          {
            id: EventId.make("event:laptop:saved-twice"),
            type: "thread.metadata-updated",
            threadId,
            occurredAt: now,
            payload: { ...thread, movedSubagentBranches: [branch, branch] },
          },
        ],
      });

      yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      const commit = (yield* git(laptopRepo, ["rev-parse", branch])).trim();
      expect(imports).toEqual([
        expect.objectContaining({ subagentBranches: [{ branch, commit }] }),
      ]);
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      if (moved?.state !== "departed") return yield* Effect.die("the thread did not move");
      const there = yield* idle(b.orchestrator, moved.threadId);
      expect(there.thread.movedSubagentBranches).toEqual([branch]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  ["", false],
  [" after the box dropped its first upload", true],
] as const)(
  "a move the box never received still arrives whole%s once its checkout is gone",
  ([, retried]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        let reachable = false;
        const a = yield* makeLaptop(
          laptopRepo,
          turns,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          {
            answerBefore: () =>
              reachable
                ? undefined
                : new OrchestratorMcpFailure({ code: "orchestration_error", message: "Lost." }),
          },
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, laptopRepo);
        yield* leaveSubagentWork(a, laptopRepo, root);
        yield* fileSystem.writeFileString(path.join(laptopRepo, "notes.md"), "# findings\n");

        yield* Effect.flip(a.handoff.start({ threadId, environmentId: box.environmentId }));
        expect((yield* b.orchestrator.getShellSnapshot()).threads).toHaveLength(0);
        if (retried) {
          const sentBundle = Effect.gen(function* () {
            const handoff = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
            return handoff?.state === "departing" ? handoff.sentBundle : undefined;
          });
          const first = (yield* sentBundle)!.attachmentId;
          yield* a.handoff.settle(threadId);
          const uploads = (yield* fileSystem.readDirectory(b.attachmentsDir)).filter((file) =>
            file.startsWith(first),
          );
          expect(uploads).not.toHaveLength(0);
          for (const file of uploads) yield* fileSystem.remove(path.join(b.attachmentsDir, file));
          expect((yield* sentBundle)!.attachmentId).not.toBe(first);
          const shell = (yield* a.orchestrator.getShellSnapshot()).threads.find(
            ({ id }) => id === threadId,
          );
          expect(shell?.handoff).toMatchObject({ state: "departing", confirmingImport: true });
          expect(shell?.handoff).not.toHaveProperty("sentBundle");
        }
        yield* fileSystem.remove(laptopRepo, { recursive: true });
        reachable = true;
        yield* a.handoff.settle(threadId);

        const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
        if (moved?.state !== "departed") return yield* Effect.die("the thread did not move");
        const there = yield* idle(b.orchestrator, moved.threadId);
        expect(
          yield* fileSystem.readFileString(path.join(there.thread.worktreePath!, "notes.md")),
        ).toBe("# findings\n");
        expect(there.thread.movedSubagentBranches).toHaveLength(1);
        const [arrived] = there.thread.movedSubagentBranches!;
        expect((yield* git(boxRepo, ["show", `${arrived}:bisect.md`])).trim()).toBe(
          "# first bad commit",
        );
        expect(there.messages.map((message) => message.text).join("\n")).toContain(
          `here as the branch ${arrived}`,
        );
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move with Git LFS files to an older box says to update it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          // An older box refuses a bundle with Git LFS pointers, and keeps no record of it.
          answerBefore: () =>
            new OrchestratorMcpFailure({
              code: "invalid_request",
              message: "Thread moves do not support repositories with Git LFS files.",
            }),
        },
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* fileSystem.writeFileString(
        path.join(laptopRepo, "asset.bin"),
        `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 123\n`,
      );
      yield* git(laptopRepo, ["add", "asset.bin"]);
      yield* git(laptopRepo, ["commit", "--quiet", "-m", "Add LFS asset"]);
      yield* git(laptopRepo, ["push", "--quiet", "--no-verify", "origin", "HEAD"]);

      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused.message).toBe(
        "The other machine runs an older version that cannot receive Git LFS files. Update syy3code there, then move again.",
      );
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
        state: "failed",
        lastError: refused.message,
      });
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** A No project thread on the laptop, in its own folder with files, linked to a box. */
const makeScratchMove = Effect.fnUntraced(function* (options: {
  readonly access?: "auto";
  readonly beforeImportWrite?: Effect.Effect<void, EventSink.EventSinkWriteError>;
  readonly lostImportReplies?: number;
  readonly onImport?: (move: {
    readonly boxAttachments: string;
  }) => NonNullable<Parameters<typeof makeLaptop>[8]>;
}) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-scratch-handoff-" });
  const scratch = path.join(root, "laptop-state", "scratch");
  const folder = path.join(scratch, "login");
  yield* fileSystem.makeDirectory(path.join(folder, "results"), { recursive: true });
  yield* fileSystem.writeFileString(path.join(folder, "results", "notes.md"), "# findings");
  yield* fileSystem.writeFileString(path.join(folder, ".gitignore"), "private.txt");
  yield* fileSystem.writeFileString(path.join(folder, "private.txt"), "private");
  yield* fileSystem.writeFileString(path.join(scratch, "other-thread.txt"), "other");
  const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
  const boxState = path.join(root, "box-state");
  const boxScratch = path.join(boxState, "scratch");
  const b = yield* serveBox(
    root,
    boxState,
    turns,
    [projectAt("project:box-scratch", boxScratch)],
    undefined,
    options.beforeImportWrite,
  );
  const a = yield* makeLaptop(
    scratch,
    turns,
    undefined,
    options.lostImportReplies === undefined
      ? undefined
      : yield* Ref.make(options.lostImportReplies),
    undefined,
    undefined,
    undefined,
    undefined,
    options.onImport?.({ boxAttachments: b.attachmentsDir }),
    undefined,
    true,
  );
  yield* seedThread(a, folder);
  yield* linkTo(a.links, b, options.access ?? "full-access");
  return {
    a,
    b,
    folder,
    boxScratch,
    boxFolders: fileSystem
      .readDirectory(boxScratch)
      .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed([]))),
    pendingUploads: fileSystem
      .readDirectory(b.attachmentsDir)
      .pipe(Effect.map((files) => files.filter((file) => file.startsWith("pending-")))),
    move: a.handoff.start({ threadId, environmentId: box.environmentId }),
    handoffState: a.orchestrator
      .getThreadProjection(threadId)
      .pipe(Effect.map(({ thread }) => thread.handoff)),
    /** The thread takes turns here again and its files are as they were. */
    expectStillHere: Effect.gen(function* () {
      expect(yield* fileSystem.readFileString(path.join(folder, "results", "notes.md"))).toBe(
        "# findings",
      );
      expect(yield* fileSystem.readFileString(path.join(folder, "private.txt"))).toBe("private");
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:still-here"),
        threadId,
        messageId: MessageId.make("message:still-here"),
        text: "Still here?",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      const { messages } = yield* a.orchestrator.getThreadProjection(threadId);
      expect(messages.some(({ text }) => text.includes("LAPTOP_QUESTION"))).toBe(true);
    }),
  };
});

it.live("moves only this No project folder and resumes once after a lost reply", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { a, b, folder, boxScratch, boxFolders, pendingUploads, move, handoffState } =
        yield* makeScratchMove({ lostImportReplies: 2 });
      expect(yield* a.handoff.options(threadId)).toEqual({
        scratch: true,
        options: [
          { environmentId: box.environmentId, label: "Box", projectId: null, reason: null },
        ],
      });
      // Links are refused before anything is sent, and the thread stays usable.
      const link = path.join(folder, "hardlink");
      yield* fileSystem.link(path.join(folder, "results", "notes.md"), link);
      expect((yield* Effect.flip(move)).reason).toBe("refused");
      expect((yield* handoffState)?.state).toBe("failed");
      yield* fileSystem.remove(link);

      yield* Effect.flip(move);
      expect(yield* handoffState).toMatchObject({ state: "departing", confirmingImport: true });
      // The box already has it, so confirming needs neither the folder nor another upload.
      yield* fileSystem.remove(folder, { recursive: true });
      yield* a.handoff.settle(threadId);
      const moved = yield* handoffState;
      if (moved?.state !== "departed") return yield* Effect.die("not departed");
      const there = yield* idle(b.orchestrator, moved.threadId);
      expect((yield* b.orchestrator.getShellSnapshot()).threads).toHaveLength(1);
      expect(there.runs).toHaveLength(1);
      expect(there.thread.projectId).toBe("project:box-scratch");
      expect(there.messages.some(({ text }) => text.includes("LAPTOP_QUESTION"))).toBe(true);
      const cwd = there.thread.worktreePath!;
      expect(path.dirname(cwd)).toBe(boxScratch);
      expect(yield* boxFolders).toEqual([path.basename(cwd)]);
      expect(yield* fileSystem.readFileString(path.join(cwd, "results", "notes.md"))).toBe(
        "# findings",
      );
      expect((yield* fileSystem.readDirectory(cwd)).toSorted()).toEqual([".gitignore", "results"]);
      expect(yield* pendingUploads).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a No project move sends its folder again when the box lost the upload", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { b, boxFolders, pendingUploads, move } = yield* makeScratchMove({
        onImport: ({ boxAttachments }) => ({
          beforeSend: (call) =>
            call > 0
              ? Effect.void
              : fileSystem
                  .readDirectory(boxAttachments)
                  .pipe(
                    Effect.flatMap(
                      Effect.forEach((file) => fileSystem.remove(path.join(boxAttachments, file))),
                    ),
                    Effect.asVoid,
                    Effect.orDie,
                  ),
        }),
      });
      const moved = yield* move;
      if (moved.state !== "departed") return yield* Effect.die("not departed");
      const { worktreePath } = (yield* idle(b.orchestrator, moved.threadId)).thread;
      expect(yield* boxFolders).toEqual([path.basename(worktreePath!)]);
      expect(yield* fileSystem.exists(path.join(worktreePath!, "results", "notes.md"))).toBe(true);
      expect(yield* pendingUploads).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a box that keeps losing the folder is not sent it without end", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const sent = yield* Ref.make(0);
      const { a, b, move, handoffState, expectStillHere } = yield* makeScratchMove({
        onImport: ({ boxAttachments }) => ({
          beforeSend: () =>
            fileSystem
              .readDirectory(boxAttachments)
              .pipe(
                Effect.flatMap(
                  Effect.forEach((file) =>
                    fileSystem
                      .remove(path.join(boxAttachments, file))
                      .pipe(Effect.andThen(Ref.update(sent, (count) => count + 1))),
                  ),
                ),
                Effect.asVoid,
                Effect.orDie,
              ),
        }),
      });
      yield* Effect.flip(move);
      for (let retry = 0; retry < 5; retry++) yield* a.handoff.settle(threadId);
      expect(yield* Ref.get(sent)).toBe(4);
      // With `confirmingImport` the banner says so and offers "Keep it here".
      expect(yield* handoffState).toMatchObject({ state: "departing", confirmingImport: true });
      expect((yield* b.orchestrator.getShellSnapshot()).threads).toEqual([]);
      yield* a.handoff.cancel({ threadId });
      yield* expectStillHere;
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a No project move leaves one folder when the box could not write the thread at first",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const failures = yield* Ref.make(2);
        const { a, b, boxFolders, move, handoffState } = yield* makeScratchMove({
          beforeImportWrite: Ref.getAndUpdate(failures, (count) => Math.max(0, count - 1)).pipe(
            Effect.flatMap((count) =>
              count > 0
                ? Effect.fail(
                    new EventSink.EventSinkWriteError({ eventCount: 1, cause: "disk full" }),
                  )
                : Effect.void,
            ),
          ),
        });
        yield* Effect.flip(move);
        expect(yield* boxFolders).toEqual([]);
        yield* a.handoff.settle(threadId);
        const moved = yield* handoffState;
        if (moved?.state !== "departed") return yield* Effect.die("not departed");
        const { worktreePath } = (yield* idle(b.orchestrator, moved.threadId)).thread;
        expect(yield* boxFolders).toEqual([path.basename(worktreePath!)]);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a No project move the box cannot store or unpack keeps the thread here", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const junk = yield* Ref.make(true);
      const { b, boxFolders, move, handoffState, expectStillHere } = yield* makeScratchMove({
        onImport: ({ boxAttachments }) => ({
          beforeSend: () =>
            Ref.get(junk).pipe(
              Effect.flatMap((damaged) =>
                damaged
                  ? fileSystem
                      .readDirectory(boxAttachments)
                      .pipe(
                        Effect.flatMap(
                          Effect.forEach((file) =>
                            fileSystem.writeFileString(path.join(boxAttachments, file), "junk"),
                          ),
                        ),
                      )
                  : Effect.void,
              ),
              Effect.asVoid,
              Effect.orDie,
            ),
        }),
      });
      expect((yield* Effect.flip(move)).message).toBe(
        "The No project folder could not be unpacked safely.",
      );
      expect((yield* handoffState)?.state).toBe("failed");
      expect(yield* boxFolders).toEqual([]);

      // The upload itself fails.
      yield* fileSystem.remove(b.attachmentsDir, { recursive: true });
      yield* fileSystem.writeFileString(b.attachmentsDir, "not a folder");
      expect((yield* Effect.flip(move)).message).toContain("refused the upload");
      expect((yield* handoffState)?.state).toBe("failed");
      expect((yield* b.orchestrator.getShellSnapshot()).threads).toEqual([]);
      yield* expectStillHere;
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("only an empty No project folder moves over a link below full access", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { a, b, folder, move, handoffState, pendingUploads, expectStillHere } =
        yield* makeScratchMove({ access: "auto" });
      const reason = a.handoff
        .options(threadId)
        .pipe(Effect.map(({ options }) => options[0]?.reason));
      expect(yield* reason).toBe(HandoffScratch.FILES_NEED_FULL_ACCESS);
      expect((yield* Effect.flip(move)).message).toBe(HandoffScratch.FILES_NEED_FULL_ACCESS);
      expect((yield* handoffState)?.state).toBe("failed");
      expect(yield* pendingUploads).toEqual([]);
      expect((yield* b.orchestrator.getShellSnapshot()).threads).toEqual([]);
      yield* expectStillHere;

      for (const name of [".gitignore", "private.txt", path.join("results", "notes.md")])
        yield* fileSystem.remove(path.join(folder, name));
      expect(yield* reason).toBeNull();
      yield* idle(a.orchestrator, threadId);
      yield* move;
      const moved = yield* handoffState;
      if (moved?.state !== "departed") return yield* Effect.die("not departed");
      const there = yield* idle(b.orchestrator, moved.threadId);
      expect(there.messages.some(({ text }) => text.includes("LAPTOP_QUESTION"))).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a No project move to an older box says to update it and keeps the thread here", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { b, move, handoffState, expectStillHere } = yield* makeScratchMove({
        onImport: () => ({
          answerBefore: (input) =>
            typeof input === "object" && input !== null && "scratch" in input
              ? new OrchestratorMcpFailure({
                  code: "invalid_request",
                  message:
                    "Invalid parameters for tool 't3_thread_import': Unknown argument \"scratch\". Accepted arguments: source, projectId, bundle, messages.",
                })
              : undefined,
        }),
      });
      expect((yield* Effect.flip(move)).message).toBe(
        "The other machine runs an older version that cannot receive No project threads. Update syy3code there, then move again.",
      );
      expect((yield* handoffState)?.state).toBe("failed");
      expect((yield* b.orchestrator.getShellSnapshot()).threads).toEqual([]);
      yield* expectStillHere;
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread outside git does not arrive without its files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
      const laptopFolder = path.join(root, "laptop-scratch");
      const boxFolder = path.join(root, "box-scratch");
      yield* fileSystem.makeDirectory(laptopFolder);
      yield* fileSystem.makeDirectory(boxFolder);
      yield* fileSystem.writeFileString(path.join(laptopFolder, "notes.md"), "# findings\n");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxFolder, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopFolder, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopFolder);

      // The picker offers no destination it would refuse once accepted.
      expect((yield* a.handoff.options(threadId)).options).toEqual([
        {
          environmentId: box.environmentId,
          label: "Box",
          projectId: null,
          reason: "This thread's folder is not a Git repository with a commit, so it cannot move.",
        },
      ]);
      const started = yield* Effect.result(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        }),
      );
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      // Either the move is refused, or the thread arrives with the folder's files.
      if (moved?.state !== "departed") {
        expect(started._tag).toBe("Failure");
        return;
      }
      const there = yield* idle(b.orchestrator, moved.threadId);
      const cwd = there.thread.worktreePath ?? boxFolder;
      expect(yield* fileSystem.exists(path.join(cwd, "notes.md"))).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move whose import reply never arrives can be cancelled to keep the thread here", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), boxTurns);
      // Every reply is lost, though the box imports the thread the first time.
      const dropped = yield* Ref.make(1_000);
      const a = yield* makeLaptop(laptopRepo, laptopTurns, undefined, dropped);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);

      yield* Effect.flip(a.handoff.start({ threadId, environmentId: box.environmentId }));
      yield* a.handoff.settle(threadId);
      const stuck = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(stuck).toMatchObject({ state: "departing", confirmingImport: true });
      const boxThreads = () =>
        b.orchestrator
          .getShellSnapshot()
          .pipe(
            Effect.map((snapshot) =>
              snapshot.threads.filter((shell) => shell.title.includes("Flaky")),
            ),
          );
      expect(yield* boxThreads()).toHaveLength(1);

      // The user's way out: the thread comes back here, and the copy there is theirs to remove.
      yield* a.handoff.cancel({ threadId });
      const here = yield* a.orchestrator.getThreadProjection(threadId);
      expect(here.thread.handoff).toBeUndefined();
      yield* a.handoff.settle(threadId);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:after-cancel"),
        threadId,
        messageId: MessageId.make("message:after-cancel"),
        text: "Keep going here then.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      expect(yield* boxThreads()).toHaveLength(1);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a cancelled move's late import reply leaves the next move alone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), boxTurns);
      // Each import's reply is held after the box answered it, until the test lets it through.
      const reached = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      const released = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      const a = yield* makeLaptop(
        laptopRepo,
        laptopTurns,
        undefined,
        undefined,
        undefined,
        (call) =>
          reached[call] === undefined || released[call] === undefined
            ? Effect.void
            : Deferred.succeed(reached[call], undefined).pipe(
                Effect.andThen(Deferred.await(released[call])),
              ),
      );
      // A failed assertion must not leave a held reply waiting for the scope to close.
      yield* Effect.addFinalizer(() =>
        Effect.forEach(released, (gate) => Deferred.succeed(gate, undefined), { discard: true }),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      const handoffOf = () =>
        a.orchestrator
          .getThreadProjection(threadId)
          .pipe(Effect.map((here) => here.thread.handoff));

      const first = yield* Effect.forkChild(
        a.handoff.start({ threadId, environmentId: box.environmentId }),
      );
      yield* Deferred.await(reached[0]!);
      const firstMove = yield* handoffOf();
      expect(firstMove).toMatchObject({ state: "departing", confirmingImport: true });

      // The user keeps the thread here and moves it again while the first reply is on its way.
      yield* a.handoff.cancel({ threadId });
      const second = yield* Effect.forkChild(
        a.handoff.start({ threadId, environmentId: box.environmentId }),
      );
      yield* Deferred.await(reached[1]!);
      const secondMove = yield* handoffOf();
      expect(secondMove).toMatchObject({ state: "departing", confirmingImport: true });
      expect(secondMove?.handoffId).not.toBe(firstMove?.handoffId);

      // The first move's reply arrives late: it is not the move the thread is in.
      yield* Deferred.succeed(released[0]!, undefined);
      yield* Fiber.await(first);
      expect(yield* handoffOf()).toEqual(secondMove);

      yield* Deferred.succeed(released[1]!, undefined);
      yield* Fiber.await(second);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread on a branch ending in a nonbreaking space lands on that branch", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      const branch = "topic\u00a0";
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", branch]);

      yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      if (moved?.state !== "departed") return expect.fail(`not departed: ${moved?.state}`);

      const there = yield* idle(b.orchestrator, moved.threadId);
      expect(there.thread.branch).toBe(branch);
      expect(yield* git(there.thread.worktreePath!, ["symbolic-ref", "--short", "HEAD"])).toBe(
        `${branch}\n`,
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move offers every checkout there that has the thread's repository", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const secondRepo = path.join(root, "box-second");
      yield* git(root, ["clone", "--quiet", boxRepo, secondRepo]);
      yield* git(secondRepo, [
        "remote",
        "set-url",
        "origin",
        "https://github.com/acme/handoff-app.git",
      ]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        projectAt("project:box", boxRepo),
        projectAt("project:box-second", secondRepo),
      ]);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);

      expect((yield* a.handoff.options(threadId)).options).toMatchObject([
        {
          environmentId: box.environmentId,
          projectId: null,
          projectSelectionRequired: true,
          projectChoices: [
            { id: "project:box", workspaceRoot: boxRepo },
            { id: "project:box-second", workspaceRoot: secondRepo },
          ],
        },
      ]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move of a repository without a shared remote offers every project there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      yield* git(laptopRepo, ["remote", "remove", "origin"]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        projectAt("project:box", boxRepo),
        projectAt("project:notes", root),
      ]);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);

      expect((yield* a.handoff.options(threadId)).options).toMatchObject([
        {
          environmentId: box.environmentId,
          projectId: null,
          projectSelectionRequired: true,
          projectChoices: [
            { id: "project:box", workspaceRoot: boxRepo },
            { id: "project:notes", workspaceRoot: root },
          ],
        },
      ]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread that moves back takes the pin from the copy it left there", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);

      // Two threads the box moved to the laptop earlier. One of them is the thread moving back.
      const left = (name: string, continuesAs: ThreadId) =>
        Effect.gen(function* () {
          const id = ThreadId.make(`thread:box-${name}`);
          yield* createThread(b, boxRepo, id);
          yield* b.orchestrator.dispatch({
            type: "thread.pin",
            commandId: CommandId.make(`command:pin:${name}`),
            threadId: id,
            orderKey: "gm",
          });
          yield* b.orchestrator.dispatch({
            type: "thread.handoff.update",
            commandId: CommandId.make(`command:departed:${name}`),
            threadId: id,
            expected: null,
            handoff: {
              state: "departed",
              handoffId: `earlier-${name}`,
              environmentId: laptop.environmentId,
              label: "Laptop",
              threadId: continuesAs,
            },
          });
          return id;
        });
      const copy = yield* left("login", threadId);
      const other = yield* left("other", ThreadId.make("thread:laptop-other"));
      yield* a.orchestrator.dispatch({
        type: "thread.pin",
        commandId: CommandId.make("command:pin:laptop-login"),
        threadId,
        orderKey: "gm",
      });

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      expect(moved.state).toBe("departed");
      if (moved.state !== "departed") return;

      const pinned = (yield* b.orchestrator.getShellSnapshot()).threads
        .filter((thread) => thread.pinnedAt != null)
        .map((thread) => thread.id);
      expect(pinned.toSorted()).toEqual([other, moved.threadId].toSorted());
      const { thread } = yield* b.orchestrator.getThreadProjection(copy);
      expect(thread.handoff?.state).toBe("departed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move into another repository's project leaves both sides as they were", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo } = yield* makeRepos;
      // With no origin the bundle carries the whole history, so any repository could unpack it.
      yield* git(laptopRepo, ["remote", "remove", "origin"]);
      const otherRepo = path.join(root, "other");
      yield* fileSystem.makeDirectory(otherRepo);
      yield* git(otherRepo, ["init", "--quiet", "--initial-branch=main"]);
      yield* fileSystem.writeFileString(path.join(otherRepo, "other.ts"), "export {};\n");
      yield* git(otherRepo, ["add", "."]);
      yield* git(otherRepo, ["commit", "--quiet", "-m", "unrelated"]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(otherRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
      const refs = yield* git(otherRepo, ["for-each-ref"]);
      const objects = yield* git(otherRepo, ["count-objects", "-v"]);
      const worktrees = yield* git(otherRepo, ["worktree", "list", "--porcelain"]);

      const failed = yield* a.handoff
        .start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        })
        .pipe(Effect.flip);

      expect(failed.message).toContain("different repository");
      const here = yield* a.orchestrator.getThreadProjection(threadId);
      expect(here.thread.handoff?.state).toBe("failed");
      expect(yield* git(otherRepo, ["for-each-ref"])).toBe(refs);
      expect(yield* git(otherRepo, ["count-objects", "-v"])).toBe(objects);
      expect(yield* git(otherRepo, ["worktree", "list", "--porcelain"])).toBe(worktrees);
      expect((yield* b.orchestrator.getShellSnapshot()).threads).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a repository with no shared remote moves to a clone of its history", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo } = yield* makeRepos;
      yield* git(laptopRepo, ["remote", "remove", "origin"]);
      // A local clone's origin names no repository, so only the shared history matches.
      const cloned = path.join(root, "cloned");
      yield* git(root, ["clone", "--quiet", laptopRepo, cloned]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(cloned, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
      yield* fileSystem.writeFileString(path.join(laptopRepo, "notes.md"), "# findings\n");

      const moved = yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
      });

      expect(moved.state).toBe("departed");
      if (moved.state !== "departed") return;
      const there = yield* idle(b.orchestrator, moved.threadId);
      expect(
        yield* fileSystem.readFileString(path.join(there.thread.worktreePath!, "notes.md")),
      ).toBe("# findings\n");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move to a machine without the thread's provider keeps the thread here", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, undefined, {
        ...modelSelection,
        instanceId: ProviderInstanceId.make("codex-on-the-box"),
      });
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);

      const failed = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);

      expect(failed.message).toContain('no provider "codex"');
      const here = yield* a.orchestrator.getThreadProjection(threadId);
      expect(here.thread.handoff?.state).toBe("failed");
      expect((yield* b.orchestrator.getShellSnapshot()).threads).toEqual([]);
      expect(yield* git(boxRepo, ["for-each-ref", "refs/heads/fix/login"])).toBe("");

      // A stale dismiss of another move changes nothing.
      yield* a.handoff.cancel({ threadId, handoffId: "another-move" }).pipe(Effect.flip);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "failed",
      );
      // Dismissing the failure clears it on the thread, so it closes on every client.
      yield* a.handoff.cancel({ threadId, handoffId: here.thread.handoff!.handoffId });
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** A second repository each side's project tracks beside its root, cloned from one origin. */
const makeLib = (root: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const libOrigin = path.join(root, "lib-origin.git");
    const libSeed = path.join(root, "lib-seed");
    const laptopLib = path.join(root, "laptop-lib");
    const boxLib = path.join(root, "box-lib");
    yield* fileSystem.makeDirectory(libSeed);
    yield* git(root, ["init", "--quiet", "--bare", "--initial-branch=main", libOrigin]);
    yield* git(libSeed, ["init", "--quiet", "--initial-branch=main"]);
    yield* fileSystem.writeFileString(path.join(libSeed, "lib.ts"), "export const lib = 1;\n");
    yield* git(libSeed, ["add", "."]);
    yield* git(libSeed, ["commit", "--quiet", "-m", "start"]);
    yield* git(libSeed, ["push", "--quiet", libOrigin, "main"]);
    yield* git(root, ["clone", "--quiet", libOrigin, laptopLib]);
    yield* git(root, ["clone", "--quiet", libOrigin, boxLib]);
    return { laptopLib, boxLib };
  });

const trackLib = (project: Project, lib: string): Project => ({
  ...project,
  trackedFolders: [{ path: lib, name: "lib" }],
});

it.live("a thread does not arrive without the edits in its project's tracked repositories", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const { laptopLib, boxLib } = yield* makeLib(root);

      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        trackLib(projectAt("project:box", boxRepo), boxLib),
      ]);
      const a = yield* makeLaptop(laptopRepo, turns, undefined, undefined, undefined, undefined, [
        trackLib(projectAt("project:laptop", laptopRepo), laptopLib),
      ]);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* fileSystem.writeFileString(
        path.join(laptopLib, "lib.ts"),
        "export const lib = 'SIBLING_EDIT';\n",
      );

      const started = yield* Effect.result(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        }),
      );
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      // Either the move is refused, or the sibling's edit reaches a checkout on the box.
      if (moved?.state !== "departed") {
        expect(started._tag).toBe("Failure");
        return;
      }
      const boxFiles = yield* fileSystem.readDirectory(root, { recursive: true });
      const carried = yield* Effect.forEach(
        boxFiles.filter(
          (file) => file.endsWith("lib.ts") && !file.startsWith("laptop") && !file.includes(".git"),
        ),
        (file) => fileSystem.readFileString(path.join(root, file)),
      );
      expect(carried.some((text) => text.includes("SIBLING_EDIT"))).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a worktree thread is held to its own task folder's repositories", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const { laptopLib, boxLib } = yield* makeLib(root);
      // The thread's task folder: a worktree of the project folder and one of the tracked lib.
      const taskRoot = path.join(root, "task");
      const taskApp = path.join(taskRoot, "app");
      const taskLib = path.join(taskRoot, "lib");
      yield* git(laptopRepo, ["worktree", "add", "--quiet", "-b", "t3/task", taskApp]);
      yield* git(laptopLib, ["worktree", "add", "--quiet", "-b", "t3/task", taskLib]);
      const taskFolder: TaskFolder = {
        root: taskRoot,
        projectId: ProjectId.make("project:laptop"),
        projectRoot: laptopRepo,
        anchor: root,
        projectPath: taskApp,
        projectIsWorktree: true,
        repositories: [{ repositoryPath: laptopLib, worktreePath: taskLib, name: "lib" }],
      };

      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        trackLib(projectAt("project:box", boxRepo), boxLib),
      ]);
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        undefined,
        [trackLib(projectAt("project:laptop", laptopRepo), laptopLib)],
        taskFolder,
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, taskApp);
      // Someone else's work in the lib's own checkout is not this thread's to carry.
      yield* fileSystem.writeFileString(path.join(laptopLib, "notes.md"), "unrelated\n");
      yield* fileSystem.writeFileString(
        path.join(taskLib, "lib.ts"),
        "export const lib = 'SIBLING_EDIT';\n",
      );
      const move = a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
      });

      const refused = yield* Effect.flip(move);
      expect(refused.message).toContain("Tracked repository lib has uncommitted changes");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).not.toBe(
        "departed",
      );

      // A stash is saved work, not a change left in the working tree.
      yield* git(taskLib, ["config", "status.showStash", "true"]);
      yield* git(taskLib, ["stash", "push", "--quiet"]);
      yield* move;
      const departed = yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
      expect(departed.thread.handoff?.state).toBe("departed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moved over a limited link stays fenced until its user there adopts it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "auto");
      yield* seedThread(a, laptopRepo);
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("not departed");
      const origin = b.orchestrator
        .getThreadProjection(moved.threadId)
        .pipe(Effect.map((projection) => projection.thread.linkOrigin));
      // The box cannot tell that a person accepted the move, so the link's fence holds.
      const arrived = yield* origin;
      // The thread ran in full access on the laptop; here it gets the most its link allows.
      expect((yield* b.orchestrator.getThreadProjection(moved.threadId)).thread.runtimeMode).toBe(
        "auto",
      );
      expect(arrived?.access).toBe("auto");
      expect(arrived !== undefined && linkOriginIsFenced(arrived)).toBe(true);
      expect(gatewayServesThread({ linkOrigin: arrived })).toBe(false);

      const adopt = b.orchestrator.dispatch({
        type: "thread.link-origin.adopt",
        commandId: CommandId.make("command:adopt"),
        threadId: moved.threadId,
      });
      yield* adopt;
      const adopted = yield* origin;
      expect(adopted).toMatchObject({ access: "auto", adopted: true });
      expect(adopted !== undefined && linkOriginIsFenced(adopted)).toBe(false);
      expect(gatewayServesThread({ linkOrigin: adopted })).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread still held to a limited link cannot be moved on until it is adopted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      // The link onward is broader than the one this thread came in over.
      yield* linkTo(a.links, b, "full-access");
      yield* a.orchestrator.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:create:fenced"),
        threadId,
        projectId: ProjectId.make("project:laptop"),
        title: "Came over a limited link",
        modelSelection,
        runtimeMode: "auto",
        interactionMode: "default",
        branch: null,
        worktreePath: laptopRepo,
        linkOrigin: { sessionId: "session-elsewhere", label: "Elsewhere", access: "auto" },
      });

      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused.message).toContain("limited link");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();

      yield* a.orchestrator.dispatch({
        type: "thread.link-origin.adopt",
        commandId: CommandId.make("command:adopt:fenced"),
        threadId,
      });
      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      expect(moved.state).toBe("departed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each(["branch diverged", "worktree unavailable"] as const)(
  "a move refused because the %s releases the source thread",
  (reason) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const a = yield* makeLaptop(laptopRepo, turns);
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, laptopRepo);
        if (reason === "branch diverged") {
          // The box has its own commit on the branch the laptop's thread is on.
          yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
          yield* fileSystem.writeFileString(
            path.join(laptopRepo, "app.ts"),
            "export const version = 2;\n",
          );
          yield* git(laptopRepo, ["commit", "--quiet", "-am", "laptop fix"]);
          yield* git(boxRepo, ["checkout", "--quiet", "-b", "fix/login"]);
          yield* fileSystem.writeFileString(path.join(boxRepo, "box.ts"), "export const b = 1;\n");
          yield* git(boxRepo, ["add", "."]);
          yield* git(boxRepo, ["commit", "--quiet", "-m", "box fix"]);
          yield* git(boxRepo, ["checkout", "--quiet", "main"]);
        } else {
          const checkoutParent = path.join(root, "blocked-checkout");
          yield* fileSystem.writeFileString(checkoutParent, "not a directory");
          yield* b.settings.updateSettings({ worktreesDirectory: checkoutParent });
        }

        const failed = yield* a.handoff
          .start({ threadId, environmentId: box.environmentId })
          .pipe(Effect.flip);
        expect(failed.message).toContain(
          reason === "branch diverged"
            ? "commits the handed-off work lacks"
            : // Windows reports a path under a file as missing, so git itself refuses it there.
              HostProcess.Platform.defaultValue() === "win32"
              ? "git worktree failed."
              : "A checkout already sits where this one would go.",
        );
        const here = yield* a.orchestrator.getThreadProjection(threadId);
        expect(here.thread.handoff).toMatchObject({ state: "failed" });
        // Released: the thread takes turns here again.
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:send:after-failure"),
          threadId,
          messageId: MessageId.make("message:after-failure"),
          text: "Keep going here then.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        // Nothing was created on the box.
        expect(
          (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
            shell.title.includes("Flaky"),
          ),
        ).toEqual([]);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

const flakyThreads = (box: Effect.Success<ReturnType<typeof serveBox>>) =>
  box.orchestrator
    .getShellSnapshot()
    .pipe(
      Effect.map((snapshot) => snapshot.threads.filter((shell) => shell.title.includes("Flaky"))),
    );

it.live.each([
  ["this box", undefined],
  // Older boxes keep no record of a refusal, so it holds only for that moment.
  [
    "an older box",
    ({ message }: OrchestratorMcpFailure) =>
      new OrchestratorMcpFailure({ code: "thread_not_found", message }),
  ],
] as const)("an import that reaches %s after a later one was refused", ([, answerRefusal]) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const boxProject = projectAt("project:box", boxRepo);
      const boxProjects = [boxProject];
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, boxProjects);
      const delayed: Array<Effect.Effect<unknown, OrchestratorMcpFailure>> = [];
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { delayed, ...(answerRefusal === undefined ? {} : { answerRefusal }) },
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
      yield* fileSystem.writeFileString(path.join(laptopRepo, "app.ts"), "export const v = 2;\n");
      yield* git(laptopRepo, ["commit", "--quiet", "-am", "laptop fix"]);
      // The first imports look lost here but are still on their way.
      yield* Effect.flip(
        a.handoff.start({ threadId, environmentId: box.environmentId, projectId: boxProject.id }),
      );
      expect(delayed).toHaveLength(2);
      // The box refuses the move for now.
      if (answerRefusal === undefined) {
        yield* git(boxRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(path.join(boxRepo, "box.ts"), "export const b = 1;\n");
        yield* git(boxRepo, ["add", "."]);
        yield* git(boxRepo, ["commit", "--quiet", "-m", "box fix"]);
        yield* git(boxRepo, ["checkout", "--quiet", "main"]);
      } else {
        boxProjects.length = 0;
      }
      yield* a.handoff.settle(threadId);
      const settled = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;

      // The box could take them by the time they arrive.
      if (answerRefusal === undefined) yield* git(boxRepo, ["branch", "-D", "fix/login"]);
      else boxProjects.push(boxProject);
      const late = yield* Effect.result(delayed[0]!);
      if (answerRefusal === undefined) {
        // Released here, so refused there.
        expect(settled).toMatchObject({
          state: "failed",
          lastError: expect.stringMatching(
            /lacks\. Reconcile the branches, then hand off again\.$/,
          ),
        });
        expect(late._tag).toBe("Failure");
        expect(yield* flakyThreads(b)).toEqual([]);
      } else {
        expect(settled).toMatchObject({ state: "departing", confirmingImport: true });
        expect(late._tag).toBe("Success");
        expect(yield* flakyThreads(b)).toHaveLength(1);
        yield* a.handoff.settle(threadId);
        expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
          "departed",
        );
      }
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("the user can take back a thread an older box will not say it refused for good", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const boxProjects = [projectAt("project:box", boxRepo)];
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, boxProjects);
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        { delayed: [] },
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* Effect.flip(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        }),
      );
      boxProjects.length = 0;
      yield* a.handoff.settle(threadId);
      const handoff = a.orchestrator
        .getThreadProjection(threadId)
        .pipe(Effect.map(({ thread }) => thread.handoff));
      expect(yield* handoff).toMatchObject({ state: "departing", confirmingImport: true });
      yield* a.handoff.cancel({ threadId });
      expect(yield* handoff).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

// Before this fork kept refusals, a laptop let go of the thread on any answer but this one.
const anOlderLaptopLetsGo = (failure: OrchestratorMcpFailure) =>
  failure.code !== "orchestration_error";

it.live("an older laptop keeps a thread whose retried upload the box could not use", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const delayed: Array<Effect.Effect<unknown, OrchestratorMcpFailure>> = [];
      const answers: Array<OrchestratorMcpFailure> = [];
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          delayed,
          unusableUpload: true,
          answerRefusal: (failure) => {
            answers.push(failure);
            return failure;
          },
        },
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* Effect.flip(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        }),
      );
      expect(delayed).toHaveLength(2);
      yield* a.handoff.settle(threadId);
      expect(answers.length).toBeGreaterThan(0);
      expect(answers.filter(anOlderLaptopLetsGo)).toEqual([]);

      // The import it still holds to arrives after all.
      expect((yield* Effect.result(delayed[0]!))._tag).toBe("Success");
      expect(yield* flakyThreads(b)).toHaveLength(1);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("an older laptop keeps a thread while the project there is missing", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const boxProject = projectAt("project:box", boxRepo);
      const boxProjects = [boxProject];
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, boxProjects);
      const delayed: Array<Effect.Effect<unknown, OrchestratorMcpFailure>> = [];
      const answers: Array<OrchestratorMcpFailure> = [];
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        {
          delayed,
          answerRefusal: (failure) => {
            answers.push(failure);
            return failure;
          },
        },
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* Effect.flip(
        a.handoff.start({ threadId, environmentId: box.environmentId, projectId: boxProject.id }),
      );
      expect(delayed).toHaveLength(2);
      boxProjects.length = 0;
      yield* a.handoff.settle(threadId);
      expect(answers.length).toBeGreaterThan(0);
      expect(answers.filter(anOlderLaptopLetsGo)).toEqual([]);

      // The project is back when the import it still holds to arrives.
      boxProjects.push(boxProject);
      expect((yield* Effect.result(delayed[0]!))._tag).toBe("Success");
      expect(yield* flakyThreads(b)).toHaveLength(1);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each(["junk", "cut off", "with another base"] as const)(
  "a move whose bundle arrived %s is sent again, not refused",
  (damage) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const a = yield* makeLaptop(
          laptopRepo,
          turns,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          { damageFirstBundle: damage },
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, laptopRepo);
        // Enough work that half the bundle cuts its pack short.
        yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          `export const v = "${Array.from({ length: 4096 }, (_, i) => ((i * 2654435761) % 4294967296).toString(36)).join(" ")}";\n`,
        );
        yield* git(laptopRepo, ["commit", "--quiet", "-am", "laptop fix"]);
        yield* Effect.flip(
          a.handoff.start({
            threadId,
            environmentId: box.environmentId,
            projectId: ProjectId.make("project:box"),
          }),
        );
        const handoff = a.orchestrator
          .getThreadProjection(threadId)
          .pipe(Effect.map(({ thread }) => thread.handoff));
        expect(yield* handoff).toMatchObject({ state: "departing", confirmingImport: true });

        yield* a.handoff.settle(threadId);
        expect((yield* handoff)?.state).toBe("departed");
        expect(yield* flakyThreads(b)).toHaveLength(1);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move lands on its second try when the box could not write the thread at first", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const failures = yield* Ref.make(1);
      const b = yield* serveBox(
        boxRepo,
        path.join(root, "box-state"),
        turns,
        undefined,
        undefined,
        Ref.getAndUpdate(failures, (count) => Math.max(0, count - 1)).pipe(
          Effect.flatMap((count) =>
            count > 0
              ? Effect.fail(
                  new EventSink.EventSinkWriteError({ eventCount: 1, cause: "disk full" }),
                )
              : Effect.void,
          ),
        ),
      );
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
      yield* fileSystem.writeFileString(path.join(laptopRepo, "app.ts"), "export const v = 2;\n");

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("not departed");
      const there = yield* idle(b.orchestrator, moved.threadId);
      expect(
        yield* fileSystem.readFileString(path.join(there.thread.worktreePath!, "app.ts")),
      ).toBe("export const v = 2;\n");
      // Once the thread is written, the upload is spent.
      expect(
        (yield* fileSystem.readDirectory(b.attachmentsDir)).filter((file) =>
          file.startsWith("pending-"),
        ),
      ).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each(["the link was paired again", "the project there was removed"] as const)(
  "a thread that landed keeps its source fenced when %s before the move is confirmed",
  (change) =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const boxProjects = [projectAt("project:box", boxRepo)];
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, boxProjects);
        // The box imports the thread, but both replies to the first attempt are lost.
        const a = yield* makeLaptop(laptopRepo, turns, undefined, yield* Ref.make(2));
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, laptopRepo);
        yield* Effect.flip(
          a.handoff.start({
            threadId,
            environmentId: box.environmentId,
            projectId: ProjectId.make("project:box"),
          }),
        );
        expect(
          (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
            shell.title.includes("Flaky"),
          ),
        ).toHaveLength(1);

        if (change === "the link was paired again") yield* linkTo(a.links, b, "full-access");
        else boxProjects.length = 0;
        yield* a.handoff.settle(threadId);

        // Released, both copies would take turns.
        expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toMatchObject({
          state: "departing",
          confirmingImport: true,
        });
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move a restart left on an archived thread settles once it is unarchived", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:handoff:archived"),
        threadId,
        expected: null,
        handoff: {
          state: "departing",
          handoffId: "archived-move",
          environmentId: box.environmentId,
          label: "Box",
          projectId: ProjectId.make("project:box"),
          confirmingImport: true,
        },
      });
      // A move to an environment that is gone fails at once, which marks the sweep's pass.
      const active = ThreadId.make("thread:laptop-active");
      yield* createThread(a, laptopRepo, active);
      yield* a.orchestrator.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:handoff:active"),
        threadId: active,
        expected: null,
        handoff: {
          state: "departing",
          handoffId: "active-move",
          environmentId: EnvironmentId.make("environment-gone"),
          label: "Gone",
        },
      });
      yield* a.orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("command:archive"),
        threadId,
      });

      yield* a.handoff.start_();
      yield* until(a.orchestrator, active, ({ thread }) => thread.handoff?.state !== "departing");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "departing",
      );
      // The sweep then subscribes at the latest sequence, so an earlier unarchive would be missed.
      // oxlint-disable-next-line t3code/no-real-time-wait-in-tests -- no event marks the subscription
      yield* Effect.sleep("1 second");
      yield* a.orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("command:unarchive"),
        threadId,
      });
      yield* until(a.orchestrator, threadId, ({ thread }) => thread.handoff?.state !== "departing");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a stalled upload does not block another thread's accepted move", () =>
  Effect.gen(function* () {
    const nativeFetch = yield* FetchHttpClient.Fetch;
    const uploadStarted = Promise.withResolvers<void>();
    let stalled = false;
    const fetch: typeof nativeFetch = (input, init) => {
      if (
        !stalled &&
        new URL(String(input)).pathname.startsWith(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`)
      ) {
        stalled = true;
        uploadStarted.resolve();
        return new Promise((_, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return nativeFetch(input, init);
    };
    yield* Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo, origin, forgeUrl } = yield* makeRepos;
        yield* git(laptopRepo, ["checkout", "-qb", "move-branch"]);
        const healthyRepo = path.join(root, "healthy");
        yield* git(root, ["clone", "--quiet", origin, healthyRepo]);
        yield* git(healthyRepo, ["remote", "set-url", "origin", forgeUrl]);
        yield* git(healthyRepo, ["config", `url.${origin}.insteadOf`, forgeUrl]);
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const healthy = descriptorOf("environment-healthy", "Healthy box");
        const secondServer = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
        const c = yield* serveBox(
          healthyRepo,
          path.join(root, "healthy-state"),
          turns,
          undefined,
          undefined,
          undefined,
          healthy,
        ).pipe(Effect.provideContext(secondServer));
        const releases = yield* Queue.unbounded<void>();
        const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
        yield* linkTo(a.links, b, "full-access");
        yield* linkTo(a.links, c, "full-access");
        yield* a.handoff.start_();

        const acceptDuringTurn = Effect.fnUntraced(function* (
          id: ThreadId,
          environmentId: EnvironmentId,
        ) {
          yield* createThread(a, laptopRepo, id);
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:send:${id}`),
            threadId: id,
            messageId: MessageId.make(`message:${id}`),
            text: "Move this thread after you finish.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          yield* until(a.orchestrator, id, (p) => p.runs.some((run) => run.status === "running"));
          yield* a.handoff.propose(
            {
              environmentId: laptop.environmentId,
              requestNamespace: id,
              thread: {
                threadId: id,
                providerSessionId: id,
                providerInstanceId: modelSelection.instanceId,
              },
              client: undefined,
              capabilities: new Set(["orchestration"]),
              issuedAt: 0,
            },
            { environmentId },
          );
          const { turnItems } = yield* a.orchestrator.getThreadProjection(id);
          const card = turnItems.find((item) => item.type === "handoff_request");
          if (card === undefined) return yield* Effect.die("No move card");
          const move = yield* a.handoff.start({
            threadId: id,
            environmentId,
            projectId: ProjectId.make("project:box"),
            turnItemId: card.id,
          });
          expect(move.state).toBe("pending");
          yield* Queue.offer(releases, undefined);
        });

        yield* acceptDuringTurn(threadId, box.environmentId);
        yield* Effect.promise(() => uploadStarted.promise);
        const second = ThreadId.make("thread:laptop-other");
        yield* acceptDuringTurn(second, healthy.environmentId);
        yield* idle(a.orchestrator, second);
        yield* until(a.orchestrator, second, (p) => p.thread.handoff?.state === "departed").pipe(
          Effect.timeoutOption("10 seconds"),
        );
        const { thread } = yield* a.orchestrator.getThreadProjection(second);
        expect(thread.handoff?.state).toBe("departed");
      }),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  }).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "an agent's move waits for the user to accept and for its turn to end, and a message before then cancels it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        yield* git(boxRepo, ["remote", "remove", "origin"]);
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        // The laptop's turns stay open until the test lets one finish; each
        // release lets exactly one waiting turn end.
        const releases = yield* Queue.unbounded<void>();
        const hold = Queue.take(releases);
        const releaseTurn = Queue.offer(releases, undefined);
        const a = yield* makeLaptop(laptopRepo, turns, hold);
        yield* linkTo(a.links, b, "full-access");
        yield* a.handoff.start_();
        yield* createThread(a, laptopRepo);
        expect((yield* a.handoff.options(threadId)).options).toMatchObject([
          { environmentId: box.environmentId, projectId: null, projectSelectionRequired: true },
        ]);
        const send = (id: string, text: string) =>
          a.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:send:${id}`),
            threadId,
            messageId: MessageId.make(`message:${id}`),
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
        const handoffState = a.orchestrator
          .getThreadProjection(threadId)
          .pipe(Effect.map((projection) => projection.thread.handoff?.state ?? null));
        // The agent only asks, with a card in its turn; the user answers it in a client.
        const askToMove = a.handoff.propose(
          {
            environmentId: laptop.environmentId,
            requestNamespace: "test",
            thread: {
              threadId,
              providerSessionId: "session",
              providerInstanceId: modelSelection.instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 0,
          },
          {
            environmentId: EnvironmentId.make("unlinked-suggestion"),
            continuationPrompt: "SELF_HANDOFF_CONTINUE: run the e2e suite there.",
          },
        );
        const cards = a.orchestrator
          .getThreadProjection(threadId)
          .pipe(
            Effect.map((projection) =>
              projection.turnItems.flatMap((item) =>
                item.type === "handoff_request"
                  ? [{ id: item.id, status: item.handoffStatus }]
                  : [],
              ),
            ),
          );
        const openCard = cards.pipe(
          Effect.map((all) => all.filter((card) => card.status === "pending")),
          Effect.flatMap((open) =>
            open.length === 1 ? Effect.succeed(open[0]!.id) : Effect.die("not one open card"),
          ),
        );
        const accept = Effect.flatMap(openCard, (turnItemId) =>
          a.handoff.start({
            threadId,
            environmentId: box.environmentId,
            projectId: ProjectId.make("project:box"),
            turnItemId,
          }),
        );
        const runTurn = (id: string, text: string) =>
          send(id, text).pipe(
            Effect.andThen(
              until(a.orchestrator, threadId, (projection) =>
                projection.runs.some((run) => run.status === "running"),
              ),
            ),
          );

        // Mid-turn, the agent asks to move: nothing moves yet.
        yield* runTurn("turn-1", "Wrap up and move this to the box.");
        expect(yield* askToMove).toMatchObject({ environmentId: "unlinked-suggestion" });
        expect(yield* handoffState).toBe(null);
        expect((yield* accept).state).toBe("pending");
        expect((yield* cards).map((card) => card.status)).toEqual(["accepted"]);
        const [accepted] = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.filter(
          (item) => item.type === "handoff_request",
        );
        if (accepted?.runId == null || accepted.nodeId == null) {
          return yield* Effect.die("The accepted card lost its run or node.");
        }
        const lateDecline = yield* Effect.flip(
          a.orchestrator.dispatch({
            type: "handoff_request.record",
            commandId: CommandId.make("command:handoff:late-decline"),
            threadId,
            runId: accepted.runId,
            nodeId: accepted.nodeId,
            turnItemId: accepted.id,
            handoffStatus: "declined",
          }),
        );
        expect(lateDecline).toMatchObject({
          cause: "This request to move the thread was already answered.",
        });
        // An agent the user works through steers the same turn before it ends:
        // new instructions win.
        yield* until(a.orchestrator, threadId, (projection) =>
          projection.providerTurns.some((turn) => turn.status === "running"),
        );
        const running = (yield* a.orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "running",
        );
        if (running === undefined) return yield* Effect.die("no running turn");
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "web",
          commandId: CommandId.make("command:send:steer"),
          threadId,
          messageId: MessageId.make("message:steer"),
          text: "Actually, stay here.",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: running.id },
        });
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff === undefined,
        );
        yield* idle(a.orchestrator, threadId);
        expect(yield* handoffState).toBe(null);

        // A message queued behind the turn calls the move off too, and then gets its turn.
        yield* runTurn("turn-queued", "Ask once more.");
        yield* askToMove;
        expect((yield* accept).state).toBe("pending");
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:send:queued"),
          threadId,
          messageId: MessageId.make("message:queued"),
          text: "Do this here instead.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) =>
            projection.thread.handoff === undefined &&
            projection.runs.some(
              (run) => run.userMessageId === "message:queued" && run.status === "running",
            ),
        );
        yield* releaseTurn;
        yield* idle(a.orchestrator, threadId);

        // Declined, the thread stays and the card cannot be answered again. A newer ask
        // replaces one still open.
        yield* runTurn("turn-2", "Ask again.");
        yield* askToMove;
        const declined = yield* openCard;
        yield* a.handoff.cancel({ threadId, turnItemId: declined });
        const rejectedMove = yield* Effect.flip(
          a.orchestrator.dispatch({
            type: "thread.handoff.update",
            commandId: CommandId.make("command:handoff:declined"),
            threadId,
            expected: null,
            handoff: {
              state: "pending",
              handoffId: "declined-move",
              environmentId: box.environmentId,
              label: "Box",
              projectId: ProjectId.make("project:box"),
              acceptedAt: "2026-01-01T00:00:00.000Z",
            },
            acceptRequestId: declined,
          }),
        );
        expect(rejectedMove).toMatchObject({
          cause: "This request to move the thread was already answered.",
        });
        expect(yield* handoffState).toBe(null);
        expect(
          yield* Effect.flip(a.handoff.cancel({ threadId, turnItemId: declined })),
        ).toMatchObject({ reason: "refused" });
        yield* askToMove;
        yield* askToMove;
        expect((yield* cards).map((card) => card.status)).toEqual([
          "accepted",
          "accepted",
          "declined",
          "cancelled",
          "pending",
        ]);
        // An unanswered ask moves nothing and holds nothing up: the thread still takes turns.
        yield* releaseTurn;
        yield* idle(a.orchestrator, threadId);
        expect(yield* handoffState).toBe(null);
        yield* runTurn("turn-3", "Now move it.");
        // Accepted with nothing after it: it moves once the turn ends.
        expect((yield* accept).state).toBe("pending");
        // Settling it while the turn still runs, as a restart's sweep does, leaves it waiting.
        yield* a.handoff.settle(threadId);
        expect(yield* handoffState).toBe("pending");
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff?.state === "departed",
        );
        const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
        if (moved?.state !== "departed") return yield* Effect.die("not departed");
        yield* idle(b.orchestrator, moved.threadId);
        // The box's first turn is the agent's own continuation.
        expect((yield* Ref.get(turns)).at(-1)?.text).toContain("SELF_HANDOFF_CONTINUE");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a restart does not settle turns that ended before it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { laptopRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const releases = yield* Queue.unbounded<void>();
      const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
      // History from before the restart: one finished turn, no move.
      yield* Queue.offer(releases, undefined);
      yield* seedThread(a, laptopRepo);
      // A finished turn writes two terminal run updates; both belong to the history.
      yield* a.orchestrator.streamStoredEvents.pipe(
        Stream.filter(
          (stored) =>
            stored.event.type === "run.updated" && stored.event.payload.status === "completed",
        ),
        Stream.take(2),
        Stream.runDrain,
        Effect.orDie,
      );

      let turnEnded = false;
      const settles = yield* Queue.unbounded<{ readonly afterNewTurn: boolean }>();
      const tracer = Tracer.make({
        span: (options) => {
          if (options.name === "ThreadHandoff.settle") {
            Queue.offerUnsafe(settles, { afterNewTurn: turnEnded });
          }
          return new Tracer.NativeSpan(options);
        },
      });
      yield* a.handoff.start_().pipe(Effect.withTracer(tracer));
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:after-restart"),
        threadId,
        messageId: MessageId.make("message:after-restart"),
        text: "One more turn after the restart.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      turnEnded = true;
      yield* Queue.offer(releases, undefined);
      yield* idle(a.orchestrator, threadId);
      // Only the turn that ended after start_ should be settled, not the replayed history.
      expect(yield* Queue.take(settles)).toEqual({ afterNewTurn: true });
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("settling a thread with no move reads no runs or messages", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { laptopRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const releases = yield* Queue.unbounded<void>();
      const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
      yield* Queue.offer(releases, undefined);
      yield* seedThread(a, laptopRepo);
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBe(undefined);

      const spans: Array<Tracer.NativeSpan> = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      // Every turn that ends settles its thread; a thread with no move should only read its shell.
      yield* a.handoff.settle(threadId).pipe(Effect.withTracer(tracer));
      const queries = spans
        .map((span) => span.attributes.get("db.query.text"))
        .filter((query): query is string => typeof query === "string");
      expect(queries.length).toBeGreaterThan(0);
      expect(queries.filter((query) => /projection_(runs|messages)\b/.test(query))).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each(["current", "legacy"] as const)(
  "a %s accepted move records its failure and wakes the agent once after its run ends",
  (format) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-handoff-failure-" });
        const laptopRepo = path.join(root, "laptop");
        const boxRepo = path.join(root, "box");
        yield* fs.makeDirectory(laptopRepo);
        yield* fs.makeDirectory(boxRepo);
        yield* git(laptopRepo, ["init", "--quiet", "--initial-branch=main"]);
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const boxServer = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const releases = yield* Queue.unbounded<void>();
        const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
        yield* linkTo(a.links, boxServer, "full-access");
        yield* createThread(a, laptopRepo);
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:send:move-fails"),
          threadId,
          messageId: MessageId.make("message:move-fails"),
          text: "Move this to the box.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        yield* until(a.orchestrator, threadId, (projection) =>
          projection.providerTurns.some((turn) => turn.status === "running"),
        );
        yield* a.handoff.propose(
          {
            environmentId: laptop.environmentId,
            requestNamespace: "test",
            thread: {
              threadId,
              providerSessionId: "session",
              providerInstanceId: modelSelection.instanceId,
            },
            client: undefined,
            capabilities: new Set(["orchestration"]),
            issuedAt: 0,
          },
          { environmentId: box.environmentId },
        );
        const projection = yield* a.orchestrator.getThreadProjection(threadId);
        const card = projection.turnItems.find((item) => item.type === "handoff_request");
        if (card === undefined || card.runId === null) {
          return yield* Effect.die("Expected a move card with a run.");
        }

        if (format === "current") {
          expect(
            (yield* a.handoff.start({
              threadId,
              environmentId: box.environmentId,
              projectId: ProjectId.make("project:box"),
              turnItemId: card.id,
            })).state,
          ).toBe("pending");
        } else {
          const now = yield* DateTime.now;
          const handoffId = "legacy-accepted-move";
          yield* a.sink.write({
            commandId: CommandId.make(`command:handoff:${threadId}:${handoffId}:pending`),
            events: [
              {
                type: "turn-item.updated",
                id: EventId.make("event:legacy-move-card"),
                threadId,
                runId: card.runId,
                occurredAt: now,
                payload: {
                  ...card,
                  handoffStatus: "accepted",
                  status: "completed",
                  completedAt: now,
                  updatedAt: now,
                  acceptedEnvironmentId: box.environmentId,
                  acceptedLabel: box.label,
                },
              },
              {
                type: "thread.metadata-updated",
                id: EventId.make("event:legacy-move-accepted"),
                threadId,
                occurredAt: now,
                payload: {
                  ...projection.thread,
                  handoff: {
                    state: "pending",
                    handoffId,
                    environmentId: box.environmentId,
                    label: box.label,
                    projectId: ProjectId.make("project:box"),
                    acceptedAt: DateTime.formatIso(now),
                  },
                  updatedAt: now,
                },
              },
            ],
          });
        }
        yield* Queue.offer(releases, undefined);
        yield* until(a.orchestrator, threadId, (projection) =>
          projection.runs.some((run) => run.id === card.runId && run.status === "completed"),
        );
        yield* a.handoff.settle(threadId);
        yield* a.handoff.settle(threadId);
        const failed = yield* a.orchestrator.getThreadProjection(threadId);
        expect(failed.thread.handoff?.state).toBe("failed");
        const lastError =
          failed.thread.handoff?.state === "failed" ? failed.thread.handoff.lastError : "";
        expect(failed.turnItems.find((item) => item.id === card.id)).toMatchObject({
          handoffStatus: "accepted",
          failure: lastError,
        });
        const notices = failed.messages.filter(
          (message) => message.notification?.outcome === "failed",
        );
        expect(notices).toHaveLength(1);
        expect(notices[0]?.text).toContain(lastError);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move accepted while startup recovery runs departs when its turn ends", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      yield* git(boxRepo, ["remote", "remove", "origin"]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const turnEnds = yield* Deferred.make<void>();
      // The startup sweep stops once it has seen the turn still running.
      const sweepSawTurn = yield* Deferred.make<void>();
      const sweepResumes = yield* Deferred.make<void>();
      const pauseSweep = yield* Ref.make(false);
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        Deferred.await(turnEnds),
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        Ref.getAndSet(pauseSweep, false).pipe(
          Effect.flatMap((pause) =>
            pause
              ? Deferred.succeed(sweepSawTurn, undefined).pipe(
                  Effect.andThen(Deferred.await(sweepResumes)),
                )
              : Effect.void,
          ),
        ),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:startup"),
        threadId,
        messageId: MessageId.make("message:startup"),
        text: "Move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { environmentId: box.environmentId, continuationPrompt: "SELF_HANDOFF_CONTINUE" },
      );
      const card = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.find(
        (item) => item.type === "handoff_request",
      );
      if (card === undefined) return yield* Effect.die("no card");
      const accepted = yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
        turnItemId: card.id,
      });
      expect(accepted.state).toBe("pending");

      yield* Ref.set(pauseSweep, true);
      // The turn ends after the sweep looked and before the server watches turns end.
      yield* a.handoff.start_();
      yield* Deferred.await(sweepSawTurn);
      yield* Deferred.succeed(turnEnds, undefined);
      // Its checkpoint lands too: that settles the run once more, and a watcher would see it.
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.every((run) => run.checkpointId != null),
      );
      yield* Deferred.succeed(sweepResumes, undefined);
      yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("moves a thread whose title is longer than the import accepts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:rename:long-title"),
        threadId,
        // The flag straddles the limit.
        title: `${"a".repeat(509)} 🇺🇸 tail`,
      });

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      expect(moved.state).toBe("departed");
      if (moved.state !== "departed") return;
      const there = yield* idle(b.orchestrator, moved.threadId);
      expect(there.thread.title).toBe("a".repeat(509));
    }),
  ).pipe(Effect.provide(layerTestHost)),
);
