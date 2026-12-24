/**
 * An imported thread, and so its scopes, has the same id in every data home, and homes can share a
 * repository: a ref name carries the home's environment id. Older names do not. A ready row is the
 * best evidence for one, not proof: another home may have written it since, or the row be a copy.
 * `committedBy` finds most of those.
 */
import {
  CheckpointRef,
  CheckpointScopeId,
  type OrchestrationV2Checkpoint,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { CHECKPOINT_REFS_PREFIX } from "../vcs/VcsDriver.ts";

const SCOPE_BATCH_SIZE = 200;
// A capture notes its time, then waits for the folder and for Git. Refusing a good snapshot is
// worse than missing one replaced this soon after, so this is far longer than those waits.
const COMMIT_DELAY_ALLOWANCE_MS = 60 * 60 * 1000;

export class CheckpointRefs extends Context.Service<
  CheckpointRefs,
  {
    /** Every ref this home names for a scope is below this. */
    readonly scopePrefix: (scopeId: CheckpointScopeId) => Effect.Effect<string>;
    /** The scope's prefix in versions that did not name the home. Other homes may use it too. */
    readonly legacyScopePrefix: (scopeId: CheckpointScopeId) => Effect.Effect<string>;
    readonly forOrdinal: (input: {
      readonly scopeId: CheckpointScopeId;
      readonly ordinalWithinScope: number;
    }) => Effect.Effect<CheckpointRef>;
    /** The ref of a ready checkpoint recorded here, whatever version named it. */
    readonly recorded: (input: {
      readonly scopeId: CheckpointScopeId;
      readonly ordinalWithinScope: number;
    }) => Effect.Effect<CheckpointRef | undefined, SqlError.SqlError>;
    /** The old-name refs that this database's ready checkpoints record, by scope. */
    readonly recordedLegacy: (
      scopeIds: ReadonlyArray<CheckpointScopeId>,
    ) => Effect.Effect<
      ReadonlyMap<CheckpointScopeId, ReadonlyArray<CheckpointRef>>,
      SqlError.SqlError
    >;
    /**
     * The latest time, in epoch milliseconds, the snapshot this row recorded can have been
     * committed: a later commit under its ref is another home's. Undefined when nothing says,
     * and for this home's names, which no other home writes.
     */
    readonly committedBy: (input: {
      readonly scopeId: CheckpointScopeId;
      readonly ordinalWithinScope: number;
      readonly ref: CheckpointRef;
    }) => Effect.Effect<number | undefined, SqlError.SqlError>;
    /**
     * This home's names, whatever became of the capture, and older names a capture here wrote.
     * Not a name another home made, which a copied database also records.
     */
    readonly mayDelete: (
      scopeId: CheckpointScopeId,
      checkpoint: Pick<OrchestrationV2Checkpoint, "ref" | "status">,
    ) => Effect.Effect<boolean>;
  }
>()("t3/checkpointing/CheckpointRefs") {}

export const layer = Layer.effect(
  CheckpointRefs,
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const digest = yield* Digest.Digest;
    const identity = yield* ServerEnvironment.ServerEnvironmentIdentity;
    const environmentId = yield* identity.getEnvironmentId;

    const prefixFor = (name: string) =>
      digest.digest(Digest.sha256, new TextEncoder().encode(name)).pipe(
        Effect.orDie,
        Effect.map(
          (hash) => `${CHECKPOINT_REFS_PREFIX}/${Base64Url.encode(Hex.encode(hash).slice(0, 32))}`,
        ),
      );
    const scopePrefix = (scopeId: CheckpointScopeId) => prefixFor(`${environmentId}\n${scopeId}`);
    const legacyScopePrefix = (scopeId: CheckpointScopeId) => prefixFor(scopeId);

    return CheckpointRefs.of({
      scopePrefix,
      legacyScopePrefix,
      forOrdinal: Effect.fnUntraced(function* ({ scopeId, ordinalWithinScope }) {
        return CheckpointRef.make(`${yield* scopePrefix(scopeId)}/ordinal/${ordinalWithinScope}`);
      }),
      recorded: Effect.fn("CheckpointRefs.recorded")(function* ({ scopeId, ordinalWithinScope }) {
        const rows = yield* sql<{ readonly ref: CheckpointRef | null }>`
          SELECT json_extract(payload_json, '$.ref') AS ref
          FROM orchestration_v2_projection_checkpoints
          WHERE scope_id = ${scopeId} AND ordinal_within_scope = ${ordinalWithinScope}
            AND status = 'ready'
        `;
        return rows[0]?.ref ?? undefined;
      }),
      recordedLegacy: Effect.fn("CheckpointRefs.recordedLegacy")(function* (scopeIds) {
        const found = new Map<CheckpointScopeId, ReadonlyArray<CheckpointRef>>();
        for (let start = 0; start < scopeIds.length; start += SCOPE_BATCH_SIZE) {
          // A capture that failed recorded a name without ever writing the ref. A rewind marks it
          // `stale` like any other, so a stale row does not show that this home wrote it either.
          const rows = yield* sql<{
            readonly scopeId: CheckpointScopeId;
            readonly ref: CheckpointRef | null;
          }>`
            SELECT scope_id AS "scopeId", json_extract(payload_json, '$.ref') AS ref
            FROM orchestration_v2_projection_checkpoints
            WHERE ${sql.in("scope_id", scopeIds.slice(start, start + SCOPE_BATCH_SIZE))}
              AND status = 'ready'
          `.pipe(NodeSqliteClient.readOnly);
          for (const [scopeId, recorded] of Map.groupBy(rows, (row) => row.scopeId)) {
            const prefix = `${yield* legacyScopePrefix(scopeId)}/ordinal/`;
            const refs = recorded.flatMap(({ ref }) => (ref?.startsWith(prefix) ? [ref] : []));
            if (refs.length > 0) found.set(scopeId, refs);
          }
        }
        return found;
      }),
      committedBy: Effect.fn("CheckpointRefs.committedBy")(function* (input) {
        const { scopeId, ordinalWithinScope, ref } = input;
        if (ref.startsWith(`${yield* scopePrefix(scopeId)}/`)) return undefined;
        // A baseline's row, which has no run, carries the time its run was requested, and that run
        // may have been queued for hours. The capture that ended the run is after the baseline.
        const rows = yield* sql<{ readonly capturedAt: string }>`
          SELECT captured_at AS "capturedAt"
          FROM orchestration_v2_projection_checkpoints
          WHERE scope_id = ${scopeId} AND ordinal_within_scope >= ${ordinalWithinScope}
            AND run_id IS NOT NULL
          ORDER BY ordinal_within_scope
          LIMIT 1
        `;
        const capturedAt = Date.parse(rows[0]?.capturedAt ?? "");
        return Number.isNaN(capturedAt) ? undefined : capturedAt + COMMIT_DELAY_ALLOWANCE_MS;
      }),
      mayDelete: Effect.fnUntraced(function* (scopeId, { ref, status }) {
        if (ref.startsWith(`${yield* scopePrefix(scopeId)}/`)) return true;
        return status === "ready" && ref.startsWith(`${yield* legacyScopePrefix(scopeId)}/`);
      }),
    });
  }),
);
