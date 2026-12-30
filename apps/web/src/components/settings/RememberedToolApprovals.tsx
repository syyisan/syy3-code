import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  codexMcpToolApprovalKey,
  currentMcpToolName,
  type CodexMcpToolApproval,
  type EnvironmentId,
  type ProjectId,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import { APP_BASE_NAME } from "../../branding";
import { useProjects } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { FoldedSettingsSection } from "./FoldedSettingsSection";
import { SettingsRow } from "./settingsLayout";

/** The T3 tools Codex may run without asking, for one environment or only some of its projects. */
export function RememberedToolApprovals({
  environmentId,
  projectIds,
}: {
  readonly environmentId: EnvironmentId;
  readonly projectIds: readonly ProjectId[];
}) {
  const gt = useGT();
  const settings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const projects = useProjects();
  const approvals =
    settings?.codexMcpToolApprovals.filter(
      ({ projectId }) => projectIds.length === 0 || projectIds.includes(projectId),
    ) ?? [];
  if (settings === null || approvals.length === 0) return null;

  const revoke = (revoked: readonly CodexMcpToolApproval[]) =>
    void updateSettings({
      environmentId,
      input: { patch: { revokeCodexMcpToolApprovals: revoked } },
    });

  return (
    <FoldedSettingsSection
      id="remembered-tool-approvals"
      title={gt("{appName} tools", { appName: APP_BASE_NAME })}
      summary={gt("{count} always allowed", { count: approvals.length })}
    >
      {approvals.map((approval) => {
        const project = projects.find(
          (candidate) =>
            candidate.environmentId === environmentId && candidate.id === approval.projectId,
        );
        const provider =
          settings.providerInstances[approval.instanceId]?.displayName ??
          (approval.instanceId === "codex" ? "Codex" : approval.instanceId);
        const tool = currentMcpToolName(approval.tool);
        const detail = `${project?.title ?? approval.projectId} · ${provider}`;
        return (
          <SettingsRow
            key={codexMcpToolApprovalKey(approval)}
            title={tool}
            description={detail}
            control={
              <Button
                size="sm"
                variant="outline"
                disabled={!canWriteSettings}
                aria-label={`${gt("Revoke approval for {tool}", { tool })} · ${detail}`}
                onClick={() => revoke([approval])}
              >
                <T>Revoke</T>
              </Button>
            }
          />
        );
      })}
      <div className="flex justify-end px-3 py-2 sm:px-4">
        <Button
          variant="ghost"
          size="sm"
          disabled={!canWriteSettings}
          onClick={() => revoke(approvals)}
        >
          <T>Reset all</T>
        </Button>
      </div>
    </FoldedSettingsSection>
  );
}
