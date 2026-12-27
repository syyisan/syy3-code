import type { EnvironmentId, ServerSettings, ServerSettingsPatch } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { appAtomRegistry } from "../../rpc/atomRegistry";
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
