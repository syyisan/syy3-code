import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";
import { useGT } from "gt-react";

import { APP_BASE_NAME } from "~/branding";
import { useManagedPolicy } from "../../state/managedPolicy";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";

/** Whether this connection can change an environment's MCP servers, or a project's, and why not. */
export function useMcpServerAccess(environmentId: EnvironmentId, projectId?: ProjectId) {
  const gt = useGT();
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) =>
      config?.environment.capabilities.agentTools === true &&
      (projectId === undefined || config.environment.capabilities.projectMcpServerEdits === true),
  );
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const policy = useManagedPolicy(environmentId);
  const managed = policy && gt("Managed by {organization}.", { organization: policy.organization });
  // A lock on the environment's servers holds in projects too. One on a single server leaves the rest.
  const allLocked = policy?.lockedSettings.includes("mcpServers") === true;
  const disabledReason = !supported
    ? gt("This environment does not support this setting. Update {appName} on it.", {
        appName: APP_BASE_NAME,
      })
    : !canManageProviders || !canWriteSettings
      ? gt(
          "This connection can only view these servers. Changing them needs permission to manage providers and to change settings.",
        )
      : allLocked
        ? managed
        : undefined;
  return { policy, managed, allLocked, canManageProviders, disabledReason };
}
