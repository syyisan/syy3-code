import { AuthOrchestrationOperateScope, EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { LayersIcon, Trash2Icon } from "lucide-react";

import { textDirection } from "~/textDirection";
import { useRemoveProjectMembers } from "../../hooks/useRemoveProjectMembers";
import { useEnvironmentsWithScope } from "../../state/session";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ProjectSettingsPanel } from "./ProjectSettingsPanel";
import { scopeProjectSettingsGroup } from "./ProjectSettingsPanel.logic";
import { useSettingsScope } from "./SettingsScopeContext";
import { SettingsScopeNotice } from "./SettingsScopeNotice";
import { SettingsPageContainer, SettingsRow } from "./settingsLayout";
import { ALL_ENVIRONMENTS_VALUE, selectEnvironmentAxis } from "./settingsScopeAxis";

export function ProjectsSettings() {
  const gt = useGT();
  const { search: value, scope, selectScope, environment } = useSettingsScope();
  const unavailable =
    scope.kind === "unavailable" ? (
      <SettingsPageContainer>
        <div className="flex flex-col items-start gap-3">
          <p className="text-sm text-muted-foreground">{scope.message}</p>
          {value.machine || value.checkout ? (
            <Button
              variant="outline"
              size="xs"
              onClick={() => selectScope(selectEnvironmentAxis(value, ALL_ENVIRONMENTS_VALUE))}
            >
              <LayersIcon />
              <T>Show all environments</T>
            </Button>
          ) : null}
        </div>
      </SettingsPageContainer>
    ) : null;
  // Keep the panel mounted so it can follow members when regrouping changes the project key.
  const projectScope =
    scope.kind === "project" ||
    scope.kind === "checkout" ||
    (scope.kind === "unavailable" &&
      (scope.reason === "project-missing" || scope.reason === "checkout-missing"));
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {environment ? (
        <div className="shrink-0 border-b border-border/60 px-6 py-3">
          <SettingsRow
            title={gt("Import projects and their threads")}
            description={<span dir={textDirection(environment.label)}>{environment.label}</span>}
            control={
              <Button
                size="sm"
                variant="outline"
                render={<Link to="/welcome" hash={`projects:${environment.environmentId}`} />}
              >
                <T context="verb, opens a page">Open</T>
              </Button>
            }
          />
        </div>
      ) : null}
      {value.project && projectScope ? (
        <ProjectSettingsPanel
          projectKey={value.project}
          environmentId={value.machine ? EnvironmentId.make(value.machine) : null}
          checkoutKey={value.checkout ?? null}
          unavailable={unavailable}
        />
      ) : unavailable ? (
        unavailable
      ) : (
        <ProjectList />
      )}
    </div>
  );
}

function ProjectList() {
  const gt = useGT();
  const { search, groups } = useSettingsScope();
  const removeProjectMembers = useRemoveProjectMembers();
  const editableIds = useEnvironmentsWithScope(
    groups.flatMap((group) => group.memberProjects),
    AuthOrchestrationOperateScope,
  );
  return (
    <SettingsScopeNotice
      target="project"
      renderProjectAction={(group) => {
        const members = group.memberProjects.filter(
          (member) => search.machine === undefined || member.environmentId === search.machine,
        );
        if (!members.every((member) => editableIds.has(member.environmentId))) return null;
        const scopedGroup = scopeProjectSettingsGroup(group, members);
        return (
          <SharedTooltipTrigger
            render={
              <Button
                size="icon-xs"
                variant="ghost-destructive"
                aria-label={gt("Remove {name}", { name: scopedGroup.displayName })}
                onClick={() =>
                  void removeProjectMembers(members, scopedGroup, group.memberProjects)
                }
              />
            }
            label={
              members.length < group.memberProjects.length
                ? gt("Remove checkout")
                : gt("Remove project")
            }
          >
            <Trash2Icon />
          </SharedTooltipTrigger>
        );
      }}
    >
      {gt("Choose a project to manage its name, icon, checkouts and actions.")}
    </SettingsScopeNotice>
  );
}
