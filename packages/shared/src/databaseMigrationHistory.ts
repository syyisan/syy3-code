export const migrationManifest = [
  [1, "OrchestrationEvents"],
  [2, "OrchestrationCommandReceipts"],
  [3, "CheckpointDiffBlobs"],
  [4, "ProviderSessionRuntime"],
  [5, "Projections"],
  [6, "ProjectionThreadSessionRuntimeModeColumns"],
  [7, "ProjectionThreadMessageAttachments"],
  [8, "ProjectionThreadActivitySequence"],
  [9, "ProviderSessionRuntimeMode"],
  [10, "ProjectionThreadsRuntimeMode"],
  [11, "OrchestrationThreadCreatedRuntimeMode"],
  [12, "ProjectionThreadsInteractionMode"],
  [13, "ProjectionThreadProposedPlans"],
  [14, "ProjectionThreadProposedPlanImplementation"],
  [15, "ProjectionTurnsSourceProposedPlan"],
  [16, "CanonicalizeModelSelections"],
  [17, "ProjectionThreadsArchivedAt"],
  [18, "ProjectionThreadsArchivedAtIndex"],
  [19, "ProjectionSnapshotLookupIndexes"],
  [20, "AuthAccessManagement"],
  [21, "AuthSessionClientMetadata"],
  [22, "AuthSessionLastConnectedAt"],
  [23, "ProjectionThreadShellSummary"],
  [24, "BackfillProjectionThreadShellSummary"],
  [25, "CleanupInvalidProjectionPendingApprovals"],
  [26, "CanonicalizeModelSelectionOptions"],
  [27, "ProviderSessionRuntimeInstanceId"],
  [28, "ProjectionThreadSessionInstanceId"],
  [29, "ProjectionThreadDetailOrderingIndexes"],
  [30, "ProjectionThreadShellArchiveIndexes"],
  [31, "AuthAuthorizationScopes"],
  [32, "AuthPairingProofKeyThumbprint"],
  [33, "ProjectionThreadsSettled"],
  [34, "ProjectionThreadsSnoozed"],
  [35, "ProjectionThreadTitleRegeneration"],
  [36, "ProjectionThreadsPinned"],
  [37, "ProjectionTurnsKeysetIndex"],
  [38, "ProjectionThreadsPinOrderKey"],
  [39, "ProjectionProjectsDefaultThreadEnvMode"],
  [40, "ProjectionProjectFaviconPath"],
  [41, "AuthSessionClientConnection"],
  [42, "ProjectionThreadLinkedPullRequest"],
  [43, "ProjectionThreadsUnsettledAt"],
  [44, "ClearAutomaticProjectModelDefaults"],
  [45, "ProjectionProjectsAutoPull"],
  [46, "RepairAutomaticSettlementTimestamps"],
  [47, "ProjectionProjectIcon"],
  [48, "ProjectionThreadBranchPullRequest"],
  [49, "ProjectionThreadsActiveOrderKey"],
  [50, "ProjectionThreadPullRequests"],
  [51, "ProjectionThreadMessageContext"],
  [52, "ProjectionThreadTitleState"],
  [53, "PullRequestFilesViewed"],
  [54, "ProjectionThreadsAutoSettleDisabledAt"],
  [55, "OrchestrationV2"],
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
] as const;

export type MigrationRow = { readonly id: number; readonly name: string };
type MigrationManifest = ReadonlyArray<readonly [id: number, name: string]>;

// Upstream T3 Code and this fork number migrations identically through this id.
export const LAST_SHARED_MIGRATION_ID = 80;

// This fork has no corresponding migrations. Their columns, tables, indexes and triggers stay in an
// adopted database, so port any of them under a new id only idempotently (`IF NOT EXISTS`,
// `pragma_table_info` before `ADD COLUMN`), or startup fails on a duplicate there.
// An entry without a note only adds indexes.
const upstreamOnlyMigrations = new Map<number, string>([
  [120, "PeerLinkReachabilityErrors"],
  [121, "AgentFeedbackErrorCode"],
  [122, "WorkflowOpenedRunReceipts"],
  // Only indexes on workflow_run_references for a key/url lookup this fork has no query for.
  [125, "WorkflowRunReferenceLookup"],
  // Rebuilt the message search index without archived, deleted, delegated and workflow-step threads,
  // and added two thread triggers that keep it so. Migration 159 drops them and rebuilds the index.
  [130, "CleanMessageSearchIndex"],
  // Only drops idx_orch_command_receipts_sequence, which no query here uses.
  [132, "DropCommandReceiptSequenceIndex"],
  // Stored search_text with more of a link label's escapes undone, which migration 178 has the
  // refresh check in every database.
  [134, "RefreshLinkLabelSearchText"],
  // 136 and 137 drop or redefine indexes that no query here names with INDEXED BY.
  [136, "DropUnusedNodeAndTurnItemIndexes"],
  [137, "EffectClaimIndex"],
  [139, "TurnItemFoldPlanningIndexes"],
  [140, "LimitRecoveryWakeIndex"],
  [141, "PendingHandoffIndex"],
  [142, "ThreadWorktreeLookupIndex"],
  [143, "IssueThreadIndex"],
  // scheduled_tasks.send_mode and last_run_queued, both with defaults: tasks send as they do here.
  [144, "ScheduledTaskSendMode"],
  [145, "SubagentResultTransferIndex"],
  [146, "EffectOutboxPruneIndex"],
  // A home_widgets table nothing here reads, and a flag on the turn items that filled it.
  [148, "HomeWidgets"],
  [149, "HomeWidgetInlineWorkOutput"],
  [152, "GuestShareLookupIndex"],
  [153, "RunUpdatedEventIndex"],
  [157, "FreshContextRunIndex"],
  [160, "ProjectSettledThreadsIndex"],
  // A bucket-count table that three turn-item triggers keep, which nothing here reads.
  [161, "TimelineHistoryReadIndexes"],
  // runs.model_anchor, kept by five triggers that name
  // orchestration_v2_projection_turn_items_message_ordinal_idx: dropping that index here would
  // fail every run and turn item write in an adopted database.
  [168, "TurnPlanningIndexes"],
  [172, "PullRequestWatchCandidateIndex"],
  [174, "DeletedThreadIndex"],
  [175, "RunProviderInstanceIndex"],
  // A provider_auto_update_releases table nothing here reads.
  [177, "ProviderAutoUpdateReleases"],
  // scheduled_tasks.created_from_json, null for every task saved here.
  [178, "ScheduledTaskCreatedFrom"],
  [179, "ContextHandoffWindowIndex"],
  // Recreated 130's thread triggers. Upstream then stopped writing updatedAt into a thread's payload.
  [180, "ScopedMessageSearchThreadTriggers"],
  // Stored search_text as migration 178's refresh does here.
  [181, "RefreshEscapeSearchText"],
]);

// Upstream gave these the id they have here, so finding one in place does not tell whose ledger it is.
export const sameIdAsUpstream: ReadonlySet<number> = new Set([170]);

/** Recorded migrations this build has no name for, other than the upstream-only ones it tolerates. */
export function unknownMigrations(
  history: ReadonlyArray<MigrationRow>,
  manifest: MigrationManifest,
) {
  const names = new Set(manifest.map(([, name]) => name));
  return history.filter(
    (row) => !names.has(row.name) && upstreamOnlyMigrations.get(row.id) !== row.name,
  );
}

/** How to renumber a ledger upstream T3 Code wrote, or undefined for any other history. */
export function planUpstreamAdoption(
  history: ReadonlyArray<MigrationRow>,
  manifest: MigrationManifest,
) {
  const manifestNames = new Map(manifest);
  const manifestIds = new Map(manifest.map(([id, name]) => [name, id]));
  const shared = history.filter((row) => row.id <= LAST_SHARED_MIGRATION_ID);
  const diverged = history.filter((row) => row.id > LAST_SHARED_MIGRATION_ID);
  if (
    diverged.length === 0 ||
    shared.length !== manifest.filter(([id]) => id <= LAST_SHARED_MIGRATION_ID).length ||
    shared.some((row) => manifestNames.get(row.id) !== row.name) ||
    new Set(diverged.map((row) => row.name)).size !== diverged.length
  )
    return undefined;

  const renumbered: Array<MigrationRow & { readonly recordedId: number }> = [];
  const upstreamOnlyIds: number[] = [];
  for (const row of diverged) {
    const id = manifestIds.get(row.name);
    if (id === undefined && upstreamOnlyMigrations.get(row.id) === row.name) {
      upstreamOnlyIds.push(row.id);
      continue;
    }
    // A row already at its id here means this build, or one like it, wrote the ledger.
    if (
      id === undefined ||
      id <= LAST_SHARED_MIGRATION_ID ||
      (id === row.id && !sameIdAsUpstream.has(id))
    )
      return undefined;
    renumbered.push({ recordedId: row.id, id, name: row.name });
  }
  if (renumbered.every((row) => row.id === row.recordedId)) return undefined;

  const adoptedIds = new Set(renumbered.map((row) => row.id));
  const latestAdoptedId = Math.max(...adoptedIds);
  return {
    renumbered,
    upstreamOnlyIds,
    // The Migrator only runs ids above the highest recorded, so adoption has to run these.
    missing: manifest.flatMap(([id, name]) =>
      id > LAST_SHARED_MIGRATION_ID && id <= latestAdoptedId && !adoptedIds.has(id)
        ? [{ id, name }]
        : [],
    ),
  };
}

/** The history as startup's upstream adoption leaves it; other histories come back unchanged. */
export function adoptedUpstreamHistory(
  history: ReadonlyArray<MigrationRow>,
  manifest: MigrationManifest,
): ReadonlyArray<MigrationRow> {
  const plan = planUpstreamAdoption(history, manifest);
  if (plan === undefined) return history;
  return [
    ...history.filter((row) => row.id <= LAST_SHARED_MIGRATION_ID),
    ...plan.renumbered,
    ...plan.missing,
  ];
}

// Previews used V2 ids 53/54; preserve their schema and import progress while reserving main's ids.
export function v2PreviewId(history: ReadonlyArray<MigrationRow>): number | "invalid" | undefined {
  const later = history.filter((row) => row.id >= 53);
  const legacy = later.find(
    (row) => row.name === "OrchestrationV2" && (row.id === 53 || row.id === 54),
  );
  if (!legacy) return undefined;
  const valid = later.every(
    (row) =>
      row === legacy ||
      (legacy.id === 54 &&
        ((row.id === 53 && row.name === "PullRequestFilesViewed") ||
          (row.id === 55 && row.name === "RemoveRedundantProjectionIndexes"))),
  );
  return valid ? legacy.id : "invalid";
}

/** The history as startup's preview reconciliation leaves it, or null when startup rejects it. */
export function reconciledV2PreviewHistory(
  history: ReadonlyArray<MigrationRow>,
): ReadonlyArray<MigrationRow> | null {
  const previewId = v2PreviewId(history);
  if (previewId === undefined) return history;
  if (previewId === "invalid") return null;
  return [
    ...history.filter((row) => row.id < 53),
    { id: 53, name: "PullRequestFilesViewed" },
    { id: 54, name: "ProjectionThreadsAutoSettleDisabledAt" },
    { id: 55, name: "OrchestrationV2" },
    ...(history.some((row) => row.id === 55)
      ? [{ id: 56, name: "RemoveRedundantProjectionIndexes" }]
      : []),
  ];
}

export const FIRST_V2_MIGRATION_ID = 55;

/** V2 rows at ids this build has no migration for, so another build wrote that schema. */
export function unknownV2Migrations(history: ReadonlyArray<MigrationRow>) {
  const known = new Set<number>(migrationManifest.map(([id]) => id));
  const head = Math.max(...known);
  return history.filter(({ id }) => id >= FIRST_V2_MIGRATION_ID && id <= head && !known.has(id));
}

export function skippedV2Migrations(
  recorded: ReadonlyArray<MigrationRow>,
  throughId?: number,
): string[] {
  const latestRecordedId = Math.max(0, ...recorded.map((row) => row.id));
  const recordedNames = new Map(recorded.map((row) => [row.id, row.name]));
  return migrationManifest.flatMap(([id, name]) => {
    if (
      id < FIRST_V2_MIGRATION_ID ||
      id > latestRecordedId ||
      (throughId !== undefined && id > throughId)
    )
      return [];
    const recordedName = recordedNames.get(id);
    return recordedName === name ? [] : [`${id}_${name} (recorded: ${recordedName ?? "nothing"})`];
  });
}

export function startupMigrationHistoryProblem(
  recorded: ReadonlyArray<MigrationRow>,
  throughId?: number,
) {
  if (throughId !== undefined && throughId < FIRST_V2_MIGRATION_ID) return undefined;
  const reconciled = reconciledV2PreviewHistory(recorded);
  if (reconciled === null) return { _tag: "UnexpectedPreview" } as const;
  const history =
    throughId === undefined ? adoptedUpstreamHistory(reconciled, migrationManifest) : reconciled;
  const skipped = skippedV2Migrations(history, throughId);
  if (skipped.length > 0) return { _tag: "SkippedMigrations", history, skipped } as const;
  if (throughId !== undefined) return undefined;
  // Another build's schema is unsafe to write, even when nothing this build knows is skipped.
  const unknown = unknownV2Migrations(history);
  if (unknown.length > 0) return { _tag: "UnknownMigrations", unknown } as const;
  const head = Math.max(...migrationManifest.map(([id]) => id));
  const newer = history.filter(({ id }) => id > head);
  return newer.length === 0 ? undefined : ({ _tag: "NewerMigrations", head, newer } as const);
}
