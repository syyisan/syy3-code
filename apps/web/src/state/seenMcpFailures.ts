import { useAtomValue } from "@effect/atom-react";
import { type EnvironmentMcpFailures, mcpFailureKey } from "@t3tools/client-runtime/tools-settings";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useEffect } from "react";

import { useLocalStorage, writeLocalStorageValue } from "../hooks/useLocalStorage";
import { mcpFailuresByEnvironmentAtom } from "./presentation";

const STORAGE_KEY = "t3code:seen-mcp-failures";
const SeenMcpFailures = Schema.Record(Schema.String, Schema.Array(Schema.String));
/** The failures someone saw in Settings → Tools on this client, by environment. */
type SeenMcpFailures = typeof SeenMcpFailures.Type;
const NONE_SEEN: SeenMcpFailures = {};

const keysByEnvironment = (environments: ReadonlyArray<EnvironmentMcpFailures>): SeenMcpFailures =>
  Object.fromEntries(
    environments.map(({ environmentId, failures }) => [
      environmentId,
      [...new Set(failures.map(mcpFailureKey))].sort(),
    ]),
  );

function hasUnseenMcpFailures(current: SeenMcpFailures, seen: SeenMcpFailures): boolean {
  return Object.entries(current).some(([environmentId, keys]) =>
    keys.some((key) => !seen[environmentId]?.includes(key)),
  );
}

/**
 * Without the failures that are over, so one that comes back is new again. An environment missing
 * from `current` isn't connected and keeps what was seen. Returns `seen` itself when nothing is over.
 */
function forgetSettledMcpFailures(
  seen: SeenMcpFailures,
  current: SeenMcpFailures,
): SeenMcpFailures {
  const isOver = (environmentId: string, key: string) =>
    current[environmentId]?.includes(key) === false;
  const entries = Object.entries(seen);
  if (!entries.some(([id, keys]) => keys.some((key) => isOver(id, key)))) return seen;
  return Object.fromEntries(
    entries
      .map(([id, keys]) => [id, keys.filter((key) => !isOver(id, key))] as const)
      .filter(([, keys]) => keys.length > 0),
  );
}

function useMcpFailureKeys(): {
  readonly current: SeenMcpFailures;
  readonly seen: SeenMcpFailures;
} {
  // As text, so a caller renders again only when the failures themselves change.
  const currentText = useAtomValue(mcpFailuresByEnvironmentAtom, (environments) =>
    JSON.stringify(keysByEnvironment(environments)),
  );
  const [seen, setSeen] = useLocalStorage(STORAGE_KEY, NONE_SEEN, SeenMcpFailures);
  const current = JSON.parse(currentText) as SeenMcpFailures;
  const settled = forgetSettledMcpFailures(seen, current) !== seen;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- drops settled failures from this browser's storage once the environment reports them gone
  useEffect(() => {
    if (settled) {
      setSeen((stored) =>
        forgetSettledMcpFailures(stored, JSON.parse(currentText) as SeenMcpFailures),
      );
    }
  });
  return { current, seen };
}

/** Whether an MCP server failed to start since someone last looked at Settings → Tools here. */
export function useHasUnseenMcpFailures(): boolean {
  const { current, seen } = useMcpFailureKeys();
  return hasUnseenMcpFailures(current, seen);
}

/** The environment's servers that failed to start since someone last looked at Settings → Tools here. */
export function useUnseenMcpFailureNames(environmentId: EnvironmentId): ReadonlyArray<string> {
  const { seen } = useMcpFailureKeys();
  const failures = useAtomValue(mcpFailuresByEnvironmentAtom, (environments) =>
    JSON.stringify(
      environments
        .find((environment) => environment.environmentId === environmentId)
        ?.failures.map((failure) => [mcpFailureKey(failure), failure.name]) ?? [],
    ),
  );
  return (JSON.parse(failures) as ReadonlyArray<readonly [string, string]>).flatMap(([key, name]) =>
    seen[environmentId]?.includes(key) ? [] : [name],
  );
}

export function markMcpFailuresSeen(
  environmentId: EnvironmentId,
  keys: ReadonlyArray<string>,
): void {
  writeLocalStorageValue(
    STORAGE_KEY,
    (seen) => ({
      ...seen,
      [environmentId]: [...new Set([...(seen[environmentId] ?? []), ...keys])],
    }),
    NONE_SEEN,
    SeenMcpFailures,
  );
}
