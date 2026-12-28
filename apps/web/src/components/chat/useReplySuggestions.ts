import type { EnvironmentId, OrchestrationV2Run, RunId } from "@t3tools/contracts";
import {
  offeredReplySuggestions,
  type OfferedReplySuggestions,
} from "@t3tools/client-runtime/state/thread-activity-announcement";
import { useSyncExternalStore } from "react";

import type { Thread } from "../../types";

// Dismissed reply suggestions, keyed by environment and run, shared by every mounted composer and
// kept across remounts so closing them never brings them back on the same screen.
let dismissedKeys: ReadonlySet<string> = new Set();
const listeners = new Set<() => void>();
const subscribeDismissed = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};
const readDismissed = () => dismissedKeys;
const dismissKey = (environmentId: EnvironmentId, runId: RunId) => `${environmentId}\u0000${runId}`;

export function useReplySuggestions(
  environmentId: EnvironmentId,
  thread: Thread | undefined,
  runs: ReadonlyArray<OrchestrationV2Run>,
): {
  readonly suggestions: OfferedReplySuggestions | null;
  readonly dismiss: () => void;
} {
  const dismissed = useSyncExternalStore(subscribeDismissed, readDismissed);
  const offered = offeredReplySuggestions(thread?.latestRun, runs);
  const visible =
    offered !== null && !dismissed.has(dismissKey(environmentId, offered.runId)) ? offered : null;
  return {
    suggestions: visible,
    dismiss: () => {
      if (offered === null) return;
      dismissedKeys = new Set(dismissedKeys).add(dismissKey(environmentId, offered.runId));
      for (const listener of listeners) listener();
    },
  };
}
