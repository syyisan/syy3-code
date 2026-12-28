import { useAtomValue } from "@effect/atom-react";
import {
  mcpFailureSettingPath,
  mcpFailuresInScope,
  mcpServerForProject,
  type McpServerFailure,
  turnOffFailedMcpServerPatch,
} from "@t3tools/client-runtime/tools-settings";
import {
  isManagedSettingPath,
  mcpServerTransportSummary,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";
import { mcpFailureKey } from "@t3tools/shared/agentTools";
import { T, useGT } from "gt-react";
import { CircleAlertIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { APP_BASE_NAME } from "~/branding";
import { useProjects } from "../../state/entities";
import { mcpFailuresByEnvironmentAtom } from "../../state/presentation";
import { markMcpFailuresSeen } from "../../state/seenMcpFailures";
import { serverEnvironment } from "../../state/server";
import { startMcpSignIn } from "../mcp/mcpSignInFlow";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { stackedThreadToast } from "../ui/toastHelpers";
import { SettingsSection } from "./settingsLayout";
import { useMcpServerAccess } from "./useMcpServerAccess";
import { readMcpSettings, useMcpServerSave } from "./useMcpServerSave";

/** The MCP servers agents couldn't start. Opening it clears the mark on the way to Settings. */
export function McpFailuresSection({
  environmentId,
  projectIds,
}: {
  readonly environmentId: EnvironmentId;
  /** The selected project's checkouts; null for the whole environment. */
  readonly projectIds: ReadonlyArray<ProjectId> | null;
}) {
  const gt = useGT();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const failures = mcpFailuresInScope(
    useAtomValue(mcpFailuresByEnvironmentAtom),
    environmentId,
    projectIds,
    settings,
  );
  const projects = useProjects();
  const access = useMcpServerAccess(environmentId);
  const save = useMcpServerSave(environmentId);
  const [turningOff, setTurningOff] = useState<ReadonlySet<string>>(new Set());
  const listRef = useRef<HTMLUListElement>(null);
  const keysText = JSON.stringify(failures.map(mcpFailureKey));

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records in this browser's storage which failures were on screen
  useEffect(() => {
    const keys = JSON.parse(keysText) as ReadonlyArray<string>;
    if (keys.length > 0) markMcpFailuresSeen(environmentId, keys);
  }, [environmentId, keysText]);

  if (settings === null || failures.length === 0) return null;

  const turnOff = async (failure: McpServerFailure) => {
    const key = mcpFailureKey(failure);
    if (turningOff.has(key)) return;
    const latest = readMcpSettings(environmentId);
    const patch = latest && turnOffFailedMcpServerPatch(latest, failure);
    setTurningOff((current) => new Set(current).add(key));
    const failed =
      patch === null ? gt("This MCP server was changed elsewhere.") : await save(patch);
    setTurningOff((current) => new Set([...current].filter((other) => other !== key)));
    if (failed !== null) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt("Could not change {server}", { server: failure.name }),
          description: failed,
        }),
      );
      return;
    }
    // The button goes with its row.
    (listRef.current ?? document.getElementById("mcp-servers"))?.focus({ preventScroll: true });
    toastManager.add({
      type: "success",
      title: gt("Turned off {server}", { server: failure.name }),
    });
  };

  return (
    <SettingsSection
      id="mcp-failures"
      title={gt("Needs attention")}
      description={gt(
        "Agents work without these MCP servers. One leaves this list when it starts in a thread, or when you turn it off or change it.",
      )}
    >
      <ul
        ref={listRef}
        tabIndex={-1}
        aria-label={gt("Needs attention")}
        className="@container/failures divide-y divide-border/50 outline-none"
      >
        {failures.map((failure) => {
          const key = mcpFailureKey(failure);
          const { name, signIn, projectId, definedBy } = failure;
          const project = projects.find(
            (candidate) => candidate.environmentId === environmentId && candidate.id === projectId,
          );
          const canTurnOff =
            turnOffFailedMcpServerPatch(settings, failure) !== null &&
            (definedBy !== "agent" || access.agentSwitch.supported);
          const locked = isManagedSettingPath(access.policy, mcpFailureSettingPath(failure));
          const disabled =
            locked ||
            (definedBy === "agent"
              ? access.agentSwitch.disabled
              : access.disabledReason !== undefined);
          return (
            <li
              key={key}
              className="grid gap-x-4 gap-y-2 px-3 py-2.5 sm:px-4 @min-[36rem]/failures:grid-cols-[minmax(0,1fr)_auto] @min-[36rem]/failures:items-center"
            >
              <div className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5">
                <CircleAlertIcon
                  aria-hidden
                  className="mt-0.5 size-4 shrink-0 text-warning-foreground"
                />
                <p className="flex min-w-0 flex-wrap items-baseline gap-x-2 text-sm">
                  <span dir="ltr" className="font-medium wrap-anywhere">
                    {name}
                  </span>
                  <span className="text-xs wrap-anywhere text-muted-foreground">
                    <FailureSource failure={failure} project={project?.title} />
                  </span>
                </p>
                <div className="col-start-2 grid gap-0.5 text-xs text-muted-foreground">
                  <p>
                    <FailureText failure={failure} />
                  </p>
                  {failure.detail === undefined ? null : (
                    <p dir="auto" className="font-mono wrap-anywhere">
                      {failure.detail}
                    </p>
                  )}
                  {locked && access.managed ? <p>{access.managed}</p> : null}
                  {canTurnOff || definedBy !== "agent" ? null : (
                    <p>
                      {gt(
                        "{appName} can't turn it off. To stop it, change {agent}'s own config or plugins.",
                        { appName: APP_BASE_NAME, agent: failure.provider },
                      )}
                    </p>
                  )}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2 ps-6 empty:hidden @min-[36rem]/failures:ps-0">
                {signIn === undefined || !access.canManageProviders ? null : (
                  <Button
                    size="sm"
                    aria-label={gt("Sign in to {server}", { server: name })}
                    onClick={() => {
                      const transport = mcpServerForProject(
                        settings,
                        projectId ?? undefined,
                        name,
                      )?.transport;
                      void startMcpSignIn({
                        environmentId,
                        server: name,
                        address:
                          definedBy !== "agent" && transport?.type === "http"
                            ? mcpServerTransportSummary(transport)
                            : undefined,
                        thread: signIn,
                      });
                    }}
                  >
                    <T>Sign in</T>
                  </Button>
                )}
                {canTurnOff ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={disabled || turningOff.has(key)}
                    aria-busy={turningOff.has(key)}
                    aria-label={gt("Turn off {server} in {appName}", {
                      server: name,
                      appName: APP_BASE_NAME,
                    })}
                    onClick={() => void turnOff(failure)}
                  >
                    <T context="verb, stops agents from starting an MCP server">Turn off</T>
                  </Button>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
    </SettingsSection>
  );
}

function FailureSource({
  failure: { definedBy, provider },
  project,
}: {
  readonly failure: McpServerFailure;
  readonly project: string | undefined;
}) {
  const gt = useGT();
  switch (definedBy) {
    case "agent":
      return gt("From {agent}'s own config", { agent: provider });
    case "project":
      return project === undefined
        ? gt("Only in one project")
        : gt("Only in {project}", { project });
    case "settings":
      return gt("From the environment");
  }
}

function FailureText({ failure }: { readonly failure: McpServerFailure }) {
  const gt = useGT();
  const { provider: agent, reason, signIn, unsetVariables = [] } = failure;
  if (reason === "unset-variables") {
    return unsetVariables.length === 0
      ? gt("{agent} started without it because an environment variable it names isn't set.", {
          agent,
        })
      : gt(
          "{agent} started without it because these environment variables aren't set: {variables}. Set them in your shell profile, or in the environment {appName} runs in and restart {appName}. Then choose Restart agent session in the command palette and send a message.",
          { agent, variables: unsetVariables.join(", "), appName: APP_BASE_NAME },
        );
  }
  if (reason === "left-out") {
    return gt(
      "{agent} started without it because one of its MCP servers never finished connecting. Turn off or fix the one that can't connect.",
      { agent },
    );
  }
  return signIn === undefined
    ? gt("It did not start in {agent}.", { agent })
    : gt("{agent} needs a sign-in to use it.", { agent });
}
