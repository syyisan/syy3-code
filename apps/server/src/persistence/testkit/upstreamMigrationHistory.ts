/** What upstream T3 Code 0.1.13 records after id 80, the last id it numbers like this fork. */
export const upstreamHistoryTail: ReadonlyArray<readonly [id: number, name: string]> = [
  [81, "ProjectionMessageSearchText"],
  [82, "TurnItemConversationIndex"],
  [83, "CommandReadIndexes"],
  [84, "LastExecutedRunIndex"],
  [85, "TurnItemCounts"],
  [86, "QueuedTurnInputIndex"],
  [87, "ProjectionProjectsCustomTitle"],
  [88, "TurnItemTypeStatusIndex"],
  [89, "ShellThreadReadIndexes"],
  [90, "AuthConnectDevices"],
  [91, "AuthConnectDeniedRequests"],
  [92, "QueuedTurnInputIndexJsonValid"],
  [93, "ProviderTurnAttemptIndex"],
  [94, "TurnItemMessageOrdinalIndex"],
  [95, "TurnItemInlineWorkOutput"],
  [96, "RepairStaleTitleRegeneration"],
  [97, "IssueTrackerBindings"],
  [98, "ActiveShellIndexIndexes"],
  [99, "BackgroundRecoveryIndexes"],
  [100, "TurnStartReadIndexes"],
  [101, "DelegatedTaskReadIndexes"],
  [102, "ThreadItemCounts"],
  [103, "IssueTrackerAdditionalScopes"],
  [104, "ProjectionProjectsTrackedFolders"],
  [105, "TaskFolders"],
  [106, "WorktreePathKeyIndex"],
  [107, "DeferredSlashCommandIndex"],
  [108, "AgentFeedback"],
  [109, "IssueTrackerAccounts"],
  [110, "Workflows"],
  [111, "SupersededRunAttemptIndex"],
  [112, "LayoutCommandApprovals"],
  [113, "WorkflowSkippedRuns"],
  [114, "WorkflowRunIndexes"],
  [115, "WorkflowRunTags"],
  [116, "ForkHistoryMembership"],
  [117, "WorkflowMailSender"],
  [118, "WorkflowPools"],
  [119, "WorkflowRunSubject"],
];

// Upstream migrations after 0.1.13 through the two index migrations ported to this fork.
export const upstreamThrough124Tail = [
  ...upstreamHistoryTail,
  [120, "PeerLinkReachabilityErrors"],
  [121, "AgentFeedbackErrorCode"],
  [122, "WorkflowOpenedRunReceipts"],
  [123, "WorkflowRunTagIndex"],
  [124, "PullRequestThreadIndex"],
] as const;

// Upstream through the migration that added the scheduled task pending-outcome columns.
export const upstreamThrough126Tail = [
  ...upstreamThrough124Tail,
  [125, "WorkflowRunReferenceLookup"],
  [126, "ScheduledTaskPendingOutcome"],
] as const;

// Upstream through the two run-lookup index migrations ported to this fork as 152 and 153.
export const upstreamThrough128Tail = [
  ...upstreamThrough126Tail,
  [127, "ScheduledRunPromptIndex"],
  [128, "RunRestartContinuationIndex"],
] as const;
