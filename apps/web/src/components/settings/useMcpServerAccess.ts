import { useAtomValue } from "@effect/atom-react";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { canSetMcpStartup } from "@t3tools/client-runtime/tools-settings";
import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";

import { APP_BASE_NAME } from "~/branding";
import { useManagedPolicy } from "../../state/managedPolicy";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";

/** Whether this connection can change an environment's MCP servers, or a project's, and why not. */
export function useMcpServerAccess(environmentId: EnvironmentId, projectId?: ProjectId) {
  const gt = useGT();
  const m = useMessages();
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
  const switchesAgentServers = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.agentMcpServerUpdates === true,
  );
  const agentSwitch = {
    /** The environment can start agents without their own servers. */
    supported: switchesAgentServers,
    disabled:
      !canWriteSettings ||
      !canManageProviders ||
      isManagedSettingPath(policy, "disabledAgentMcpServers"),
    lockedReason: isManagedSettingPath(policy, "disabledAgentMcpServers") ? managed : undefined,
  };
  const setsStartup = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.mcpServerStartup === true,
  );
  const startup = {
    /** The environment can start a command server on first use, and saves which ones it shouldn't. */
    supported: setsStartup,
    disabled: !canSetMcpStartup(policy),
    /** Without the gateway nothing can wait for its first use. */
    always: policy?.limits?.mcpGateway === false,
    lockedReason: canSetMcpStartup(policy) ? undefined : managed,
  };
  const canSignIn = useAtomValue(
    serverEnvironment.mcpGatewaySignInStart.permissionAtom(environmentId),
  );
  const servesSignIns = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.mcpGatewaySignIn === true,
  );
  const signInDenied = managedCapabilityDenial(policy, "mcpGateway", m);
  const signIn = {
    /** The environment lists sign-ins, and can end one even where a policy allows no new one. */
    listed: servesSignIns,
    canManage: servesSignIns && canSignIn,
    /** Why nobody signs in from here, or undefined when they can. */
    unavailableReason: !servesSignIns
      ? gt("To sign in to servers from here, update {appName} on this environment.", {
          appName: APP_BASE_NAME,
        })
      : signInDenied,
  };
  /** Whether a server's stopped sign-in notices can be shown again from here. */
  const canAskAgain =
    servesSignIns && canWriteSettings && !isManagedSettingPath(policy, "dismissedMcpSignIns");
  return {
    signIn,
    startup,
    canAskAgain,
    agentSwitch,
    policy,
    managed,
    allLocked,
    canManageProviders,
    disabledReason,
  };
}
