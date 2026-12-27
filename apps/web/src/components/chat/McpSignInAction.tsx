import {
  AuthSettingsWriteScope,
  isManagedSettingPath,
  mcpServerTransportSummary,
  type EnvironmentId,
  type ProviderThreadId,
  type ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { mcpServerForProject } from "@t3tools/client-runtime/tools-settings";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT } from "gt-react";
import type { KeyboardEvent } from "react";

import { useManagedPolicy } from "../../state/managedPolicy";
import { readThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { startMcpSignIn } from "../mcp/mcpSignInFlow";
import { InlineButton } from "../ui/button";

const stopRowToggle = (event: KeyboardEvent<HTMLElement>) => event.stopPropagation();

/**
 * Signs an MCP server in from the notice that says it needs one. "Don't ask again" stops the
 * notice in new threads, on every device, until the server is signed in.
 */
export function McpSignInAction({
  environmentId,
  threadId,
  providerThreadId,
  server,
  noticeAt,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly providerThreadId: ProviderThreadId;
  readonly server: string;
  /** When the environment raised the notice, in epoch milliseconds. */
  readonly noticeAt: number;
}) {
  const gt = useGT();
  const allowed = useAtomValue(threadEnvironment.mcpSignInStart.permissionAtom(environmentId));
  const signedIn = useAtomValue(
    threadEnvironment.mcpSignedInAtom(environmentId, { threadId, server, noticeAt }),
  );
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const remembersDismissal = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.mcpGatewaySignIn === true,
  );
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const policy = useManagedPolicy(environmentId);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  if (signedIn) {
    return (
      <span className="shrink-0 text-sm text-success-foreground">
        <T>Signed in</T>
      </span>
    );
  }
  if (!allowed) {
    return (
      <span className="shrink-0 text-sm text-muted-foreground">
        <T>No permission to sign in</T>
      </span>
    );
  }
  const canDismiss =
    remembersDismissal &&
    canWriteSettings &&
    settings !== null &&
    !isManagedSettingPath(policy, "dismissedMcpSignIns");
  const dismissed = settings?.dismissedMcpSignIns ?? [];
  const isDismissed = dismissed.includes(server);
  const setDismissed = (next: boolean) =>
    void updateSettings({
      environmentId,
      input: {
        patch: {
          dismissedMcpSignIns: [
            ...dismissed.filter((name) => name !== server),
            ...(next ? [server] : []),
          ],
        },
      },
    });

  return (
    <span className="flex shrink-0 items-center gap-3">
      <InlineButton
        aria-label={gt("Sign in to {server}", { server })}
        onClick={(event) => {
          event.stopPropagation();
          const projectId = readThreadShell(scopeThreadRef(environmentId, threadId))?.projectId;
          const config = mcpServerForProject(settings, projectId, server);
          void startMcpSignIn({
            environmentId,
            server,
            address:
              config?.transport.type === "http"
                ? mcpServerTransportSummary(config.transport)
                : undefined,
            thread: { threadId, providerThreadId },
          });
        }}
        onKeyDown={stopRowToggle}
      >
        <T>Sign in</T>
      </InlineButton>
      {canDismiss ? (
        <InlineButton
          aria-label={
            isDismissed
              ? gt("Ask to sign in to {server} again", { server })
              : gt("Don't ask to sign in to {server} again", { server })
          }
          onClick={(event) => {
            event.stopPropagation();
            setDismissed(!isDismissed);
          }}
          onKeyDown={stopRowToggle}
        >
          {isDismissed ? <T>Ask again</T> : <T>Don't ask again</T>}
        </InlineButton>
      ) : null}
    </span>
  );
}
