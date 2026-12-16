type MigrationRow = { readonly id: number; readonly name: string };
type MigrationManifest = ReadonlyArray<readonly [id: number, name: string]>;

// Upstream T3 Code and this fork number migrations identically through this id.
export const LAST_SHARED_MIGRATION_ID = 80;

// This fork has no corresponding migrations. Their effects can stay in the database.
// Adopted databases keep 121's `agent_feedback.error_code` and index and 122's receipts table.
// Port any of them under a new id only idempotently (`IF NOT EXISTS`, `pragma_table_info`
// before `ADD COLUMN`), or startup fails with a duplicate column on those databases.
const upstreamOnlyMigrations = new Map<number, string>([
  [120, "PeerLinkReachabilityErrors"],
  [121, "AgentFeedbackErrorCode"],
  [122, "WorkflowOpenedRunReceipts"],
  // Only indexes on workflow_run_references for a key/url lookup this fork has no query for.
  [125, "WorkflowRunReferenceLookup"],
]);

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
    if (id === undefined || id <= LAST_SHARED_MIGRATION_ID || id === row.id) return undefined;
    renumbered.push({ recordedId: row.id, id, name: row.name });
  }
  if (renumbered.length === 0) return undefined;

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
