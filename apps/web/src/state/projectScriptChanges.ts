import {
  mapAtomCommandResult,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ServerSettings } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { serverEnvironment } from "./server";
import { useAtomCommand } from "./use-atom-command";

export type LatestSettings = (environmentId: EnvironmentId) => ServerSettings;

// Shared by every screen that edits actions: a save replaces the whole list it was built on.
const pendingChanges = new Map<EnvironmentId, Promise<unknown>>();

function enqueue<A>(environmentIds: readonly EnvironmentId[], run: () => Promise<A>): Promise<A> {
  const next = Promise.all(environmentIds.map((id) => pendingChanges.get(id))).then(run);
  const settled = next.catch(() => undefined);
  for (const id of environmentIds) pendingChanges.set(id, settled);
  return next;
}

/**
 * Runs one change to project actions after earlier ones, on settings read from the server. The
 * config stream can lag a save's reply, so starting from its value could drop that save.
 */
export function useProjectScriptChange() {
  const getSettings = useAtomCommand(serverEnvironment.getSettings, { reportFailure: false });
  return (
    environmentIds: readonly EnvironmentId[],
    run: (latest: LatestSettings) => Promise<AtomCommandResult<void, unknown>>,
  ): Promise<AtomCommandResult<void, unknown>> => {
    const ids = [...new Set(environmentIds)];
    return enqueue(ids, async () => {
      const settings = new Map<EnvironmentId, ServerSettings>();
      const reads = await Promise.all(
        ids.map((environmentId) => getSettings({ environmentId, input: {} })),
      );
      for (const [index, read] of reads.entries()) {
        if (!AsyncResult.isSuccess(read)) return mapAtomCommandResult(read, () => undefined);
        settings.set(ids[index]!, read.value);
      }
      return run((environmentId) => settings.get(environmentId)!);
    });
  };
}
