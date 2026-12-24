import type {
  ProjectSettingsOverrides,
  ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";

import { redactMcpServerSecrets } from "../mcpServerSecrets.ts";

/** Every field a session reads, in order. An entry without a transport defines nothing. */
function definitions(entry: ProjectSettingsOverrides | undefined): string {
  return JSON.stringify(
    Object.entries(entry?.mcpServers ?? {}).flatMap(([server, { enabled, transport }]) => {
      if (transport === undefined) return [];
      const variables = (transport.type === "stdio" ? transport.env : transport.headers).map(
        ({ name, value, sensitive, valueRedacted, storedAs }) => [
          name,
          value,
          sensitive,
          valueRedacted === true,
          storedAs ?? null,
        ],
      );
      return [
        transport.type === "stdio"
          ? [server, enabled, transport.type, transport.command, transport.args, variables]
          : [server, enabled, transport.type, transport.url, variables],
      ];
    }),
  );
}

/**
 * Whether `patch` changes a server a project defines, which is choosing a command to run.
 * Compares what clients see: against the stored secrets, a caller without the scope could type
 * values until one is let through.
 */
export function changesProjectMcpServers(
  current: ServerSettings,
  patch: ServerSettingsPatch,
): boolean {
  const seen = redactMcpServerSecrets(current);
  const before: Readonly<Record<string, ProjectSettingsOverrides>> = seen.projectSettingsOverrides;
  const after: typeof before = applyServerSettingsPatch(seen, patch).projectSettingsOverrides;
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].some(
    (projectId) => definitions(before[projectId]) !== definitions(after[projectId]),
  );
}
