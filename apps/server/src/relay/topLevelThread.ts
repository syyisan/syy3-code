import type { ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { AgentAwarenessThread } from "../orchestration-v2/ProjectionStore.ts";

/**
 * The thread the user knows a subagent or side chat by, or null when a parent is gone. Mobile
 * awareness and webhook notifications both name it in a child's approval.
 */
export const findTopLevelThread = Effect.fnUntraced(function* <E, R>(
  child: AgentAwarenessThread,
  read: (threadId: ThreadId) => Effect.Effect<AgentAwarenessThread | null, E, R>,
) {
  const seen = new Set<ThreadId>([child.id]);
  let current: AgentAwarenessThread | null = child;
  while (
    current?.lineage.relationshipToParent === "subagent" ||
    current?.lineage.sideChat === true
  ) {
    const parentId: ThreadId | null = current.lineage.parentThreadId;
    if (parentId === null || seen.has(parentId)) return null;
    seen.add(parentId);
    current = yield* read(parentId);
  }
  return current;
});
