import {
  FIRST_V2_MIGRATION_ID,
  LAST_SHARED_MIGRATION_ID,
  planUpstreamAdoption,
  startupMigrationHistoryProblem,
  unknownMigrations,
  type MigrationRow,
} from "@t3tools/shared/databaseMigrationHistory";
import { APP_NAME } from "@t3tools/shared/appIdentity";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Migrator from "effect/sql/Migrator";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Ref from "effect/Ref";
import * as DatabaseMigrationProgress from "./DatabaseMigrationProgress.ts";
import {
  DATABASE_MIGRATIONS_FINISHED_MESSAGE,
  DATABASE_MIGRATIONS_STARTED_MESSAGE,
  formatDatabaseMigrationProgress,
} from "@t3tools/shared/databaseMigrationLog";
import { reconcileV2PreviewMigration } from "./reconcileV2PreviewMigration.ts";

import Migration001 from "./Migrations/001_OrchestrationEvents.ts";
import Migration002 from "./Migrations/002_OrchestrationCommandReceipts.ts";
import Migration003 from "./Migrations/003_CheckpointDiffBlobs.ts";
import Migration004 from "./Migrations/004_ProviderSessionRuntime.ts";
import Migration005 from "./Migrations/005_Projections.ts";
import Migration006 from "./Migrations/006_ProjectionThreadSessionRuntimeModeColumns.ts";
import Migration007 from "./Migrations/007_ProjectionThreadMessageAttachments.ts";
import Migration008 from "./Migrations/008_ProjectionThreadActivitySequence.ts";
import Migration009 from "./Migrations/009_ProviderSessionRuntimeMode.ts";
import Migration010 from "./Migrations/010_ProjectionThreadsRuntimeMode.ts";
import Migration011 from "./Migrations/011_OrchestrationThreadCreatedRuntimeMode.ts";
import Migration012 from "./Migrations/012_ProjectionThreadsInteractionMode.ts";
import Migration013 from "./Migrations/013_ProjectionThreadProposedPlans.ts";
import Migration014 from "./Migrations/014_ProjectionThreadProposedPlanImplementation.ts";
import Migration015 from "./Migrations/015_ProjectionTurnsSourceProposedPlan.ts";
import Migration016 from "./Migrations/016_CanonicalizeModelSelections.ts";
import Migration017 from "./Migrations/017_ProjectionThreadsArchivedAt.ts";
import Migration018 from "./Migrations/018_ProjectionThreadsArchivedAtIndex.ts";
import Migration019 from "./Migrations/019_ProjectionSnapshotLookupIndexes.ts";
import Migration020 from "./Migrations/020_AuthAccessManagement.ts";
import Migration021 from "./Migrations/021_AuthSessionClientMetadata.ts";
import Migration022 from "./Migrations/022_AuthSessionLastConnectedAt.ts";
import Migration023 from "./Migrations/023_ProjectionThreadShellSummary.ts";
import Migration024 from "./Migrations/024_BackfillProjectionThreadShellSummary.ts";
import Migration025 from "./Migrations/025_CleanupInvalidProjectionPendingApprovals.ts";
import Migration026 from "./Migrations/026_CanonicalizeModelSelectionOptions.ts";
import Migration027 from "./Migrations/027_ProviderSessionRuntimeInstanceId.ts";
import Migration028 from "./Migrations/028_ProjectionThreadSessionInstanceId.ts";
import Migration029 from "./Migrations/029_ProjectionThreadDetailOrderingIndexes.ts";
import Migration030 from "./Migrations/030_ProjectionThreadShellArchiveIndexes.ts";
import Migration031 from "./Migrations/031_AuthAuthorizationScopes.ts";
import Migration032 from "./Migrations/032_AuthPairingProofKeyThumbprint.ts";
import Migration033 from "./Migrations/033_ProjectionThreadsSettled.ts";
import Migration034 from "./Migrations/034_ProjectionThreadsSnoozed.ts";
import Migration035 from "./Migrations/035_ProjectionThreadTitleRegeneration.ts";
import Migration036 from "./Migrations/036_ProjectionThreadsPinned.ts";
import Migration037 from "./Migrations/037_ProjectionTurnsKeysetIndex.ts";
import Migration038 from "./Migrations/038_ProjectionThreadsPinOrderKey.ts";
import Migration039 from "./Migrations/039_ProjectionProjectsDefaultThreadEnvMode.ts";
import Migration040 from "./Migrations/040_ProjectionProjectFaviconPath.ts";
import Migration041 from "./Migrations/041_AuthSessionClientConnection.ts";
import Migration042 from "./Migrations/042_ProjectionThreadLinkedPullRequest.ts";
import Migration043 from "./Migrations/043_ProjectionThreadsUnsettledAt.ts";
import Migration044 from "./Migrations/044_ClearAutomaticProjectModelDefaults.ts";
import Migration045 from "./Migrations/045_ProjectionProjectsAutoPull.ts";
import Migration046 from "./Migrations/046_RepairAutomaticSettlementTimestamps.ts";
import Migration047 from "./Migrations/047_ProjectionProjectIcon.ts";
import Migration048 from "./Migrations/048_ProjectionThreadBranchPullRequest.ts";
import Migration049 from "./Migrations/049_ProjectionThreadsActiveOrderKey.ts";
import Migration050 from "./Migrations/050_ProjectionThreadPullRequests.ts";
import Migration051 from "./Migrations/051_ProjectionThreadMessageContext.ts";
import Migration052 from "./Migrations/052_ProjectionThreadTitleState.ts";
import Migration053 from "./Migrations/053_PullRequestFilesViewed.ts";
import Migration054 from "./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts";
import Migration055 from "./Migrations/055_OrchestrationV2.ts";
import Migration056 from "./Migrations/056_RemoveRedundantProjectionIndexes.ts";
import Migration057 from "./Migrations/057_ScheduledTaskWebhooks.ts";
import Migration058 from "./Migrations/058_WebhookRelayDeliveries.ts";
import Migration059 from "./Migrations/059_McpAppModelContext.ts";
import Migration060 from "./Migrations/060_ThreadSnapshotWindowIndexes.ts";
import Migration061 from "./Migrations/061_PullRequestReviewGuides.ts";
import Migration062 from "./Migrations/062_ThreadFailureLookupIndex.ts";
import Migration063 from "./Migrations/063_DropUnusedV1Projections.ts";
import Migration064 from "./Migrations/064_CanonicalizeThreadPullRequestLinks.ts";
import Migration065 from "./Migrations/065_CodexUsageNativeTurnIndex.ts";
import Migration066 from "./Migrations/066_RepairClientSettlementTimestamps.ts";
import Migration067 from "./Migrations/067_WebhookDedupe.ts";
import Migration068 from "./Migrations/068_ShellStopRequestIndex.ts";
import Migration069 from "./Migrations/069_ThreadMessageSearch.ts";
import Migration070 from "./Migrations/070_PeerLinks.ts";
import Migration071 from "./Migrations/071_PeerLinkFence.ts";
import Migration072 from "./Migrations/072_WaitingLinkRequestIndex.ts";
import Migration073 from "./Migrations/073_ActiveTurnItemIndexes.ts";
import Migration074 from "./Migrations/074_ExcludeAttachmentPlaceholdersFromSearch.ts";
import Migration075 from "./Migrations/075_SubagentDeliveryState.ts";
import Migration076 from "./Migrations/076_ProjectionProjectsPinArchive.ts";
import Migration077 from "./Migrations/077_RepairBooleanSettledOverride.ts";
import Migration078 from "./Migrations/078_DropOrchestrationEventCorrelationIndex.ts";
import Migration079 from "./Migrations/079_DelegatedRecoveryIndexes.ts";
import Migration080 from "./Migrations/080_ScheduledTaskThreadMode.ts";
import Migration103 from "./Migrations/103_ProjectionMessageSearchText.ts";
import Migration104 from "./Migrations/104_TurnItemConversationIndex.ts";
import Migration105 from "./Migrations/105_CommandReadIndexes.ts";
import Migration106 from "./Migrations/106_LastExecutedRunIndex.ts";
import Migration107 from "./Migrations/107_TurnItemCounts.ts";
import Migration108 from "./Migrations/108_QueuedTurnInputIndex.ts";
import Migration109 from "./Migrations/109_ProjectionProjectsCustomTitle.ts";
import Migration110 from "./Migrations/110_TurnItemTypeStatusIndex.ts";
import Migration111 from "./Migrations/111_ShellThreadReadIndexes.ts";
import Migration112 from "./Migrations/112_AuthConnectDevices.ts";
import Migration113 from "./Migrations/113_AuthConnectDeniedRequests.ts";
import Migration114 from "./Migrations/114_QueuedTurnInputIndexJsonValid.ts";
import Migration115 from "./Migrations/115_ProviderTurnAttemptIndex.ts";
import Migration116 from "./Migrations/116_TurnItemMessageOrdinalIndex.ts";
import Migration117 from "./Migrations/117_TurnItemInlineWorkOutput.ts";
import Migration118 from "./Migrations/118_RepairStaleTitleRegeneration.ts";
import Migration119 from "./Migrations/119_IssueTrackerBindings.ts";
import Migration120 from "./Migrations/120_ActiveShellIndexIndexes.ts";
import Migration121 from "./Migrations/121_BackgroundRecoveryIndexes.ts";
import Migration122 from "./Migrations/122_TurnStartReadIndexes.ts";
import Migration123 from "./Migrations/123_DelegatedTaskReadIndexes.ts";
import Migration124 from "./Migrations/124_ThreadItemCounts.ts";
import Migration125 from "./Migrations/125_InferenceDiagnostics.ts";
import Migration081 from "./Migrations/081_InferenceRequests.ts";
import Migration082 from "./Migrations/082_InferenceRequestRouting.ts";
import Migration126 from "./Migrations/126_IssueTrackerAdditionalScopes.ts";
import Migration127 from "./Migrations/127_ProjectionProjectsTrackedFolders.ts";
import Migration128 from "./Migrations/128_TaskFolders.ts";
import Migration129 from "./Migrations/129_WorktreePathKeyIndex.ts";
import Migration130 from "./Migrations/130_DeferredSlashCommandIndex.ts";
import Migration132 from "./Migrations/132_IssueTrackerAccounts.ts";
import Migration133 from "./Migrations/133_Workflows.ts";
import Migration134 from "./Migrations/134_SupersededRunAttemptIndex.ts";
import Migration135 from "./Migrations/135_LayoutCommandApprovals.ts";
import Migration136 from "./Migrations/136_WorkflowSkippedRuns.ts";
import Migration137 from "./Migrations/137_WorkflowRunIndexes.ts";
import Migration138 from "./Migrations/138_WorkflowRunTags.ts";
import Migration139 from "./Migrations/139_AgentFeedback.ts";
import Migration140 from "./Migrations/140_ForkHistoryMembership.ts";
import Migration141 from "./Migrations/141_WorkflowMailSender.ts";
import Migration142 from "./Migrations/142_WorkflowPools.ts";
import Migration143 from "./Migrations/143_WorkflowRunSubject.ts";
import Migration144 from "./Migrations/144_PullRequestThreadIndex.ts";
import Migration145 from "./Migrations/145_WorkflowRunTagIndex.ts";
import Migration146 from "./Migrations/146_ScheduledTaskPendingOutcome.ts";
import Migration147 from "./Migrations/147_ScheduledTaskUsageLimitRetry.ts";
import Migration148 from "./Migrations/148_ScheduledTaskUsageLimitOwnership.ts";
import Migration149 from "./Migrations/149_ScheduledTaskOutcomeScheduleStamp.ts";
import Migration150 from "./Migrations/150_ScheduledTaskConsumedUsageLimits.ts";
import Migration151 from "./Migrations/151_PendingSettleScripts.ts";
import Migration152 from "./Migrations/152_ScheduledRunPromptIndex.ts";
import Migration153 from "./Migrations/153_RunRestartContinuationIndex.ts";
import Migration154 from "./Migrations/154_StripStoredToolOutputImageBytes.ts";
import Migration155 from "./Migrations/155_ActiveThreadGroupIndex.ts";
import Migration156 from "./Migrations/156_ThreadMessageCjkSearch.ts";
import Migration157 from "./Migrations/157_ActiveShellIndexDelegatedFrom.ts";
import Migration158 from "./Migrations/158_LiveWindowReadIndexes.ts";
import Migration159 from "./Migrations/159_RebuildAdoptedMessageSearch.ts";
import Migration160 from "./Migrations/160_ScheduledTaskGateScript.ts";
import Migration161 from "./Migrations/161_ProviderThreadNativeIdIndex.ts";
import Migration162 from "./Migrations/162_RemoteDelegatedTaskIndex.ts";
import Migration163 from "./Migrations/163_RemoteResultIndex.ts";
import Migration164 from "./Migrations/164_DeletedThreadWorktreeIndex.ts";
import Migration165 from "./Migrations/165_LegacyCommandReceiptsIndex.ts";
import Migration166 from "./Migrations/166_LiveRunForkIndex.ts";
import Migration167 from "./Migrations/167_PendingMergeBackTransferIndex.ts";
import Migration168 from "./Migrations/168_ProviderTurnUsageIndex.ts";
import Migration169 from "./Migrations/169_WebhookTaskDueIndex.ts";
import Migration170 from "./Migrations/170_TaskFolderBaseBranch.ts";
import Migration171 from "./Migrations/171_WorkflowStepThreadIndexes.ts";
import Migration172 from "./Migrations/172_WorkflowRunResultPreviews.ts";
import Migration173 from "./Migrations/173_WorkflowStepThreadIndex.ts";
import Migration174 from "./Migrations/174_WorkflowRunsByWorkflowIndex.ts";
import Migration175 from "./Migrations/175_WorkflowExpiryIndexes.ts";
import Migration176 from "./Migrations/176_WorkflowRunningStepIndex.ts";
import Migration177 from "./Migrations/177_WorkflowRunsParentWaitIndex.ts";
import Migration178 from "./Migrations/178_RefreshReadableMessageSearch.ts";
import Migration179 from "./Migrations/179_RefreshRareHanSearch.ts";
import Migration180 from "./Migrations/180_ProviderAutoUpdateReleases.ts";
import Migration181 from "./Migrations/181_CleanMessageSearchIndex.ts";
import Migration186 from "./Migrations/186_DropUnusedNodeAndTurnItemIndexes.ts";
import Migration187 from "./Migrations/187_EffectClaimIndex.ts";
import Migration188 from "./Migrations/188_TurnItemUserMessageRunIndex.ts";
import Migration189 from "./Migrations/189_RunUpdatedEventIndex.ts";
import Migration190 from "./Migrations/190_ScheduledTaskSendMode.ts";
import Migration191 from "./Migrations/191_WorkflowStepMessage.ts";
import Migration192 from "./Migrations/192_TurnItemFoldPlanningIndexes.ts";
import Migration193 from "./Migrations/193_TimelineHistoryReadIndexes.ts";
import Migration194 from "./Migrations/194_ScheduledTaskCreatedFrom.ts";
import Migration195 from "./Migrations/195_DeletedThreadCleanupClaims.ts";
import Migration196 from "./Migrations/196_WorkflowOpenedRunReceipts.ts";
import Migration197 from "./Migrations/197_PeerLinkReachabilityErrors.ts";
import Migration198 from "./Migrations/198_WorkflowRunReferenceLookup.ts";
import Migration199 from "./Migrations/199_FewerEventIndexWrites.ts";
import Migration200 from "./Migrations/200_ResumingMessageIndex.ts";
import Migration201 from "./Migrations/201_RunningNativeSubagentIndex.ts";
import Migration202 from "./Migrations/202_RefreshMultilineInlineCodeSearchText.ts";
import Migration203 from "./Migrations/203_SharedSessionSubagentIndexes.ts";
import Migration204 from "./Migrations/204_SubagentThreadIndex.ts";
import Migration205 from "./Migrations/205_RunInstanceExecutionOrder.ts";
import Migration206 from "./Migrations/206_LaunchNotices.ts";
import Migration207 from "./Migrations/207_FewerTurnItemIndexes.ts";
import Migration208 from "./Migrations/208_ProgressWrites.ts";

const migrationEntries = [
  [1, "OrchestrationEvents", Migration001],
  [2, "OrchestrationCommandReceipts", Migration002],
  [3, "CheckpointDiffBlobs", Migration003],
  [4, "ProviderSessionRuntime", Migration004],
  [5, "Projections", Migration005],
  [6, "ProjectionThreadSessionRuntimeModeColumns", Migration006],
  [7, "ProjectionThreadMessageAttachments", Migration007],
  [8, "ProjectionThreadActivitySequence", Migration008],
  [9, "ProviderSessionRuntimeMode", Migration009],
  [10, "ProjectionThreadsRuntimeMode", Migration010],
  [11, "OrchestrationThreadCreatedRuntimeMode", Migration011],
  [12, "ProjectionThreadsInteractionMode", Migration012],
  [13, "ProjectionThreadProposedPlans", Migration013],
  [14, "ProjectionThreadProposedPlanImplementation", Migration014],
  [15, "ProjectionTurnsSourceProposedPlan", Migration015],
  [16, "CanonicalizeModelSelections", Migration016],
  [17, "ProjectionThreadsArchivedAt", Migration017],
  [18, "ProjectionThreadsArchivedAtIndex", Migration018],
  [19, "ProjectionSnapshotLookupIndexes", Migration019],
  [20, "AuthAccessManagement", Migration020],
  [21, "AuthSessionClientMetadata", Migration021],
  [22, "AuthSessionLastConnectedAt", Migration022],
  [23, "ProjectionThreadShellSummary", Migration023],
  [24, "BackfillProjectionThreadShellSummary", Migration024],
  [25, "CleanupInvalidProjectionPendingApprovals", Migration025],
  [26, "CanonicalizeModelSelectionOptions", Migration026],
  [27, "ProviderSessionRuntimeInstanceId", Migration027],
  [28, "ProjectionThreadSessionInstanceId", Migration028],
  [29, "ProjectionThreadDetailOrderingIndexes", Migration029],
  [30, "ProjectionThreadShellArchiveIndexes", Migration030],
  [31, "AuthAuthorizationScopes", Migration031],
  [32, "AuthPairingProofKeyThumbprint", Migration032],
  [33, "ProjectionThreadsSettled", Migration033],
  [34, "ProjectionThreadsSnoozed", Migration034],
  [35, "ProjectionThreadTitleRegeneration", Migration035],
  [36, "ProjectionThreadsPinned", Migration036],
  [37, "ProjectionTurnsKeysetIndex", Migration037],
  [38, "ProjectionThreadsPinOrderKey", Migration038],
  [39, "ProjectionProjectsDefaultThreadEnvMode", Migration039],
  [40, "ProjectionProjectFaviconPath", Migration040],
  [41, "AuthSessionClientConnection", Migration041],
  [42, "ProjectionThreadLinkedPullRequest", Migration042],
  [43, "ProjectionThreadsUnsettledAt", Migration043],
  [44, "ClearAutomaticProjectModelDefaults", Migration044],
  [45, "ProjectionProjectsAutoPull", Migration045],
  [46, "RepairAutomaticSettlementTimestamps", Migration046],
  [47, "ProjectionProjectIcon", Migration047],
  [48, "ProjectionThreadBranchPullRequest", Migration048],
  [49, "ProjectionThreadsActiveOrderKey", Migration049],
  [50, "ProjectionThreadPullRequests", Migration050],
  [51, "ProjectionThreadMessageContext", Migration051],
  [52, "ProjectionThreadTitleState", Migration052],
  [53, "PullRequestFilesViewed", Migration053],
  [54, "ProjectionThreadsAutoSettleDisabledAt", Migration054],
  // Preserve this migration's schema. Future V2 schema changes need new migrations.
  [55, "OrchestrationV2", Migration055],
  [56, "RemoveRedundantProjectionIndexes", Migration056],
  [57, "ScheduledTaskWebhooks", Migration057],
  [58, "WebhookRelayDeliveries", Migration058],
  [59, "McpAppModelContext", Migration059],
  [60, "ThreadSnapshotWindowIndexes", Migration060],
  [61, "PullRequestReviewGuides", Migration061],
  [62, "ThreadFailureLookupIndex", Migration062],
  [63, "DropUnusedV1Projections", Migration063],
  [64, "CanonicalizeThreadPullRequestLinks", Migration064],
  [65, "CodexUsageNativeTurnIndex", Migration065],
  [66, "RepairClientSettlementTimestamps", Migration066],
  [67, "WebhookDedupe", Migration067],
  [68, "ShellStopRequestIndex", Migration068],
  [69, "ThreadMessageSearch", Migration069],
  [70, "PeerLinks", Migration070],
  [71, "PeerLinkFence", Migration071],
  [72, "WaitingLinkRequestIndex", Migration072],
  [73, "ActiveTurnItemIndexes", Migration073],
  [74, "ExcludeAttachmentPlaceholdersFromSearch", Migration074],
  [75, "SubagentDeliveryState", Migration075],
  [76, "ProjectionProjectsPinArchive", Migration076],
  [77, "RepairBooleanSettledOverride", Migration077],
  [78, "DropOrchestrationEventCorrelationIndex", Migration078],
  [79, "DelegatedRecoveryIndexes", Migration079],
  [80, "ScheduledTaskThreadMode", Migration080],
  // Existing fork databases have already recorded these two IDs.
  [81, "InferenceRequests", Migration081],
  [82, "InferenceRequestRouting", Migration082],
  [103, "ProjectionMessageSearchText", Migration103],
  [104, "TurnItemConversationIndex", Migration104],
  [105, "CommandReadIndexes", Migration105],
  [106, "LastExecutedRunIndex", Migration106],
  [107, "TurnItemCounts", Migration107],
  [108, "QueuedTurnInputIndex", Migration108],
  [109, "ProjectionProjectsCustomTitle", Migration109],
  [110, "TurnItemTypeStatusIndex", Migration110],
  [111, "ShellThreadReadIndexes", Migration111],
  [112, "AuthConnectDevices", Migration112],
  [113, "AuthConnectDeniedRequests", Migration113],
  [114, "QueuedTurnInputIndexJsonValid", Migration114],
  [115, "ProviderTurnAttemptIndex", Migration115],
  [116, "TurnItemMessageOrdinalIndex", Migration116],
  [117, "TurnItemInlineWorkOutput", Migration117],
  [118, "RepairStaleTitleRegeneration", Migration118],
  [119, "IssueTrackerBindings", Migration119],
  [120, "ActiveShellIndexIndexes", Migration120],
  [121, "BackgroundRecoveryIndexes", Migration121],
  [122, "TurnStartReadIndexes", Migration122],
  [123, "DelegatedTaskReadIndexes", Migration123],
  [124, "ThreadItemCounts", Migration124],
  [125, "InferenceDiagnostics", Migration125],
  // Upstream numbers these 103-115; the fork already used those IDs, so the files are renumbered to match.
  [126, "IssueTrackerAdditionalScopes", Migration126],
  [127, "ProjectionProjectsTrackedFolders", Migration127],
  [128, "TaskFolders", Migration128],
  [129, "WorktreePathKeyIndex", Migration129],
  [130, "DeferredSlashCommandIndex", Migration130],
  [132, "IssueTrackerAccounts", Migration132],
  [133, "Workflows", Migration133],
  [134, "SupersededRunAttemptIndex", Migration134],
  [135, "LayoutCommandApprovals", Migration135],
  [136, "WorkflowSkippedRuns", Migration136],
  [137, "WorkflowRunIndexes", Migration137],
  [138, "WorkflowRunTags", Migration138],
  // Upstream numbers these 108 and 116-119; databases it wrote already hold their schema.
  [139, "AgentFeedback", Migration139],
  [140, "ForkHistoryMembership", Migration140],
  [141, "WorkflowMailSender", Migration141],
  [142, "WorkflowPools", Migration142],
  [143, "WorkflowRunSubject", Migration143],
  [144, "PullRequestThreadIndex", Migration144],
  [145, "WorkflowRunTagIndex", Migration145],
  [146, "ScheduledTaskPendingOutcome", Migration146],
  [147, "ScheduledTaskUsageLimitRetry", Migration147],
  [148, "ScheduledTaskUsageLimitOwnership", Migration148],
  [149, "ScheduledTaskOutcomeScheduleStamp", Migration149],
  [150, "ScheduledTaskConsumedUsageLimits", Migration150],
  [151, "PendingSettleScripts", Migration151],
  [152, "ScheduledRunPromptIndex", Migration152],
  [153, "RunRestartContinuationIndex", Migration153],
  [154, "StripStoredToolOutputImageBytes", Migration154],
  [155, "ActiveThreadGroupIndex", Migration155],
  [156, "ThreadMessageCjkSearch", Migration156],
  [157, "ActiveShellIndexDelegatedFrom", Migration157],
  [158, "LiveWindowReadIndexes", Migration158],
  [159, "RebuildAdoptedMessageSearch", Migration159],
  [160, "ScheduledTaskGateScript", Migration160],
  [161, "ProviderThreadNativeIdIndex", Migration161],
  [162, "RemoteDelegatedTaskIndex", Migration162],
  [163, "RemoteResultIndex", Migration163],
  [164, "DeletedThreadWorktreeIndex", Migration164],
  [165, "LegacyCommandReceiptsIndex", Migration165],
  [166, "LiveRunForkIndex", Migration166],
  [167, "PendingMergeBackTransferIndex", Migration167],
  [168, "ProviderTurnUsageIndex", Migration168],
  [169, "WebhookTaskDueIndex", Migration169],
  [170, "TaskFolderBaseBranch", Migration170],
  [171, "WorkflowStepThreadIndexes", Migration171],
  [172, "WorkflowRunResultPreviews", Migration172],
  [173, "WorkflowStepThreadIndex", Migration173],
  [174, "WorkflowRunsByWorkflowIndex", Migration174],
  [175, "WorkflowExpiryIndexes", Migration175],
  [176, "WorkflowRunningStepIndex", Migration176],
  [177, "WorkflowRunsParentWaitIndex", Migration177],
  // Stands for upstream's 134, 180 and 181, which each rebuild or rewrite the search index.
  [178, "RefreshReadableMessageSearch", Migration178],
  [179, "RefreshRareHanSearch", Migration179],
  [180, "ProviderAutoUpdateReleases", Migration180],
  [181, "CleanMessageSearchIndex", Migration181],
  // Never fill 182-185: a database past 189 would skip them and refuse to start.
  [186, "DropUnusedNodeAndTurnItemIndexes", Migration186],
  [187, "EffectClaimIndex", Migration187],
  [188, "TurnItemUserMessageRunIndex", Migration188],
  [189, "RunUpdatedEventIndex", Migration189],
  [190, "ScheduledTaskSendMode", Migration190],
  [191, "WorkflowStepMessage", Migration191],
  [192, "TurnItemFoldPlanningIndexes", Migration192],
  [193, "TimelineHistoryReadIndexes", Migration193],
  [194, "ScheduledTaskCreatedFrom", Migration194],
  [195, "DeletedThreadCleanupClaims", Migration195],
  [196, "WorkflowOpenedRunReceipts", Migration196],
  [197, "PeerLinkReachabilityErrors", Migration197],
  [198, "WorkflowRunReferenceLookup", Migration198],
  [199, "FewerEventIndexWrites", Migration199],
  [200, "ResumingMessageIndex", Migration200],
  [201, "RunningNativeSubagentIndex", Migration201],
  [202, "RefreshMultilineInlineCodeSearchText", Migration202],
  [203, "SharedSessionSubagentIndexes", Migration203],
  [204, "SubagentThreadIndex", Migration204],
  [205, "RunInstanceExecutionOrder", Migration205],
  [206, "LaunchNotices", Migration206],
  [207, "FewerTurnItemIndexes", Migration207],
  [208, "ProgressWrites", Migration208],
] as const;

export const migrationManifest = migrationEntries.map(([id, name]) => [id, name] as const);

// Each of these scans or rewrites every turn item, event, or message: upstream measured 38s for one
// on a 10 GB database while the rest took milliseconds. Startup screens warn before these, so tag
// new ones. The numbers are the fork's, which differ from upstream's past 80.
const LONG_MIGRATION_IDS: ReadonlySet<number> = new Set([
  60, 62, 64, 66, 68, 69, 72, 73, 103, 104, 107, 108, 110, 114, 116, 117, 121, 154, 156, 159, 168,
  188, 189, 192, 193, 199, 200,
]);

// FewerEventIndexWrites, the newest migration that reads every event. Reading ahead built
// RunUpdatedEventIndex and TurnItemUserMessageRunIndex over ten times faster on a cold 2.5 GB
// database. Move this to a newer migration that reads as much.
const PREFETCHED_MIGRATION_ID = 199;

// TimelineHistoryReadIndexes, the newest migration that can outlast the fixed 30-minute deadline of older
// service launchers on a large database. Under one, a remote update refuses a large database with it
// pending. Move this to a newer migration that rebuilds indexes over every turn item, event, or message.
// RebuildAdoptedMessageSearch does so only in a database upstream wrote, which opens here by adoption.
export const LATEST_DEADLINE_BREAKING_MIGRATION_ID = 193;

// Node accounts for the process's cgroup limit. Leave room for the WAL and other allocations.
export const migrationPrefetchBytes = (availableBytes: number) => Math.floor(availableBytes * 0.75);

// SQLite skips overflow pages during index builds, defeating filesystem read-ahead.
// Closing another descriptor here would drop SQLite's POSIX locks. Only a child opens the file.
const migrationPrefetch = Effect.fn("migrationPrefetch")(
  function* () {
    const platform = yield* HostProcess.Platform;
    if (platform !== "darwin" && platform !== "linux") return;
    const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    if (Option.isNone(spawner)) return;
    const sql = yield* SqlClient.SqlClient;
    const [db] = yield* sql<{ file: string; bytes: number }>`
      SELECT file, page_count * page_size AS bytes
      FROM pragma_database_list, pragma_page_count, pragma_page_size
      WHERE name = 'main'
    `;
    const MiB = 1024 * 1024;
    if (!db?.file || db.bytes < 128 * MiB) return;
    const readCommand = (skip: number, count: number) =>
      ChildProcess.make(
        "/bin/dd",
        [`if=${db.file}`, "of=/dev/null", `bs=${MiB}`, `skip=${skip}`, `count=${count}`],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          ...(platform === "linux" ? { forceKillAfter: "2 seconds" } : {}),
        },
      );

    if (platform === "darwin") {
      const totalMemory = yield* HostProcess.TotalMemoryBytes;
      yield* spawner.value.spawn(readCommand(0, Math.floor(totalMemory() / 2 / MiB)));
      return;
    }

    const available = yield* HostProcess.AvailableMemoryBytes;
    const count = Math.min(
      Math.ceil(db.bytes / (4 * MiB)),
      Math.floor(migrationPrefetchBytes(available()) / (4 * MiB)),
    );
    if (count < 1) return;
    // exitCode scopes each child to its read so a failure stops the other readers before migrations run.
    const read = Effect.fn("Migrations.readRange")(function* (skip: number) {
      const code = yield* spawner.value.exitCode(readCommand(skip, count));
      if (code !== 0) return yield* Effect.fail(code);
    });
    return Effect.forEach([0, count, 2 * count, 3 * count], read, {
      concurrency: "unbounded",
      discard: true,
    }).pipe(Effect.ignore);
  },
  Effect.catch(() => Effect.undefined),
);

const makeMigrationLoader = (throughId?: number) =>
  Migrator.fromRecord(
    Object.fromEntries(
      migrationEntries
        .filter(([id]) => throughId === undefined || id <= throughId)
        .map(([id, name, migration]) => [`${id}_${name}`, migration]),
    ),
  );

const readLedger = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const tables = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  if (tables.length === 0) return [];
  const rows = yield* sql<{
    readonly migration_id: number;
    readonly name: string;
  }>`SELECT migration_id, name FROM effect_sql_migrations`;
  return rows.map((row) => ({ id: row.migration_id, name: row.name }));
});

// Migrators skip ids up to the highest recorded; reject collisions that would skip V2 schema.
const assertV2MigrationsCanRun = Effect.fn("assertV2MigrationsCanRun")(function* (
  history: ReadonlyArray<MigrationRow>,
  throughId?: number,
) {
  const problem = startupMigrationHistoryProblem(history, throughId);
  if (problem === undefined) return;
  if (problem._tag === "UnexpectedPreview") {
    return yield* new Migrator.MigrationError({
      kind: "BadState",
      message: "Cannot upgrade V2 preview with unexpected later migrations.",
    });
  }
  if (problem._tag === "UnknownMigrations") {
    const unknown = problem.unknown.map(({ id, name }) => `${id}_${name}`).join(", ");
    return yield* new Migrator.MigrationError({
      kind: "BadState",
      message: `This ${APP_NAME} build does not know database migrations ${unknown}. Another build recorded them at ids this build has no migration for. Start the build that wrote the database, or report this migration history so an upgrade path can be added.`,
    });
  }
  if (problem._tag === "NewerMigrations") {
    const newer = problem.newer.map(({ id, name }) => `${id}_${name}`).join(", ");
    return yield* new Migrator.MigrationError({
      kind: "BadState",
      message: `This ${APP_NAME} build does not support database migrations ${newer}. Its latest migration is ${problem.head}. Start the build that wrote the database or update to a release that includes these migrations.`,
    });
  }
  const { history: recorded, skipped } = problem;
  const latestRecordedId = Math.max(0, ...recorded.map((row) => row.id));
  const unknown = unknownMigrations(recorded, migrationManifest);
  // Name the cause first: unknown migrations with a higher id make every later V2 migration look skipped.
  const unknownNote =
    unknown.length === 0
      ? ""
      : `This database records migrations this build does not know: ${unknown.map((row) => `${row.id}_${row.name}`).join(", ")}. They may have been recorded by a different build: an older or newer one, another fork, or an upstream T3 Code release. `;
  return yield* new Migrator.MigrationError({
    kind: "BadState",
    message: `${unknownNote}This database's migration history would skip required schema migrations: ${skipped.join(", ")}. The migrator skips every id up to the highest recorded id (${latestRecordedId}), regardless of name. ${unknown.length === 0 ? "It was probably written by a different build. " : ""}Start the build that wrote it, or report this migration history so an upgrade path can be added.`,
  });
});

// Renumbers an upstream T3 Code ledger and runs what it lacks in one transaction: a renumbered
// ledger with those gaps would fail the V2 check on every later start.
const adoptUpstreamMigrationHistory = Effect.fn("adoptUpstreamMigrationHistory")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  const adoption = sql.withTransaction(
    Effect.gen(function* () {
      const executed: Array<readonly [id: number, name: string]> = [];
      const plan = planUpstreamAdoption(yield* readLedger, migrationManifest);
      if (plan === undefined) return executed;
      yield* Effect.log("Adopting an upstream T3 Code migration history").pipe(
        Effect.annotateLogs({
          renumbered: plan.renumbered.map((row) => `${row.recordedId}->${row.id}_${row.name}`),
        }),
      );
      for (const id of plan.upstreamOnlyIds) {
        yield* sql`DELETE FROM effect_sql_migrations WHERE migration_id = ${id}`;
      }
      // Park the rows on negative ids first so that no renumbering collides.
      yield* sql`UPDATE effect_sql_migrations SET migration_id = -migration_id WHERE migration_id > ${LAST_SHARED_MIGRATION_ID}`;
      for (const { recordedId, id } of plan.renumbered) {
        yield* sql`UPDATE effect_sql_migrations SET migration_id = ${id} WHERE migration_id = ${-recordedId}`;
      }
      const missingIds = new Set(plan.missing.map((row) => row.id));
      for (const [id, name, migration] of migrationEntries) {
        if (!missingIds.has(id)) continue;
        const step = {
          current: executed.length + 1,
          total: missingIds.size,
          ...(LONG_MIGRATION_IDS.has(id) ? { long: true } : {}),
        };
        if (Option.isSome(progress)) yield* Ref.set(progress.value.current, step);
        yield* Effect.log(formatDatabaseMigrationProgress(step)).pipe(
          Effect.annotateLogs({
            migration: `${id}_${name}`,
            progress: `${step.current} of ${step.total}`,
          }),
        );
        yield* Effect.mapError(
          migration,
          (cause) =>
            new Migrator.MigrationError({
              cause,
              kind: "Failed",
              message: `Migration "${id}_${name}" failed`,
            }),
        );
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (${id}, ${name})`;
        executed.push([id, name]);
      }
      return executed;
    }),
  );
  return yield* adoption.pipe(
    Effect.ensuring(Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void),
  );
});

const latestMigrationId = Math.max(...migrationEntries.map(([id]) => id));
export const BUILD_MIGRATION_HEAD = latestMigrationId;

// Mirrors the Migrator, which runs only ids above the highest recorded, plus the V2-preview
// reconciliation and upstream adoption.
const hasPendingHistory = (recorded: ReadonlyArray<MigrationRow>) =>
  Math.max(0, ...recorded.map((row) => row.id)) < latestMigrationId ||
  recorded.some((row) => row.name === "OrchestrationV2" && (row.id === 53 || row.id === 54)) ||
  planUpstreamAdoption(recorded, migrationManifest) !== undefined;

export const hasPendingMigrations = Effect.fn("hasPendingMigrations")(function* () {
  return hasPendingHistory(yield* readLedger);
});

/** Refuses a history startup cannot run on, writing nothing. Returns whether migrations are pending. */
export const checkMigrations = Effect.fn("checkMigrations")(function* () {
  const history = yield* readLedger;
  yield* assertV2MigrationsCanRun(history);
  return hasPendingHistory(history);
});

export const isDatabaseBusy = (cause: unknown) =>
  SqlError.isSqlError(cause) && cause.reason._tag === "LockTimeoutError";

// Closing a writer can checkpoint a WAL left by a crashed server, even without a single write.
export const checkDatabaseFile = Effect.fn("checkDatabaseFile")(function* (
  filename: string,
  options?: { readonly writerWorker: boolean },
) {
  yield* checkMigrations().pipe(
    Effect.provide(NodeSqliteClient.layer({ ...options, filename, readonly: true })),
  );
});

const run = Migrator.make({});

export interface RunMigrationsOptions {
  readonly toMigrationInclusive?: number | undefined;
}

export const runMigrations = Effect.fn("runMigrations")(function* ({
  toMigrationInclusive,
}: RunMigrationsOptions = {}) {
  const progress = yield* Effect.serviceOption(DatabaseMigrationProgress.DatabaseMigrationProgress);
  // The desktop waits past its readiness budget until the finished line follows this one.
  const history = yield* readLedger;
  const hasPending = hasPendingHistory(history);
  if (hasPending) yield* Effect.log(DATABASE_MIGRATIONS_STARTED_MESSAGE);
  yield* assertV2MigrationsCanRun(history, toMigrationInclusive);
  // The reconcile takes the write lock; CLI startup must not contend with the server for a no-op.
  const previewMigrations =
    hasPending &&
    (toMigrationInclusive === undefined || toMigrationInclusive >= FIRST_V2_MIGRATION_ID)
      ? yield* reconcileV2PreviewMigration()
      : [];
  // Adoption runs migrations up to wherever upstream got, so a limited run leaves it alone.
  const adoptedMigrations =
    toMigrationInclusive === undefined && hasPending ? yield* adoptUpstreamMigrationHistory() : [];
  const sql = yield* SqlClient.SqlClient;
  const ledger = yield* sql`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
  `;
  const [latest] =
    ledger.length === 0
      ? []
      : yield* sql<{
          readonly id: number | null;
        }>`SELECT MAX(migration_id) AS id FROM effect_sql_migrations`;
  const latestRecordedId = latest?.id ?? 0;
  const pending = migrationEntries.filter(
    ([id]) =>
      id > latestRecordedId && (toMigrationInclusive === undefined || id <= toMigrationInclusive),
  );
  // One transaction per migration: an index build on a large database can take minutes, and a
  // restart then resumes after the last finished migration instead of rolling all of them back.
  const executedMigrations: Array<readonly [id: number, name: string]> = [
    ...previewMigrations,
    ...adoptedMigrations,
  ];
  yield* Effect.gen(function* () {
    const prefetch =
      latestRecordedId > 0 && pending.some(([id]) => id === PREFETCHED_MIGRATION_ID)
        ? yield* migrationPrefetch()
        : undefined;
    for (const [index, [id, name]] of pending.entries()) {
      const step = {
        current: index + 1,
        total: pending.length,
        ...(LONG_MIGRATION_IDS.has(id) || (index === 0 && prefetch) ? { long: true } : {}),
      };
      if (Option.isSome(progress)) {
        yield* Ref.set(progress.value.current, step);
      }
      if (latestRecordedId > 0) {
        yield* Effect.log(formatDatabaseMigrationProgress(step)).pipe(
          Effect.annotateLogs({
            migration: `${id}_${name}`,
            progress: `${index + 1} of ${pending.length}`,
          }),
        );
      }
      if (index === 0 && prefetch) yield* prefetch;
      executedMigrations.push(...(yield* run({ loader: makeMigrationLoader(id) })));
    }
  }).pipe(
    Effect.scoped,
    Effect.ensuring(Option.isSome(progress) ? Ref.set(progress.value.current, null) : Effect.void),
  );
  const migrations = executedMigrations.map(([id, name]) => `${id}_${name}`);
  yield* migrations.length === 0 && !hasPending
    ? Effect.logDebug("Database schema is current")
    : Effect.log(DATABASE_MIGRATIONS_FINISHED_MESSAGE).pipe(Effect.annotateLogs({ migrations }));

  const recorded = yield* sql<{
    readonly migration_id: number;
    readonly name: string;
  }>`SELECT migration_id, name FROM effect_sql_migrations`;
  const manifestNames = new Map<number, string>(migrationEntries.map(([id, name]) => [id, name]));
  const divergent = recorded.flatMap((row) => {
    const expected = manifestNames.get(row.migration_id);
    if (expected === undefined) {
      return [`${row.migration_id}:${row.name} (unknown to this build)`];
    }
    return expected === row.name
      ? []
      : [`${row.migration_id}:${row.name} (this build: ${expected})`];
  });
  if (divergent.length > 0) {
    yield* Effect.logWarning(
      "Database migration history diverges from this build; recorded migration ids are skipped, not reconciled by name.",
    ).pipe(Effect.annotateLogs({ divergent }));
  }
  return executedMigrations;
});
