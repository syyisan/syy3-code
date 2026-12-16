import type { OrchestrationV2Run, ThreadId, WorktreeSetupSnapshot } from "@t3tools/contracts";

export function resolveWorktreeSetupSnapshot(
  threadId: ThreadId | null,
  latest: WorktreeSetupSnapshot | null | undefined,
  held: WorktreeSetupSnapshot | null,
): WorktreeSetupSnapshot | null {
  const previous = held?.threadId === threadId ? held : null;
  // A settled null means the server has removed the setup. A pending query yields undefined.
  if (latest === null && previous?.phase === "running") return null;
  const current = latest?.threadId === threadId ? latest : null;
  if (!current) return previous;
  if (!previous) return current;
  // Older servers identify an attempt by its start time.
  const sameAttempt =
    (current.attemptId ?? current.startedAt) === (previous.attemptId ?? previous.startedAt);
  return sameAttempt && previous.sequence > current.sequence ? previous : current;
}

export function resolveVisibleWorktreeSetup(input: {
  live: WorktreeSetupSnapshot | null;
  recorded: WorktreeSetupSnapshot | null;
  runs: ReadonlyArray<Pick<OrchestrationV2Run, "startedAt">>;
  followUpSent: boolean;
}): WorktreeSetupSnapshot | null {
  const snapshot =
    input.live && (!input.recorded || input.live.sequence >= input.recorded.sequence)
      ? input.live
      : input.recorded;
  if (!snapshot) return null;
  if (snapshot.phase === "running") return snapshot;
  if (input.followUpSent) return null;
  if (snapshot.phase !== "done") return snapshot;
  if (!input.runs.some((run) => run.startedAt !== null)) return snapshot;
  return snapshot.stages.some((stage) => stage.status === "failed") ? snapshot : null;
}

export function worktreeSetupAgentStarted(snapshot: WorktreeSetupSnapshot): boolean {
  return snapshot.stages.some((stage) => stage.id === "agent" && stage.status === "done");
}
