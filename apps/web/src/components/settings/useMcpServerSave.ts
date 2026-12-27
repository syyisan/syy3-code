import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  AgentMcpServerImportError,
  type AgentMcpServerImportInput,
  type EnvironmentId,
  type ProjectId,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
import { formatEnvironmentQueryError } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { persistScopedSettingsPatch } from "./scopedSettings";

/** The environment's settings now, not as last rendered: another client may have changed them. */
export const readMcpSettings = (environmentId: EnvironmentId): ServerSettings | null =>
  appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId));

/** Saves one change to an environment's MCP servers. Resolves to why it didn't, or null. */
export function useMcpServerSave(environmentId: EnvironmentId) {
  const gt = useGT();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, { reportFailure: false });
  return async (patch: ServerSettingsPatch): Promise<string | null> => {
    const previous = readMcpSettings(environmentId);
    if (previous === null) {
      return gt("Reconnect the selected environment to change this setting.");
    }
    const { failedEnvironments } = await persistScopedSettingsPatch(
      {
        clientPatch: {},
        hasClientWrite: false,
        serverWrites: [{ environmentId, label: environmentId, previous, patch }],
        unavailableReason: null,
      },
      updateSettings,
      () => {},
    );
    return failedEnvironments[0]?.message ?? null;
  };
}

/**
 * Ends the environment's own sign-in to a server. `removing` is for a config that goes away or moves
 * to another address: it goes first, or the old sign-in would be out of reach, and a sign-in another
 * config still uses stays. Resolves to why it didn't, or null.
 */
export function useMcpServerSignOut(environmentId: EnvironmentId) {
  const m = useMessages();
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut, { reportFailure: false });
  return async (
    server: string,
    projectId: ProjectId | undefined,
    { removing = false }: { readonly removing?: boolean } = {},
  ): Promise<string | null> => {
    const result = await signOut({
      environmentId,
      input: {
        server,
        ...(removing
          ? { removingFrom: projectId ?? null }
          : projectId === undefined
            ? {}
            : { projectId }),
      },
    });
    return result._tag === "Failure" ? formatEnvironmentQueryError(result.cause, m) : null;
  };
}

const isImportError = Schema.is(AgentMcpServerImportError);

/** Copies a server from an agent's own config. Resolves to why it didn't, or null. */
export function useAgentMcpServerImport(environmentId: EnvironmentId) {
  const gt = useGT();
  const m = useMessages();
  const importServer = useAtomCommand(serverEnvironment.importAgentMcpServer, {
    reportFailure: false,
  });
  return async (input: AgentMcpServerImportInput): Promise<string | null> => {
    if (readMcpSettings(environmentId) === null) {
      return gt("Reconnect the selected environment to change this setting.");
    }
    const result = await importServer({ environmentId, input });
    if (result._tag === "Success") return null;
    const error = squashAtomCommandFailure(result);
    if (!isImportError(error)) return formatEnvironmentQueryError(result.cause, m);
    if (error.reason === "name-taken") return gt("There is already a server with this name.");
    appAtomRegistry.refresh(serverEnvironment.agentMcpServers({ environmentId, input: {} }));
    return gt("The agent's config has changed. Close this and add the server again.");
  };
}
