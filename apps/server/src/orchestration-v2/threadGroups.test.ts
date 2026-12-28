import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ThreadGroup,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as CommandReceiptStore from "./CommandReceiptStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import { newGroupFor } from "./threadGroups.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for these commands"),
} as ProviderAdapter.ProviderAdapterV2["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerThreads = (threadGroupsEnabled: boolean) =>
  ThreadManagement.layer.pipe(
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(
      Layer.mergeAll(
        ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
        ProviderReplayHarness.layerWithRegistry(
          { name: "thread-groups" },
          ProviderAdapterRegistry.layerFromAdapters([adapter]),
          { databaseLayer: layerDatabase, runEffectWorker: false, threadGroupsEnabled },
        ),
        ServerSettings.layerTest(),
      ),
    ),
  );

const createThread = Effect.fn("threadGroups.test.createThread")(function* (
  id: string,
  group: ThreadGroup | null,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const threadId = ThreadId.make(id);
  yield* threads.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${id}`),
    threadId,
    projectId: ProjectId.make("project:groups"),
    title: id,
    modelSelection: { instanceId, model: "gpt-5-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  if (group !== null) {
    yield* threads.dispatch({
      type: "thread.group.set",
      commandId: CommandId.make(`join:${id}`),
      threadId,
      group,
    });
  }
  return threadId;
});

const release = { id: "release", name: "Release" };

it.effect("renames and ends a group for its settled and archived members too", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const other = { id: "other", name: "Release" };
    const active = yield* createThread("active", release);
    const settled = yield* createThread("settled", release);
    const archived = yield* createThread("archived", release);
    const elsewhere = yield* createThread("elsewhere", other);
    yield* threads.dispatch({
      type: "thread.settle",
      commandId: CommandId.make("settle"),
      threadId: settled,
    });
    yield* threads.dispatch({
      type: "thread.archive",
      commandId: CommandId.make("archive"),
      threadId: archived,
    });
    const groups = Effect.forEach([active, settled, archived, elsewhere], (threadId) =>
      projections.getThread(threadId).pipe(Effect.map((thread) => thread.group ?? null)),
    );

    const renamed = { ...release, name: "Shipped" };
    const rename = {
      commandId: CommandId.make("rename"),
      groupId: release.id,
      group: renamed,
    };
    assert.deepEqual(yield* threads.updateThreadGroup(rename), { updatedCount: 3 });
    assert.deepEqual(yield* groups, [renamed, renamed, renamed, other]);
    // A repeat, such as after a lost reply, has nothing left to change.
    assert.deepEqual(yield* threads.updateThreadGroup(rename), { updatedCount: 0 });

    yield* threads.updateThreadGroup({
      commandId: CommandId.make("end"),
      groupId: release.id,
      group: null,
    });
    assert.deepEqual(yield* groups, [null, null, null, other]);
  }).pipe(Effect.provide(layerThreads(true))),
);

it.effect("refuses a change that would move members to another group", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadManagement.ThreadManagementService;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    const member = yield* createThread("member", release);
    const error = yield* Effect.flip(
      threads.updateThreadGroup({
        commandId: CommandId.make("mismatch"),
        groupId: release.id,
        group: { id: "other", name: "Other" },
      }),
    );
    assert.strictEqual(error._tag, "OrchestrationV2UpdateThreadGroupError");
    assert.deepEqual((yield* projections.getThread(member)).group, release);
  }).pipe(Effect.provide(layerThreads(true))),
);

it("keeps a Myanmar vowel sign with its letter when the name is cut", () => {
  const group = newGroupFor({
    title: `${"a".repeat(79)}ပါ`,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: ThreadId.make("thread-1"),
    },
  });
  assert.equal(group?.name, "a".repeat(79));
});
