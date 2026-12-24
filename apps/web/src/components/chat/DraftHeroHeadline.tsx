import { pastedSecretReferenceFiles } from "@t3tools/client-runtime/secret-request";
import type { DraftId } from "~/composerDraftStore";
import { composerDraftHasUserContent, useComposerDraftStore } from "~/composerDraftStore";
import {
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type EnvironmentMachineKind,
  type ResolvedKeybindingsConfig,
  type ScopedProjectRef,
} from "@t3tools/contracts";
import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { T, useGT, Var } from "gt-react";
import { FolderPlusIcon, ListTreeIcon } from "lucide-react";
import { useAtomValue } from "@effect/atom-react";
import { useRef, useState } from "react";

import { openAddProjectDialog } from "../AddProjectDialog";
import { shortcutLabelForCommand } from "~/keybindings";
import { primaryServerKeybindingsAtom } from "~/state/server";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { useOrderWhileOpen } from "~/hooks/useOrderWhileOpen";
import { useProjectPin } from "~/hooks/useProjectGroupUpdate";
import { useScratchProject } from "~/hooks/useScratchProject";
import { isTriagePrompt } from "@t3tools/shared/triagePrompt";
import { useClientSettings } from "~/hooks/useSettings";
import { seedDraftModelSelection } from "~/lib/seedDraftModelSelection";
import {
  deriveLogicalProjectKeyFromSettings,
  groupIconFallbacks,
  isPickableProjectMember,
  pickableProjectGroups,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  buildSidebarProjectPickerEntries,
  projectGroupsSpanEnvironments,
  type SidebarProjectPickerEntry,
  type SidebarProjectSnapshot,
} from "~/sidebarProjectGrouping";
import { readNewThreadProject } from "~/lib/newThreadProject";
import { useProjects } from "~/state/entities";
import { useEnvironments, usePrimaryEnvironmentId } from "~/state/environments";
import { ProjectEnvironmentBadge } from "../ProjectEnvironmentBadge";
import { ProjectFavicon } from "../ProjectFavicon";
import { isProjectPinShortcut, ProjectPinButton } from "../ProjectPinButton";
import { useSortedProjectGroups } from "../CommandPaletteLookups";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
  useComboboxFilter,
} from "../ui/combobox";
import { Tooltip, TooltipPopup, TooltipScrollDismissArea, TooltipTrigger } from "../ui/tooltip";
import { useVirtualizedCombobox, VirtualizedComboboxList } from "../VirtualizedComboboxList";
import { InlineButton } from "../ui/button";
import { DraftProjectName } from "./DraftProjectName";
import { DraftHeroProjectHeading } from "./DraftHeroProjectHeading";
import { countPreparingComposerImages } from "./preparingComposerImages";
import { hasPendingKeys } from "./pendingKeys";
import { TriageDraftHero } from "./TriageDraftHero";
import { carryFanoutSelections } from "./useDraftEnvironmentRouting";

const ADD_PROJECT_VALUE = "add-project";

const EMPTY_STRING_LIST: readonly string[] = [];
const EMPTY_PICKER_ENTRY_MAP: ReadonlyMap<string, SidebarProjectPickerEntry> = new Map();

function identityKey(value: string) {
  return value;
}

interface DraftHeroHeadlineProps {
  readonly draftId: DraftId | null;
  readonly activeProjectRef: ScopedProjectRef | null;
  readonly activeProjectTitle: string | null;
}

export function DraftHeroHeadline({
  draftId,
  activeProjectRef,
  activeProjectTitle,
}: DraftHeroHeadlineProps) {
  const gt = useGT();
  const projects = useProjects();
  const { environments } = useEnvironments();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const projectGroupingSettings = useClientSettings(selectProjectGroupingSettings);
  const setLogicalProjectDraftThreadId = useComposerDraftStore(
    (store) => store.setLogicalProjectDraftThreadId,
  );
  const getComposerDraft = useComposerDraftStore((store) => store.getComposerDraft);
  // A boolean, so typing in a draft does not re-render the hero.
  const isTriageDraftPrompt = useComposerDraftStore((store) =>
    draftId ? isTriagePrompt(store.getComposerDraft(draftId)?.prompt ?? "") : false,
  );
  const groupName = useComposerDraftStore((store) =>
    draftId ? (store.getDraftSession(draftId)?.group?.name ?? null) : null,
  );
  // A machine with Thread groups off starts the thread ungrouped, so the draft names no group.
  const sendsToGroup =
    environments.find((entry) => entry.environmentId === activeProjectRef?.environmentId)
      ?.serverConfig?.settings.threadGroupsEnabled === true;
  const { scratchEnvironmentId, scratchWorkspaceRootFor, openScratchProject } = useScratchProject();
  const openProjectDraft = useNewThreadHandler();
  const keybindings = useAtomValue(primaryServerKeybindingsAtom);

  const environmentLabelById = new Map(
    environments.map((environment) => [environment.environmentId, environment.label] as const),
  );
  const projectGroups = useSortedProjectGroups(environmentLabelById);
  const pickableGroups = pickableProjectGroups(projectGroups);
  const showProjectEnvironments = projectGroupsSpanEnvironments(projectGroups);
  const environmentMachineById = new Map(
    environments.map(
      (environment) =>
        [
          environment.environmentId,
          resolveEnvironmentMachineKind(environment.serverConfig),
        ] as const,
    ),
  );
  const activeProjectGroup =
    activeProjectRef === null
      ? null
      : (projectGroups.find((group) =>
          group.memberProjectRefs.some(
            (projectRef) => scopedProjectKey(projectRef) === scopedProjectKey(activeProjectRef),
          ),
        ) ?? null);
  const activeProjectKey = activeProjectGroup?.projectKey ?? "";
  const hasResolvedProject = activeProjectTitle !== null;
  const canChooseProject = pickableGroups.some((group) =>
    group.memberProjects.some(isPickableProjectMember),
  );
  const shouldShowProjectMenu = canChooseProject;
  const activeProject =
    activeProjectRef === null
      ? null
      : (projects.find(
          (project) =>
            project.environmentId === activeProjectRef.environmentId &&
            project.id === activeProjectRef.projectId,
        ) ?? null);
  const scratchTargetEnvironmentId = scratchEnvironmentId(activeProjectRef?.environmentId ?? null);
  const scratchWorkspaceRoot = scratchWorkspaceRootFor(scratchTargetEnvironmentId);
  const isScratchDraft =
    activeProject !== null &&
    isScratchProject(activeProject, scratchWorkspaceRootFor(activeProject.environmentId));

  // The picker can change the draft's target while the no-project home is
  // still being opened; a stale continuation must not retarget it again. Picking
  // a project clears the pending request, and the draft session is compared
  // against the store when the scratch project arrives.
  const pendingScratchRef = useRef<symbol | null>(null);
  const draftTargetKey = () => {
    const session = draftId ? useComposerDraftStore.getState().getDraftSession(draftId) : null;
    return session
      ? `${session.environmentId}:${session.projectId}:${session.logicalProjectKey}`
      : null;
  };
  // Retargeting an empty draft would overwrite the project's draft and strand browser tabs.
  const selectProject = async (project: (typeof projects)[number], logicalProjectKey: string) => {
    if (!draftId) {
      return;
    }
    pendingScratchRef.current = null;
    const projectRef = scopeProjectRef(project.environmentId, project.id);
    const draft = getComposerDraft(draftId);
    // A secured key's file exists only on its own machine, so that draft stays there.
    const holdsKeysOfOtherMachine =
      useComposerDraftStore.getState().getDraftSession(draftId)?.environmentId !==
        project.environmentId && pastedSecretReferenceFiles(draft?.prompt ?? "").length > 0;
    if (
      holdsKeysOfOtherMachine ||
      (!composerDraftHasUserContent(draft) &&
        !hasPendingKeys(draftId) &&
        countPreparingComposerImages(draftId) === 0)
    ) {
      const group = useComposerDraftStore.getState().getDraftSession(draftId)?.group;
      await (group ? openProjectDraft(projectRef, { group }) : openProjectDraft(projectRef));
      return;
    }
    const session = useComposerDraftStore.getState().getDraftSession(draftId);
    if (session) carryFanoutSelections(session, project.environmentId);
    setLogicalProjectDraftThreadId(logicalProjectKey, projectRef, draftId);
    seedDraftModelSelection(draftId, projectRef);
  };
  const startScratch = async (): Promise<boolean> => {
    if (scratchTargetEnvironmentId === null || isScratchDraft) {
      return false;
    }
    const request = Symbol("scratch");
    pendingScratchRef.current = request;
    const requestedTarget = draftTargetKey();
    const project = await openScratchProject(scratchTargetEnvironmentId);
    if (!project || pendingScratchRef.current !== request || draftTargetKey() !== requestedTarget) {
      return false;
    }
    pendingScratchRef.current = null;
    await selectProject(
      project,
      deriveLogicalProjectKeyFromSettings(project, projectGroupingSettings),
    );
    return true;
  };

  const projectSelector = shouldShowProjectMenu ? (
    <DraftHeroProjectPicker
      pickableGroups={pickableGroups}
      activeProjectRef={activeProjectRef}
      activeProjectKey={activeProjectKey}
      activeProjectTitle={activeProjectTitle}
      isScratchDraft={isScratchDraft}
      showProjectEnvironments={showProjectEnvironments}
      primaryEnvironmentId={primaryEnvironmentId}
      environmentMachineById={environmentMachineById}
      keybindings={keybindings}
      scratchWorkspaceRootFor={scratchWorkspaceRootFor}
      onSelectProject={selectProject}
    />
  ) : (
    <button
      type="button"
      onClick={openAddProjectDialog}
      className="pointer-events-auto inline min-w-0 max-w-full cursor-pointer border-muted-foreground/35 border-b border-dotted text-muted-foreground/60 transition-colors hover:border-muted-foreground/60 hover:text-muted-foreground/80 focus-visible:rounded-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    >
      <DraftProjectName value={activeProjectTitle ?? gt("Add a project")} singleLine />
    </button>
  );

  const noProjectShortcut = shortcutLabelForCommand(keybindings, "chat.newWithoutProject");
  const orStartWithoutProject =
    scratchWorkspaceRoot !== null && !isScratchDraft && (hasResolvedProject || canChooseProject) ? (
      <Tooltip>
        <TooltipTrigger
          render={
            <InlineButton
              tone="muted"
              className="pointer-events-auto"
              onClick={() =>
                void startScratch().then((started) => {
                  if (started) {
                    document.querySelector<HTMLElement>("[data-draft-project-trigger]")?.focus();
                  }
                })
              }
            />
          }
        >
          <T>or start without a project</T>
        </TooltipTrigger>
        {noProjectShortcut ? <TooltipPopup side="bottom">{noProjectShortcut}</TooltipPopup> : null}
      </Tooltip>
    ) : null;

  if (isScratchDraft && isTriageDraftPrompt) {
    const environment = environments.find(
      (entry) => entry.environmentId === activeProject.environmentId,
    );
    return (
      <TriageDraftHero
        machineLabel={environment?.label ?? null}
        serverVersion={environment?.serverConfig?.environment.serverVersion ?? null}
      />
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-5xl flex-col items-center">
      {hasResolvedProject && !isScratchDraft ? (
        <DraftHeroProjectHeading projectName={activeProjectTitle ?? gt("Choose a project")}>
          {projectSelector}
        </DraftHeroProjectHeading>
      ) : (
        <h1 className="w-full text-center font-normal text-2xl text-foreground tracking-tight sm:text-3xl">
          {isScratchDraft ? (
            <T>What should we work on?</T>
          ) : canChooseProject ? (
            <T>
              <Var>{projectSelector}</Var> to start
            </T>
          ) : (
            <T>Add a project to start</T>
          )}
        </h1>
      )}
      {scratchWorkspaceRoot === null ? null : (
        <p className="mt-2 flex h-6 w-full items-center justify-center text-sm">
          {isScratchDraft ? projectSelector : orStartWithoutProject}
        </p>
      )}
      {groupName === null || !sendsToGroup ? null : (
        <p className="mt-2 flex max-w-full items-center justify-center gap-1.5 text-muted-foreground text-sm">
          <ListTreeIcon aria-hidden className="size-4 shrink-0" />
          <span className="min-w-0 truncate">{gt("In group {name}", { name: groupName })}</span>
        </p>
      )}
    </div>
  );
}

function DraftHeroProjectPicker({
  pickableGroups,
  activeProjectRef,
  activeProjectKey,
  activeProjectTitle,
  isScratchDraft,
  showProjectEnvironments,
  primaryEnvironmentId,
  environmentMachineById,
  keybindings,
  scratchWorkspaceRootFor,
  onSelectProject,
}: {
  readonly pickableGroups: readonly SidebarProjectSnapshot[];
  readonly activeProjectRef: ScopedProjectRef | null;
  readonly activeProjectKey: string;
  readonly activeProjectTitle: string | null;
  readonly isScratchDraft: boolean;
  readonly showProjectEnvironments: boolean;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly scratchWorkspaceRootFor: (environmentId: EnvironmentId) => string | null;
  readonly onSelectProject: (
    project: ReturnType<typeof readNewThreadProject>,
    logicalProjectKey: string,
  ) => Promise<void>;
}) {
  const gt = useGT();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [popupMounted, setPopupMounted] = useState(false);
  const hasPopupContent = pickerOpen || popupMounted;
  const [pickerQuery, setPickerQuery] = useState("");
  const baseFilter = useComboboxFilter();
  const combobox = useVirtualizedCombobox();
  const { canPinProjectGroup, toggleProjectGroupPin } = useProjectPin();

  const projectPickerEntries = hasPopupContent
    ? buildSidebarProjectPickerEntries({
        groups: pickableGroups,
        preferredProjectRef: activeProjectRef,
      })
    : [];
  const projectEntryByKey: ReadonlyMap<string, SidebarProjectPickerEntry> = hasPopupContent
    ? new Map(projectPickerEntries.map((entry) => [entry.group.projectKey, entry] as const))
    : EMPTY_PICKER_ENTRY_MAP;
  const menuEntries = hasPopupContent
    ? projectPickerEntries.filter(
        ({ targetProject }) =>
          !isScratchProject(targetProject, scratchWorkspaceRootFor(targetProject.environmentId)),
      )
    : [];
  // The active project always leads buildSidebarProjectPickerEntries, so seeding it while closed
  // lets Base UI resolve selectedIndex = 0 before open without building every picker entry.
  const baseKeys: readonly string[] = hasPopupContent
    ? [...menuEntries.map(({ group }) => group.projectKey), ADD_PROJECT_VALUE]
    : activeProjectKey.length > 0
      ? [activeProjectKey]
      : EMPTY_STRING_LIST;

  // Pinning from a row keeps rows in place while the picker is open.
  const orderedKeys = useOrderWhileOpen(baseKeys, identityKey, hasPopupContent);

  const pickerSearch = hasPopupContent ? pickerQuery.trim() : "";
  const filteredKeys =
    !hasPopupContent || pickerSearch.length === 0
      ? orderedKeys
      : orderedKeys.filter((key) => {
          if (key === ADD_PROJECT_VALUE) return false;
          const entry = projectEntryByKey.get(key);
          return entry !== undefined && baseFilter.contains(entry.group.displayName, pickerSearch);
        });
  const labelForKey = (key: string) =>
    key === ADD_PROJECT_VALUE
      ? gt("Add project")
      : (projectEntryByKey.get(key)?.group.displayName ?? key);
  const selectedKey =
    activeProjectKey.length > 0 && orderedKeys.includes(activeProjectKey) ? activeProjectKey : null;
  const initialSelectedIndex =
    hasPopupContent && selectedKey !== null ? orderedKeys.indexOf(selectedKey) : -1;
  const pinShortcutLabel = hasPopupContent
    ? shortcutLabelForCommand(keybindings, "thread.pin")
    : null;

  const commitSelection = (key: string) => {
    setPickerOpen(false);
    setPickerQuery("");
    combobox.clearHighlight();
    if (key === ADD_PROJECT_VALUE) {
      openAddProjectDialog();
      return;
    }
    const entry = projectEntryByKey.get(key);
    if (!entry || key === activeProjectKey) {
      return;
    }
    void onSelectProject(readNewThreadProject(entry.targetProject), entry.group.projectKey);
  };

  const triggerLabel = isScratchDraft
    ? gt("No project")
    : (activeProjectTitle ?? gt("Choose a project"));
  const listExtraData = {
    showProjectEnvironments,
    primaryEnvironmentId,
    environmentMachineById,
    pinShortcutLabel,
    pickableGroups,
  };

  return (
    <Combobox
      items={orderedKeys}
      filteredItems={filteredKeys}
      autoHighlight
      virtualized
      itemToStringLabel={labelForKey}
      open={pickerOpen}
      onItemHighlighted={(key, eventDetails) => {
        combobox.onItemHighlighted(pickerOpen, key, eventDetails);
      }}
      onOpenChange={(open) => {
        setPickerOpen(open);
        if (open) setPopupMounted(true);
        setPickerQuery("");
        if (!open) combobox.clearHighlight();
      }}
      onOpenChangeComplete={(open) => {
        if (!open) setPopupMounted(false);
      }}
      value={selectedKey}
      onValueChange={(key) => {
        if (!key) return;
        commitSelection(key);
      }}
    >
      <Tooltip>
        <TooltipTrigger
          render={
            <ComboboxTrigger
              render={<InlineButton tone="picker" />}
              // A combobox is named only by attributes, never by the project name inside it.
              aria-label={triggerLabel}
              data-draft-project-trigger=""
              className="pointer-events-auto min-w-0 max-w-full align-baseline"
            />
          }
        >
          <DraftProjectName value={triggerLabel} singleLine />
        </TooltipTrigger>
        {activeProjectTitle && !isScratchDraft ? (
          <TooltipPopup side="top">{activeProjectTitle}</TooltipPopup>
        ) : null}
      </Tooltip>
      <ComboboxPopup
        align="center"
        className="w-72 overflow-hidden"
        render={<TooltipScrollDismissArea />}
      >
        <ComboboxSearchInput
          aria-label={gt("Search projects")}
          placeholder={gt("Search projects...")}
          value={pickerQuery}
          onChange={(event) => setPickerQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            const highlighted = combobox.getHighlightedKey();
            const group = highlighted ? projectEntryByKey.get(highlighted)?.group : undefined;
            if (group && canPinProjectGroup(group) && isProjectPinShortcut(event, keybindings)) {
              event.preventDefault();
              event.stopPropagation();
              toggleProjectGroupPin(group);
            }
          }}
        />
        <ComboboxEmpty>
          <T>No matching projects.</T>
        </ComboboxEmpty>
        <VirtualizedComboboxList
          items={filteredKeys}
          controller={combobox}
          extraData={listExtraData}
          initialSelectedIndex={initialSelectedIndex}
          searchQuery={pickerQuery}
          renderItem={(key, index) => {
            const label = labelForKey(key);
            const entry = projectEntryByKey.get(key);
            return (
              <ComboboxItem
                key={key}
                index={index}
                aria-posinset={index + 1}
                aria-setsize={filteredKeys.length}
                hideIndicator
                value={key}
              >
                {key === ADD_PROJECT_VALUE ? (
                  <FolderPlusIcon className="size-4 shrink-0" />
                ) : entry ? (
                  <ProjectFavicon
                    project={entry.group}
                    fallbackProjects={groupIconFallbacks(entry.group.memberProjects, entry.group)}
                    className="size-4 shrink-0"
                    defer
                  />
                ) : null}
                <Tooltip>
                  <TooltipTrigger render={<span className="min-w-0 flex-1 text-sm" />}>
                    <DraftProjectName value={label} />
                  </TooltipTrigger>
                  <TooltipPopup side="top">{label}</TooltipPopup>
                </Tooltip>
                {entry && canPinProjectGroup(entry.group) ? (
                  <ProjectPinButton
                    name={entry.group.displayName}
                    pinned={entry.group.pinned}
                    shortcutLabel={pinShortcutLabel}
                    onToggle={() => toggleProjectGroupPin(entry.group)}
                  />
                ) : null}
                {entry && showProjectEnvironments ? (
                  <ProjectEnvironmentBadge
                    group={entry.group}
                    primaryEnvironmentId={primaryEnvironmentId}
                    machineByEnvironmentId={environmentMachineById}
                  />
                ) : null}
              </ComboboxItem>
            );
          }}
        />
      </ComboboxPopup>
    </Combobox>
  );
}
