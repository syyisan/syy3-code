import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ChatAttachmentId,
  CommandId,
  EnvironmentId,
  OrchestratorMcpFailure,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  threadMoveMessageId,
} from "@t3tools/contracts";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as DeviceService from "../device/DeviceService.ts";
import * as PreviewManager from "../preview/Manager.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as EventSink from "./EventSink.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EventStore from "./EventStore.ts";
import { OrchestratorDispatchError, OrchestratorProjectionError } from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ResourceCleanup from "./ResourceCleanupService.ts";
import * as ThreadImportService from "./ThreadImportService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

// A thread handed off from another environment arrives with its conversation as run-less
// imported history, which the orchestrator hands to the first run here. The run itself is
// the orchestrator's; this covers what the import writes and that a retry writes nothing.

const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const source = {
  environmentId: EnvironmentId.make("environment:laptop"),
  threadId: ThreadId.make("thread:on-the-laptop"),
  handoffId: "handoff-1",
};
const history = [
  {
    role: "user" as const,
    text: "Find why the login test flakes.",
    createdAt: "2026-10-06T10:00:00.000Z",
  },
  {
    role: "assistant" as const,
    text: "The session cookie races the redirect.",
    createdAt: "2026-10-06T10:01:00.000Z",
  },
];
const request = {
  source,
  projectId: ProjectId.make("project:box"),
  title: "Flaky login test",
  modelSelection,
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  linkOrigin: { sessionId: "session-laptop", label: "T3 Code · Laptop" },
  messages: history,
  continuationPrompt: "Carry on from where you stopped on the laptop.",
};

const stores = Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provide(NodeCrypto.layer),
);

/** This environment's provider instances, which a test can take away. */
const layerProviders = (
  installed: Effect.Effect<ReadonlyArray<ProviderInstanceId>>,
  withholdsProjectConfig = true,
) =>
  Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
    get: (instanceId) =>
      installed.pipe(
        Effect.flatMap((ids) =>
          ids.includes(instanceId)
            ? Effect.succeed({ driver: "kiro", withholdsProjectConfig } as never)
            : Effect.fail(
                new ProviderAdapterRegistry.ProviderAdapterRegistryLookupError({ instanceId }),
              ),
        ),
      ),
  });

/** The service alone, over stores a test can keep across restarts. */
const layerService = (
  dispatched: Ref.Ref<ReadonlyArray<CommandId>>,
  rejectContinuation = false,
  installed = Effect.succeed<ReadonlyArray<ProviderInstanceId>>([modelSelection.instanceId]),
  beforeLookup: Effect.Effect<void, OrchestratorProjectionError> = Effect.void,
  withholdsProjectConfig = true,
) =>
  ThreadImportService.layer.pipe(
    Layer.provide(layerProviders(installed, withholdsProjectConfig)),
    Layer.provide(
      Layer.unwrap(
        Effect.gen(function* () {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          return Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (threadId) =>
              beforeLookup.pipe(
                Effect.andThen(projections.getThreadShell(threadId).pipe(Effect.orDie)),
              ),
            getShellSnapshot: () => projections.getShellSnapshot().pipe(Effect.orDie),
            dispatch: (command) =>
              Ref.update(dispatched, (seen) => [...seen, command.commandId]).pipe(
                Effect.andThen(
                  rejectContinuation
                    ? Effect.fail(
                        new OrchestratorDispatchError({
                          commandId: command.commandId,
                          commandType: command.type,
                          cause: "The model is unavailable.",
                        }),
                      )
                    : Effect.succeed({} as never),
                ),
              ),
            getThreadRecords: (threadId) =>
              Effect.succeed({
                runs: [
                  { id: RunId.make("run:continued"), userMessageId: threadMoveMessageId(threadId) },
                  { id: RunId.make("run:later"), userMessageId: "message:later" },
                ],
              } as never),
          });
        }),
      ),
    ),
    Layer.provide(EventSink.layer),
    Layer.provide(EffectOutbox.layer),
    Layer.provide(CommandReceiptStore.layer),
    Layer.provide(NodeCrypto.layer),
  );

const layerFor = (...args: Parameters<typeof layerService>) =>
  layerService(...args).pipe(Layer.provideMerge(stores));

it.effect("an import writes the conversation as imported history, once", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      const first = yield* imports.importThread(request);
      assert.isTrue(first.created);
      assert.equal(first.runId, RunId.make("run:continued"));
      const projection = yield* projections.getThreadProjection(first.threadId);
      assert.equal(projection.thread.historyOrigin, "v1_import");
      assert.deepEqual(projection.thread.linkOrigin, request.linkOrigin);
      assert.deepEqual(
        projection.messages.map((message) => [message.role, message.text, message.runId]),
        history.map((message) => [message.role, message.text, null]),
      );

      // A retry returns the same thread, writes nothing, and replays the same command.
      const retried = yield* imports.importThread(request);
      assert.deepEqual(retried, { ...first, created: false });
      const after = yield* projections.getThreadProjection(first.threadId);
      assert.equal(after.messages.length, history.length);
      const commands = yield* Ref.get(dispatched);
      assert.equal(commands.length, 2);
      assert.equal(commands[0], commands[1]);

      // Landing in another project is refused, not silently moved.
      const moved = yield* imports
        .importThread({ ...request, projectId: ProjectId.make("project:other") })
        .pipe(Effect.flip);
      assert.equal(moved._tag, "ThreadImportProjectMismatchError");

      // Another link cannot continue a thread it did not move here.
      const foreign = yield* imports
        .importThread({
          ...request,
          linkOrigin: { sessionId: "session-other", label: "T3 Code · Other" },
        })
        .pipe(Effect.flip);
      assert.equal(foreign._tag, "ThreadImportOtherLinkError");

      // Another handoff of the same source thread is a new thread; without a prompt, no run.
      const again = yield* imports.importThread({
        ...request,
        source: { ...source, handoffId: "handoff-2" },
        continuationPrompt: undefined,
      });
      assert.notEqual(again.threadId, first.threadId);
      assert.isNull(again.runId);
      assert.equal((yield* Ref.get(dispatched)).length, 2);
    }).pipe(Effect.provide(layerFor(dispatched)));
  }),
);

it.effect("a moved thread's shell names the thread it came from", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { threadId } = yield* imports.importThread(request);
      const { threads } = yield* projections.getShellSnapshot();
      const shell = JSON.stringify(threads.find((thread) => thread.id === threadId));
      // Clients need both ids to hide a cached copy while the source machine is offline.
      assert.include(shell, source.environmentId);
      assert.include(shell, source.threadId);
    }).pipe(Effect.provide(layerFor(dispatched)));
  }),
);

it.effect("a failed import says where the checkout it could not remove is", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const sql = yield* SqlClient.SqlClient;
      yield* sql`
        CREATE TRIGGER refuse_events BEFORE INSERT ON orchestration_events
        BEGIN SELECT RAISE(ABORT, 'disk full'); END
      `;
      const failWith = (kept: string | null) =>
        imports
          .importThread({
            ...request,
            workspace: () =>
              Effect.succeed({
                worktreePath: "/tree",
                branch: null,
                undo: Effect.succeed(kept),
              }),
          })
          .pipe(
            Effect.flip,
            Effect.map((error) => error.message),
          );
      assert.equal(yield* failWith(null), "The thread could not be imported.");
      assert.equal(
        yield* failWith("/tree"),
        "The thread could not be imported. The folder made for it could not be removed and is still at /tree.",
      );
    }).pipe(Effect.provide(layerFor(dispatched)));
  }),
);

it.effect("a continuation failure still confirms the imported thread", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const first = yield* imports.importThread(request);
      assert.isTrue(first.created);
      assert.isNull(first.runId);
      const retried = yield* imports.importThread(request);
      assert.deepEqual(retried, { ...first, created: false });
    }).pipe(Effect.provide(layerFor(dispatched, true)));
  }),
);

it.effect("a handoff refused for a missing provider stays refused; a new one lands", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    const installed = yield* Ref.make<ReadonlyArray<ProviderInstanceId>>([]);
    const prepared = yield* Ref.make(0);
    const workspace = () =>
      Ref.update(prepared, (count) => count + 1).pipe(
        Effect.as({ worktreePath: "/worktree", branch: null, undo: Effect.succeed(null) }),
      );
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      const refused = yield* imports.importThread({ ...request, workspace }).pipe(Effect.flip);
      assert.equal(refused._tag, "ThreadImportRefusedError");
      assert.equal(yield* Ref.get(prepared), 0);
      assert.equal((yield* Ref.get(dispatched)).length, 0);
      assert.deepEqual((yield* projections.getShellSnapshot()).threads, []);

      yield* Ref.set(installed, [modelSelection.instanceId]);
      // The source took its thread back on that refusal, so the same handoff can never land.
      const late = yield* imports.importThread({ ...request, workspace }).pipe(Effect.flip);
      assert.deepEqual(late, refused);
      assert.equal(yield* Ref.get(prepared), 0);
      assert.deepEqual((yield* projections.getShellSnapshot()).threads, []);

      const movedAgain = {
        ...request,
        workspace,
        source: { ...source, handoffId: "handoff-2" },
      };
      const first = yield* imports.importThread(movedAgain);
      assert.isTrue(first.created);

      // A retry of an import that landed still confirms it, or the source could never settle.
      yield* Ref.set(installed, []);
      const retried = yield* imports.importThread(movedAgain);
      assert.deepEqual(retried, { ...first, created: false });
    }).pipe(Effect.provide(layerFor(dispatched, false, Ref.get(installed))));
  }),
);

it.effect(
  "a limited link cannot move a thread to a provider that loads the folder's settings",
  () =>
    Effect.gen(function* () {
      const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
      yield* Effect.gen(function* () {
        const imports = yield* ThreadImportService.ThreadImportService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const refused = yield* imports.importThread(request).pipe(Effect.flip);
        assert.equal(refused._tag, "ThreadImportRefusedError");
        assert.include(refused.message, "Switch to another provider");
        assert.deepEqual((yield* projections.getShellSnapshot()).threads, []);
        const full = yield* imports.importThread({
          ...request,
          source: { ...source, handoffId: "handoff-full" },
          linkOrigin: { ...request.linkOrigin, access: "full-access" },
        });
        assert.isTrue(full.created);
      }).pipe(Effect.provide(layerFor(dispatched, false, undefined, undefined, false)));
    }),
);

it.effect("an unusable upload refuses only its own request, a failed checkout the handoff", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    const workspace = () =>
      Effect.succeed({
        worktreePath: "/tree",
        branch: null,
        undo: Effect.succeed(null),
      });
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const lost = yield* imports
        .importThread({
          ...request,
          workspace: () =>
            Effect.fail(
              new ThreadImportService.ThreadImportUploadError({ reason: "Upload it again." }),
            ),
        })
        .pipe(Effect.flip);
      assert.equal(lost._tag, "ThreadImportUploadError");
      assert.isTrue((yield* imports.importThread({ ...request, workspace })).created);

      const other = { ...request, source: { ...source, handoffId: "handoff-2" } };
      const diverged = yield* imports
        .importThread({
          ...other,
          workspace: () =>
            Effect.fail(
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "The branch diverged.",
              }),
            ),
        })
        .pipe(Effect.flip);
      assert.equal(diverged._tag, "ThreadImportRefusedError");
      const late = yield* imports.importThread({ ...other, workspace }).pipe(Effect.flip);
      assert.equal(late.message, "The branch diverged.");
    }).pipe(Effect.provide(layerFor(dispatched)));
  }),
);

it.effect("a move with no place to land is refused for good unless it landed before", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const refused = yield* imports.refuseImport(source, "No folder.").pipe(Effect.flip);
      assert.equal(refused._tag, "ThreadImportRefusedError");
      const late = yield* imports.importThread(request).pipe(Effect.flip);
      assert.equal(late.message, "No folder.");

      const landed = { ...request, source: { ...source, handoffId: "handoff-2" } };
      const first = yield* imports.importThread(landed);
      // Its source must not take turns again while the thread lives here too.
      const undecided = yield* imports.refuseImport(landed.source, "No folder.").pipe(Effect.flip);
      assert.equal(undecided._tag, "ThreadImportWriteError");
      assert.deepEqual(yield* imports.importThread(landed), { ...first, created: false });
    }).pipe(Effect.provide(layerFor(dispatched)));
  }),
);

it.effect("a retry that cannot look up the thread makes no second checkout for it", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    const readable = yield* Ref.make(true);
    const prepared = yield* Ref.make(0);
    const workspace = () =>
      Ref.update(prepared, (count) => count + 1).pipe(
        Effect.as({ worktreePath: "/worktree", branch: null, undo: Effect.succeed(null) }),
      );
    const beforeLookup = Ref.get(readable).pipe(
      Effect.flatMap((ok) =>
        ok
          ? Effect.void
          : Effect.fail(
              new OrchestratorProjectionError({ threadId: source.threadId, cause: "disk" }),
            ),
      ),
    );
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const first = yield* imports.importThread({ ...request, workspace });
      yield* Ref.set(readable, false);
      const failed = yield* imports.importThread({ ...request, workspace }).pipe(Effect.flip);
      assert.equal(failed._tag, "ThreadImportWriteError");
      assert.equal(yield* Ref.get(prepared), 1);

      yield* Ref.set(readable, true);
      const retried = yield* imports.importThread({ ...request, workspace });
      assert.deepEqual(retried, { ...first, created: false });
    }).pipe(Effect.provide(layerFor(dispatched, false, undefined, beforeLookup)));
  }),
);

/** Where the service records a refusal of `source`'s handoff. */
const refusalOfSource = Digest.Digest.pipe(
  Effect.flatMap((crypto) =>
    crypto.digest(
      Digest.sha256,
      new TextEncoder().encode(`${source.environmentId}\n${source.threadId}\n${source.handoffId}`),
    ),
  ),
  Effect.orDie,
  Effect.map((digest) => {
    const threadId = ThreadId.make(`thread:import:${Hex.encode(digest).slice(0, 32)}`);
    return { threadId, commandId: CommandId.make(`command:thread-import:${threadId}:refused`) };
  }),
);
const diverged = () =>
  Effect.fail(
    new OrchestratorMcpFailure({ code: "invalid_request", message: "The branch diverged." }),
  );

it.effect.each([
  [
    "a project command",
    {
      projectId: ProjectId.make("project:box"),
      commandType: "project.create",
      resultSequence: 0,
      status: "accepted",
      error: null,
    },
  ],
  [
    "another thread command",
    {
      commandType: "thread.turn.start",
      resultSequence: 0,
      status: "accepted",
      error: null,
    },
  ],
] as const)("a refusal whose id %s holds is not kept, so it refuses nothing for good", ([, held]) =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    const workspace = () =>
      Effect.succeed({
        worktreePath: "/tree",
        branch: null,
        undo: Effect.succeed(null),
      });
    yield* Effect.gen(function* () {
      const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
      const { threadId, commandId } = yield* refusalOfSource;
      yield* receipts.insertIfAbsent(
        "projectId" in held
          ? { ...held, commandId, acceptedAt: yield* DateTime.now }
          : { ...held, commandId, threadId, acceptedAt: yield* DateTime.now },
      );
      const imports = yield* ThreadImportService.ThreadImportService;

      const failed = yield* imports
        .importThread({ ...request, workspace: diverged })
        .pipe(Effect.flip);
      assert.equal(failed._tag, "ThreadImportWriteError");
      assert.isTrue((yield* imports.importThread({ ...request, workspace })).created);
    }).pipe(
      Effect.provide(
        Layer.mergeAll(CommandReceiptStore.layer, NodeCrypto.layer).pipe(
          Layer.provideMerge(layerFor(dispatched)),
        ),
      ),
    );
  }),
);

it.effect("a refusal still holds for a late import after a restart", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-import-" });
    // Each start opens the database file anew, as a restarted server does.
    const started = Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
      Layer.provideMerge(SqlitePersistence.layerFromPath(path.join(directory, "state.sqlite"))),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(NodeServices.layer),
      Layer.fresh,
    );
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    const workspace = () =>
      Effect.succeed({
        worktreePath: "/tree",
        branch: null,
        undo: Effect.succeed(null),
      });
    const importWith = (
      input: Parameters<ThreadImportService.ThreadImportService["Service"]["importThread"]>[0],
    ) =>
      ThreadImportService.ThreadImportService.pipe(
        Effect.flatMap((imports) => imports.importThread(input)),
        Effect.provide(layerService(dispatched).pipe(Layer.provideMerge(started))),
      );
    const refused = yield* importWith({ ...request, workspace: diverged }).pipe(Effect.flip);
    assert.equal(refused._tag, "ThreadImportRefusedError");

    const late = yield* importWith({ ...request, workspace }).pipe(Effect.flip);
    assert.equal(late._tag, "ThreadImportRefusedError");
    assert.equal(late.message, "The branch diverged.");
    const threads = yield* ProjectionStore.ProjectionStoreV2.pipe(
      Effect.flatMap((projections) => projections.getShellSnapshot()),
      Effect.provide(started),
    );
    assert.deepEqual(threads.threads, []);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([false, true])(
  "attachment claims survive reopening the database (commit: %s)",
  (committed) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-import-attachments-" });
      const config = ServerConfig.layerTest(process.cwd(), dir);
      const storage = Layer.mergeAll(
        EventStore.layer,
        ProjectionStore.layer,
        EffectOutbox.layer,
      ).pipe(
        Layer.provideMerge(SqlitePersistence.layerFromPath(path.join(dir, "import.sqlite"))),
        Layer.provide(NodeCrypto.layer),
        Layer.fresh,
      );
      const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
      const id = ChatAttachmentId.make("thread-import-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee-txt");
      const attachmentsDir = yield* ServerConfig.ServerConfig.pipe(
        Effect.map((config) => config.attachmentsDir),
        Effect.provide(config),
      );
      const file = path.join(attachmentsDir, `${id}.txt`);
      const attempt = yield* ThreadImportService.ThreadImportService.pipe(
        Effect.flatMap((service) =>
          service.importThread({
            ...request,
            conversation: (_threadId, reserve) =>
              reserve([id]).pipe(
                Effect.andThen(fs.writeFileString(file, "attached text").pipe(Effect.orDie)),
                Effect.andThen(
                  committed
                    ? Effect.succeed({
                        messages: [
                          {
                            ...history[0]!,
                            attachments: [
                              {
                                id,
                                name: "notes.txt",
                                type: "file" as const,
                                mimeType: "text/plain",
                                sizeBytes: 13,
                              },
                            ],
                          },
                        ],
                        undo: Effect.die("the process stopped before cleanup"),
                        commit: Effect.die("the process stopped after commit"),
                      })
                    : Effect.die("the process stopped before commit"),
                ),
                Effect.orDie,
              ),
          }),
        ),
        Effect.provide(layerService(dispatched).pipe(Layer.provide(storage))),
        Effect.exit,
      );
      assert.equal(attempt._tag, "Failure");
      assert.isTrue(yield* fs.exists(file));
      yield* TestClock.adjust("24 hours");
      yield* Effect.gen(function* () {
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const outbox = yield* EffectOutbox.EffectOutboxV2;
        const threads = (yield* projections.getShellSnapshot()).threads;
        assert.lengthOf(threads, committed ? 1 : 0);
        const cleanup = yield* outbox.claimNext({ workerId: "test-cleanup", lane: "housekeeping" });
        if (committed) {
          assert.isTrue(Option.isNone(cleanup));
          const service = yield* ThreadImportService.ThreadImportService;
          const retried = yield* service.importThread({
            ...request,
            conversation: () => Effect.die("a committed import must not claim again"),
          });
          assert.isFalse(retried.created);
          const { messages } = yield* projections.getThreadRecords(retried.threadId, ["messages"]);
          assert.equal(messages[0]?.attachments[0]?.id, id);
          assert.equal(yield* fs.readFileString(file), "attached text");
        } else {
          const job = yield* Effect.fromOption(cleanup);
          assert.equal(job.request.type, "attachment.cleanup");
          if (job.request.type !== "attachment.cleanup") return;
          const resources = yield* ResourceCleanup.ResourceCleanupService;
          yield* resources.cleanupAttachments(job.request.attachmentIds);
          assert.isFalse(yield* fs.exists(file));
        }
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            layerService(dispatched).pipe(Layer.provideMerge(storage)),
            ResourceCleanup.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  config,
                  Layer.mock(DeviceService.DeviceService)({}),
                  Layer.mock(PreviewManager.PreviewManager)({}),
                  Layer.mock(ScheduledTaskService.ScheduledTaskService)({}),
                  Layer.mock(TerminalManager.TerminalManager)({}),
                ),
              ),
            ),
          ),
        ),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("an import whose request is cut finishes once, and a retry gets its outcome", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const cutThenRetry = Effect.fnUntraced(function* (
        handoffId: string,
        checkout: Effect.Effect<ThreadImportService.ImportedWorkspace, OrchestratorMcpFailure>,
      ) {
        const started = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const checkouts = yield* Ref.make(0);
        const move = {
          ...request,
          source: { ...source, handoffId },
          bundle: { attachmentId: `pending-${handoffId}`, branch: null, tip: "a", snapshot: "b" },
          workspace: () =>
            Ref.update(checkouts, (count) => count + 1).pipe(
              Effect.andThen(Deferred.succeed(started, undefined)),
              Effect.andThen(Deferred.await(finish)),
              Effect.andThen(checkout),
            ),
        };
        const cut = yield* Effect.forkChild(imports.importThread(move));
        yield* Deferred.await(started);
        yield* Fiber.interrupt(cut);
        const waiting = yield* Effect.forkChild(Effect.result(imports.importThread(move)), {
          startImmediately: true,
        });
        yield* Deferred.succeed(finish, undefined);
        const outcomes = [
          yield* Fiber.join(waiting),
          yield* Effect.result(imports.importThread(move)),
        ];
        assert.equal(yield* Ref.get(checkouts), 1);
        return outcomes;
      });

      const landed = yield* cutThenRetry(
        "cut-lands",
        Effect.succeed({ worktreePath: "/box/worktree", branch: null, undo: Effect.succeed(null) }),
      );
      assert.deepEqual(
        landed.map((outcome) => outcome._tag),
        ["Success", "Success"],
      );

      const failure = new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Checking out submodule lib took too long.",
      });
      const failed = yield* cutThenRetry("cut-fails", Effect.fail(failure));
      assert.deepEqual(
        failed.map((outcome) => outcome._tag === "Failure" && outcome.failure.message),
        [failure.message, failure.message],
      );
    }).pipe(Effect.provide(layerFor(dispatched)));
  }),
);
