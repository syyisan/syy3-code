import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { safeErrorLogAttributes } from "../errors/safeLog.ts";
import type * as Persistence from "../platform/persistence.ts";
import { threadKey } from "./entities.ts";

type Cache = Persistence.EnvironmentCacheStore["Service"];

/** Per cache, the sequence each thread was deleted at, until a new reader opens the thread. */
const deletions = new WeakMap<Cache, Map<string, number>>();

/**
 * Removes the saved copy of a thread its environment reported deleted. The deletion is noted at
 * once, so a reader that leaves before its own delete event arrives does not save the thread again.
 */
export function forgetDeletedThread(
  cache: Cache,
  environmentId: EnvironmentId,
  threadId: ThreadId,
  deletedAt: number,
): Effect.Effect<void> {
  const noted = deletions.get(cache) ?? new Map<string, number>();
  deletions.set(cache, noted.set(threadKey({ environmentId, threadId }), deletedAt));
  return cache
    .removeThread(environmentId, threadId)
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning("Could not remove the deleted thread's saved copy.").pipe(
          Effect.annotateLogs({ environmentId, threadId, ...safeErrorLogAttributes(error) }),
        ),
      ),
    );
}

export const threadDeletedAt = (cache: Cache, environmentId: EnvironmentId, threadId: ThreadId) =>
  deletions.get(cache)?.get(threadKey({ environmentId, threadId }));

/**
 * A restored backup can bring a deleted thread back under lower sequences, so a new reader does
 * not inherit the deletion. Returns whether there was one.
 */
export const clearThreadDeletion = (
  cache: Cache,
  environmentId: EnvironmentId,
  threadId: ThreadId,
) => deletions.get(cache)?.delete(threadKey({ environmentId, threadId })) === true;
