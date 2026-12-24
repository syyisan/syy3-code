import { assert, describe, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import { migrationManifest, runMigrations } from "./Migrations.ts";
import PullRequestFilesViewed from "./Migrations/053_PullRequestFilesViewed.ts";
import RemoveRedundantProjectionIndexes from "./Migrations/056_RemoveRedundantProjectionIndexes.ts";
import OrchestrationV2 from "./Migrations/055_OrchestrationV2.ts";

const seedPreview = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* runMigrations({ toMigrationInclusive: 52 });
  yield* Migrator.make({})({
    loader: Migrator.fromRecord({ "53_OrchestrationV2": OrchestrationV2 }),
  });
  yield* sql`
    INSERT INTO orchestration_v2_legacy_imports
      (thread_id, source_updated_at, shell_imported_at, transcript_imported_at, imported_message_count)
    VALUES ('preview-thread', '2026-09-15', '2026-09-15', '2026-09-16', 42)
  `;
  yield* sql`
    UPDATE effect_sql_migrations SET created_at = '2026-09-15 00:00:00' WHERE migration_id = 53
  `;
});

describe("V2 preview upgrade", () => {
  it.effect("upgrades a published preview without replaying V2 or losing import progress", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedPreview;
      const imports = yield* sql`SELECT * FROM orchestration_v2_legacy_imports`;
      assert.deepStrictEqual(yield* runMigrations(), [
        [53, "PullRequestFilesViewed"],
        [54, "ProjectionThreadsAutoSettleDisabledAt"],
        [56, "RemoveRedundantProjectionIndexes"],
        [57, "ScheduledTaskWebhooks"],
        [58, "WebhookRelayDeliveries"],
        [59, "McpAppModelContext"],
        [60, "ThreadSnapshotWindowIndexes"],
        [61, "PullRequestReviewGuides"],
        [62, "ThreadFailureLookupIndex"],
        [63, "DropUnusedV1Projections"],
        [64, "CanonicalizeThreadPullRequestLinks"],
        [65, "CodexUsageNativeTurnIndex"],
        [66, "RepairClientSettlementTimestamps"],
        [67, "WebhookDedupe"],
        [68, "ShellStopRequestIndex"],
        [69, "ThreadMessageSearch"],
        [70, "PeerLinks"],
        [71, "PeerLinkFence"],
        [72, "WaitingLinkRequestIndex"],
        [73, "ActiveTurnItemIndexes"],
        [74, "ExcludeAttachmentPlaceholdersFromSearch"],
        [75, "SubagentDeliveryState"],
        [76, "ProjectionProjectsPinArchive"],
        [77, "RepairBooleanSettledOverride"],
        [78, "DropOrchestrationEventCorrelationIndex"],
        [79, "DelegatedRecoveryIndexes"],
        [80, "ScheduledTaskThreadMode"],
        [81, "InferenceRequests"],
        [82, "InferenceRequestRouting"],
        [103, "ProjectionMessageSearchText"],
        [104, "TurnItemConversationIndex"],
        [105, "CommandReadIndexes"],
        [106, "LastExecutedRunIndex"],
        [107, "TurnItemCounts"],
        [108, "QueuedTurnInputIndex"],
        [109, "ProjectionProjectsCustomTitle"],
        [110, "TurnItemTypeStatusIndex"],
        [111, "ShellThreadReadIndexes"],
        [112, "AuthConnectDevices"],
        [113, "AuthConnectDeniedRequests"],
        [114, "QueuedTurnInputIndexJsonValid"],
        [115, "ProviderTurnAttemptIndex"],
        [116, "TurnItemMessageOrdinalIndex"],
        [117, "TurnItemInlineWorkOutput"],
        [118, "RepairStaleTitleRegeneration"],
        [119, "IssueTrackerBindings"],
        [120, "ActiveShellIndexIndexes"],
        [121, "BackgroundRecoveryIndexes"],
        [122, "TurnStartReadIndexes"],
        [123, "DelegatedTaskReadIndexes"],
        [124, "ThreadItemCounts"],
        [125, "InferenceDiagnostics"],
        [126, "IssueTrackerAdditionalScopes"],
        [127, "ProjectionProjectsTrackedFolders"],
        [128, "TaskFolders"],
        [129, "WorktreePathKeyIndex"],
        [130, "DeferredSlashCommandIndex"],
        [132, "IssueTrackerAccounts"],
        [133, "Workflows"],
        [134, "SupersededRunAttemptIndex"],
        [135, "LayoutCommandApprovals"],
        [136, "WorkflowSkippedRuns"],
        [137, "WorkflowRunIndexes"],
        [138, "WorkflowRunTags"],
        [139, "AgentFeedback"],
        [140, "ForkHistoryMembership"],
        [141, "WorkflowMailSender"],
        [142, "WorkflowPools"],
        [143, "WorkflowRunSubject"],
        [144, "PullRequestThreadIndex"],
        [145, "WorkflowRunTagIndex"],
        [146, "ScheduledTaskPendingOutcome"],
        [147, "ScheduledTaskUsageLimitRetry"],
        [148, "ScheduledTaskUsageLimitOwnership"],
        [149, "ScheduledTaskOutcomeScheduleStamp"],
        [150, "ScheduledTaskConsumedUsageLimits"],
        [151, "PendingSettleScripts"],
        [152, "ScheduledRunPromptIndex"],
        [153, "RunRestartContinuationIndex"],
        [154, "StripStoredToolOutputImageBytes"],
        [155, "ActiveThreadGroupIndex"],
        [156, "ThreadMessageCjkSearch"],
        [157, "ActiveShellIndexDelegatedFrom"],
        [158, "LiveWindowReadIndexes"],
        [159, "RebuildAdoptedMessageSearch"],
        [160, "ScheduledTaskGateScript"],
        [161, "ProviderThreadNativeIdIndex"],
        [162, "RemoteDelegatedTaskIndex"],
        [163, "RemoteResultIndex"],
        [164, "DeletedThreadWorktreeIndex"],
        [165, "LegacyCommandReceiptsIndex"],
        [166, "LiveRunForkIndex"],
        [167, "PendingMergeBackTransferIndex"],
        [168, "ProviderTurnUsageIndex"],
        [169, "WebhookTaskDueIndex"],
        [170, "TaskFolderBaseBranch"],
        [171, "WorkflowStepThreadIndexes"],
        [172, "WorkflowRunResultPreviews"],
        [173, "WorkflowStepThreadIndex"],
        [174, "WorkflowRunsByWorkflowIndex"],
        [175, "WorkflowExpiryIndexes"],
        [176, "WorkflowRunningStepIndex"],
        [177, "WorkflowRunsParentWaitIndex"],
        [178, "RefreshReadableMessageSearch"],
        [179, "RefreshRareHanSearch"],
        [180, "ProviderAutoUpdateReleases"],
        [181, "CleanMessageSearchIndex"],
        [186, "DropUnusedNodeAndTurnItemIndexes"],
        [187, "EffectClaimIndex"],
        [188, "TurnItemUserMessageRunIndex"],
        [189, "RunUpdatedEventIndex"],
        [190, "ScheduledTaskSendMode"],
        [191, "WorkflowStepMessage"],
        [192, "TurnItemFoldPlanningIndexes"],
        [193, "TimelineHistoryReadIndexes"],
      ]);
      assert.deepStrictEqual(yield* runMigrations(), []);
      assert.deepStrictEqual(yield* sql`SELECT * FROM orchestration_v2_legacy_imports`, imports);
      const history = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id
      `;
      assert.deepStrictEqual(
        history.map((row) => [row.migration_id, row.name] as const),
        migrationManifest,
      );
      assert.deepStrictEqual(
        yield* sql`SELECT created_at FROM effect_sql_migrations WHERE migration_id = 55`,
        [{ created_at: "2026-09-15 00:00:00" }],
      );
      yield* sql`
        INSERT INTO pull_request_files_viewed
          (provider, host, repository, number, viewer, path, revision, viewed_at)
        VALUES ('github', 'github.com', 'owner/repo', 1, 'viewer', 'file.ts', 'revision', '2026-09-17')
      `;
      assert.strictEqual((yield* sql`SELECT * FROM pull_request_files_viewed`).length, 1);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect.each([false, true])(
    "upgrades preview migration 54 with index cleanup %s",
    (withIndexes) =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 52 });
        yield* Migrator.make({})({
          loader: Migrator.fromRecord({
            "53_PullRequestFilesViewed": PullRequestFilesViewed,
            "54_OrchestrationV2": OrchestrationV2,
            ...(withIndexes
              ? { "55_RemoveRedundantProjectionIndexes": RemoveRedundantProjectionIndexes }
              : {}),
          }),
        });
        yield* runMigrations();
        assert.deepStrictEqual(yield* runMigrations(), []);
        const history = yield* sql<{
          readonly migration_id: number;
          readonly name: string;
        }>`SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id`;
        assert.deepStrictEqual(
          history.map((row) => [row.migration_id, row.name] as const),
          migrationManifest,
        );
        const columns = yield* sql<{
          readonly name: string;
        }>`PRAGMA table_info(projection_threads)`;
        assert.ok(columns.some((column) => column.name === "auto_settle_disabled_at"));
      }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("rolls back schema and ledger together on failure and can retry", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedPreview;
      yield* sql`
        CREATE TRIGGER fail_preview_upgrade BEFORE INSERT ON effect_sql_migrations
        WHEN NEW.name = 'PullRequestFilesViewed'
        BEGIN SELECT RAISE(ABORT, 'injected failure'); END
      `;
      assert.ok(Exit.isFailure(yield* Effect.exit(runMigrations())));
      assert.deepStrictEqual(
        yield* sql`SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id >= 53`,
        [{ migration_id: 53, name: "OrchestrationV2" }],
      );
      assert.deepStrictEqual(
        yield* sql`SELECT name FROM sqlite_master WHERE name = 'pull_request_files_viewed'`,
        [],
      );
      assert.strictEqual((yield* sql`SELECT * FROM orchestration_v2_legacy_imports`).length, 1);
      yield* sql`DROP TRIGGER fail_preview_upgrade`;
      assert.deepStrictEqual(yield* runMigrations(), [
        [53, "PullRequestFilesViewed"],
        [54, "ProjectionThreadsAutoSettleDisabledAt"],
        [56, "RemoveRedundantProjectionIndexes"],
        [57, "ScheduledTaskWebhooks"],
        [58, "WebhookRelayDeliveries"],
        [59, "McpAppModelContext"],
        [60, "ThreadSnapshotWindowIndexes"],
        [61, "PullRequestReviewGuides"],
        [62, "ThreadFailureLookupIndex"],
        [63, "DropUnusedV1Projections"],
        [64, "CanonicalizeThreadPullRequestLinks"],
        [65, "CodexUsageNativeTurnIndex"],
        [66, "RepairClientSettlementTimestamps"],
        [67, "WebhookDedupe"],
        [68, "ShellStopRequestIndex"],
        [69, "ThreadMessageSearch"],
        [70, "PeerLinks"],
        [71, "PeerLinkFence"],
        [72, "WaitingLinkRequestIndex"],
        [73, "ActiveTurnItemIndexes"],
        [74, "ExcludeAttachmentPlaceholdersFromSearch"],
        [75, "SubagentDeliveryState"],
        [76, "ProjectionProjectsPinArchive"],
        [77, "RepairBooleanSettledOverride"],
        [78, "DropOrchestrationEventCorrelationIndex"],
        [79, "DelegatedRecoveryIndexes"],
        [80, "ScheduledTaskThreadMode"],
        [81, "InferenceRequests"],
        [82, "InferenceRequestRouting"],
        [103, "ProjectionMessageSearchText"],
        [104, "TurnItemConversationIndex"],
        [105, "CommandReadIndexes"],
        [106, "LastExecutedRunIndex"],
        [107, "TurnItemCounts"],
        [108, "QueuedTurnInputIndex"],
        [109, "ProjectionProjectsCustomTitle"],
        [110, "TurnItemTypeStatusIndex"],
        [111, "ShellThreadReadIndexes"],
        [112, "AuthConnectDevices"],
        [113, "AuthConnectDeniedRequests"],
        [114, "QueuedTurnInputIndexJsonValid"],
        [115, "ProviderTurnAttemptIndex"],
        [116, "TurnItemMessageOrdinalIndex"],
        [117, "TurnItemInlineWorkOutput"],
        [118, "RepairStaleTitleRegeneration"],
        [119, "IssueTrackerBindings"],
        [120, "ActiveShellIndexIndexes"],
        [121, "BackgroundRecoveryIndexes"],
        [122, "TurnStartReadIndexes"],
        [123, "DelegatedTaskReadIndexes"],
        [124, "ThreadItemCounts"],
        [125, "InferenceDiagnostics"],
        [126, "IssueTrackerAdditionalScopes"],
        [127, "ProjectionProjectsTrackedFolders"],
        [128, "TaskFolders"],
        [129, "WorktreePathKeyIndex"],
        [130, "DeferredSlashCommandIndex"],
        [132, "IssueTrackerAccounts"],
        [133, "Workflows"],
        [134, "SupersededRunAttemptIndex"],
        [135, "LayoutCommandApprovals"],
        [136, "WorkflowSkippedRuns"],
        [137, "WorkflowRunIndexes"],
        [138, "WorkflowRunTags"],
        [139, "AgentFeedback"],
        [140, "ForkHistoryMembership"],
        [141, "WorkflowMailSender"],
        [142, "WorkflowPools"],
        [143, "WorkflowRunSubject"],
        [144, "PullRequestThreadIndex"],
        [145, "WorkflowRunTagIndex"],
        [146, "ScheduledTaskPendingOutcome"],
        [147, "ScheduledTaskUsageLimitRetry"],
        [148, "ScheduledTaskUsageLimitOwnership"],
        [149, "ScheduledTaskOutcomeScheduleStamp"],
        [150, "ScheduledTaskConsumedUsageLimits"],
        [151, "PendingSettleScripts"],
        [152, "ScheduledRunPromptIndex"],
        [153, "RunRestartContinuationIndex"],
        [154, "StripStoredToolOutputImageBytes"],
        [155, "ActiveThreadGroupIndex"],
        [156, "ThreadMessageCjkSearch"],
        [157, "ActiveShellIndexDelegatedFrom"],
        [158, "LiveWindowReadIndexes"],
        [159, "RebuildAdoptedMessageSearch"],
        [160, "ScheduledTaskGateScript"],
        [161, "ProviderThreadNativeIdIndex"],
        [162, "RemoteDelegatedTaskIndex"],
        [163, "RemoteResultIndex"],
        [164, "DeletedThreadWorktreeIndex"],
        [165, "LegacyCommandReceiptsIndex"],
        [166, "LiveRunForkIndex"],
        [167, "PendingMergeBackTransferIndex"],
        [168, "ProviderTurnUsageIndex"],
        [169, "WebhookTaskDueIndex"],
        [170, "TaskFolderBaseBranch"],
        [171, "WorkflowStepThreadIndexes"],
        [172, "WorkflowRunResultPreviews"],
        [173, "WorkflowStepThreadIndex"],
        [174, "WorkflowRunsByWorkflowIndex"],
        [175, "WorkflowExpiryIndexes"],
        [176, "WorkflowRunningStepIndex"],
        [177, "WorkflowRunsParentWaitIndex"],
        [178, "RefreshReadableMessageSearch"],
        [179, "RefreshRareHanSearch"],
        [180, "ProviderAutoUpdateReleases"],
        [181, "CleanMessageSearchIndex"],
        [186, "DropUnusedNodeAndTurnItemIndexes"],
        [187, "EffectClaimIndex"],
        [188, "TurnItemUserMessageRunIndex"],
        [189, "RunUpdatedEventIndex"],
        [190, "ScheduledTaskSendMode"],
        [191, "WorkflowStepMessage"],
        [192, "TurnItemFoldPlanningIndexes"],
        [193, "TimelineHistoryReadIndexes"],
      ]);
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );

  it.effect("refuses unexpected later migrations without modifying their history", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seedPreview;
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (54, 'UnknownFork')`;
      const history = yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`;
      assert.ok(Exit.isFailure(yield* Effect.exit(runMigrations())));
      assert.deepStrictEqual(
        yield* sql`SELECT * FROM effect_sql_migrations ORDER BY migration_id`,
        history,
      );
    }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: ":memory:" }))),
  );
});
