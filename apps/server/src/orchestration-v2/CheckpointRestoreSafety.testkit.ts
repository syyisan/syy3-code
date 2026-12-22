import * as Effect from "effect/Effect";

/** The store reads of `isCheckpointRestoreIsolated`, for tests that mock the projection store. */
export const isolationReads = (threads: ReadonlyArray<unknown>) => ({
  getRestoreIsolationThreads: () =>
    Effect.succeed({ threads: threads as never, peers: threads as never }),
  getCheckpointScopeCwds: () => Effect.succeed(new Map()),
  getLiveSessionCwds: () => Effect.succeed(new Map()),
});
