import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { EnvironmentId, type WorkflowRunReference } from "@t3tools/contracts";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { T, useGT, useMessages } from "gt-react";
import { FileCode2Icon } from "lucide-react";
import { lazy, Suspense, useState, type MouseEvent } from "react";

import { isElectron } from "~/env";
import { type FileContextMenuAction, useFileContextMenu } from "../../fileContextMenu";
import { cn } from "../../lib/utils";
import { workspaceAreaProps } from "../../lib/workspaceFocus";
import { readLocalApi } from "../../localApi";
import { useFileCopy } from "../files/useFileCopy";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import {
  useConnectedEnvironmentIds,
  useEnvironments,
  usePrimaryEnvironmentId,
} from "../../state/environments";
import { useInCatalogOrder } from "../../state/environmentOrder";
import { useWorkflowEnvironmentIds, useWorkflowsStarting } from "./useWorkflowEnvironmentIds";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SidebarInset } from "../ui/sidebar";
import { stackedThreadToast, toastManager } from "../ui/toast";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
  WorkspaceBreadcrumbText,
} from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { WorkflowRunsView, WorkflowsEmpty } from "./WorkflowRunsView";
import WorkflowPane from "./WorkflowPane";
import {
  activeWorkflowPaneTab,
  toggleWorkflowPaneTab,
  type WorkflowPaneState,
} from "./workflowPane.logic";

const COPY_PATH = "copy-path";
const COPY_FILE = "copy-file";

// The editor brings the code view's highlighter with it, which the run list has no use for.
const WorkflowDefinitionEditor = lazy(() => import("./WorkflowDefinitionEditor"));

export interface WorkflowsSearch extends WorkflowPaneState {
  readonly env?: string | undefined;
  readonly run?: string | undefined;
  /** The list to return to from a file, which always opens on its own server. */
  readonly definitions?: boolean | "all";
  readonly file?: string | undefined;
}

export function WorkflowsPage() {
  const search = useSearch({ from: "/_chat/workflows" });
  const navigate = useNavigate();
  const gt = useGT();
  const m = useMessages();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connectedIds = useConnectedEnvironmentIds();
  const { environments } = useEnvironments();
  const workflowIds = useWorkflowEnvironmentIds();
  // Only servers with workflows on in Labs can be picked; a connected one with them off says so.
  const connected = environments.filter((environment) =>
    workflowIds.includes(environment.environmentId),
  );
  const [firstConnected] = useInCatalogOrder(connected);
  const allServers = search.definitions === "all" && search.file === undefined;
  const asked = allServers || search.env === undefined ? null : EnvironmentId.make(search.env);
  const starting = useWorkflowsStarting(asked);
  const turnedOff =
    !starting &&
    (asked === null
      ? workflowIds.length === 0 && connectedIds.length > 0
      : connectedIds.includes(asked) && !workflowIds.includes(asked));
  // An environment the address names is kept while it is away: its run and file mean nothing on
  // another server.
  const environmentId =
    asked !== null
      ? (connected.find((environment) => environment.environmentId === asked)?.environmentId ??
        null)
      : (connected.find((environment) => environment.environmentId === primaryEnvironmentId)
          ?.environmentId ??
        firstConnected?.environmentId ??
        null);
  const select = (next: WorkflowsSearch) =>
    void navigate({ to: "/workflows", search: next, replace: true });
  // A level of the page, which the browser's Back should step out of again.
  const go = (next: WorkflowsSearch) => void navigate({ to: "/workflows", search: next });
  // Opening a run or file pins the environment it is on, so the same address never means another.
  const pinned = environmentId ?? search.env;
  const env = pinned === undefined ? {} : { env: pinned };
  const away =
    asked !== null && environmentId === null && !turnedOff && !starting
      ? (environments.find((environment) => environment.environmentId === asked)?.label ?? asked)
      : null;
  const run = search.run === undefined || allServers ? {} : { run: search.run };
  const editing = Boolean(search.definitions) || search.file !== undefined;
  // An open file stays open while its environment is away, so a draft in it is not lost.
  const fileEnvironmentId =
    environmentId ?? (search.file === undefined || turnedOff ? null : asked);
  const [fileActions, setFileActions] = useState<HTMLElement | null>(null);
  const definitions = useEnvironmentQuery(
    fileEnvironmentId === null || search.file === undefined
      ? null
      : serverEnvironment.workflowDefinition({ environmentId: fileEnvironmentId, input: {} }),
  );
  const fileMenu = useFileContextMenu(fileEnvironmentId);
  const copyFile = useFileCopy(fileEnvironmentId);
  /** What a right click on the open file's name offers: its path, and the editors on that machine. */
  const showFileMenu = (event: MouseEvent) => {
    const api = readLocalApi();
    const directory = definitions.data?.directory;
    if (api === undefined || directory === undefined || search.file === undefined) return;
    event.preventDefault();
    const path = `${directory}/${search.file}`;
    const target = {
      environmentId: fileEnvironmentId,
      filePath: search.file,
      workspaceRoot: directory,
    };
    void api.contextMenu
      .show(
        [
          { id: COPY_PATH, label: gt("Copy path") },
          ...(copyFile ? [{ id: COPY_FILE, label: gt("Copy file") }] : []),
          ...fileMenu.buildItems(target),
        ],
        { x: event.clientX, y: event.clientY },
      )
      .then((picked) => {
        if (picked === null) return;
        if (picked === COPY_FILE) return copyFile?.(directory, path);
        if (picked === COPY_PATH) {
          return void writeTextToClipboard(path).catch((error: unknown) => {
            toastManager.add(
              stackedThreadToast({
                type: "error",
                title: gt("Failed to copy path"),
                description: thrownErrorMessage(error, m) ?? gt("An error occurred."),
              }),
            );
          });
        }
        return fileMenu.activate(picked as FileContextMenuAction, target);
      });
  };
  // The run stays in the address, so the breadcrumb back to the runs reopens it.
  const openDefinitions = (file: string | null, owner = pinned) => {
    if (search.definitions === "all") {
      go({
        definitions: "all",
        ...(file === null ? {} : { file, ...(owner === undefined ? {} : { env: owner }) }),
      });
    } else {
      go({ ...env, ...run, definitions: true, ...(file === null ? {} : { file }) });
    }
  };
  const serverLabel = allServers
    ? gt("All servers")
    : (away ??
      environments.find((environment) => environment.environmentId === (environmentId ?? asked))
        ?.label ??
      environmentId);
  // What is open beside the run, which belongs to the run: picking another one closes it.
  const pane: WorkflowPaneState =
    environmentId === null || editing || search.pane === undefined
      ? {}
      : search.tab === undefined
        ? { pane: search.pane }
        : { pane: search.pane, tab: search.tab };
  const paneOpen = pane.pane !== undefined;
  const shownTab = activeWorkflowPaneTab(pane);
  // Opening something pins the run it is from, so the address keeps naming the run it belongs to.
  const togglePane = (runId: string, tab: Parameters<typeof toggleWorkflowPaneTab>[1]) =>
    select({ ...env, run: runId, ...toggleWorkflowPaneTab(pane, tab) });

  return (
    <SidebarInset
      {...workspaceAreaProps("workflows", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 min-w-0 flex-1">
        {/* Below md there is room for one thing, and an open pane is that thing. */}
        <div
          className={cn(
            "min-h-0 min-w-0 flex-1 flex-col bg-background",
            paneOpen ? "hidden md:flex" : "flex",
          )}
        >
          <WorkspacePageHeader
            electron={isElectron}
            reserveNativeControls={!paneOpen}
            className="border-b"
          >
            <WorkspaceBreadcrumb ariaLabel={gt("Workflows breadcrumb")} className="flex-1">
              <WorkspaceBreadcrumbItem current={!editing}>
                {editing ? (
                  <button
                    type="button"
                    onClick={() => go({ ...env, ...run })}
                    className="inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  >
                    <WorkspaceBreadcrumbText>
                      <T>Workflows</T>
                    </WorkspaceBreadcrumbText>
                  </button>
                ) : (
                  <h1 className="truncate">
                    <T>Workflows</T>
                  </h1>
                )}
              </WorkspaceBreadcrumbItem>
              {editing ? (
                <>
                  <WorkspaceBreadcrumbSeparator>
                    <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
                  </WorkspaceBreadcrumbSeparator>
                  <WorkspaceBreadcrumbItem current={search.file === undefined}>
                    {search.file === undefined ? (
                      <h1 className="truncate">
                        <T context="workflow definition files">Definitions</T>
                      </h1>
                    ) : (
                      <button
                        type="button"
                        onClick={() => openDefinitions(null)}
                        className="inline-flex min-w-0 max-w-full cursor-pointer items-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                      >
                        <WorkspaceBreadcrumbText>
                          <T context="workflow definition files">Definitions</T>
                        </WorkspaceBreadcrumbText>
                      </button>
                    )}
                  </WorkspaceBreadcrumbItem>
                </>
              ) : null}
              {search.file === undefined ? null : (
                <>
                  <WorkspaceBreadcrumbSeparator>
                    <WorkspaceBreadcrumbText>/</WorkspaceBreadcrumbText>
                  </WorkspaceBreadcrumbSeparator>
                  <WorkspaceBreadcrumbItem current className="min-w-10 flex-1">
                    <h1 className="min-w-0" onContextMenu={showFileMenu}>
                      <WorkspaceBreadcrumbText className="font-mono">
                        {search.file}
                      </WorkspaceBreadcrumbText>
                    </h1>
                  </WorkspaceBreadcrumbItem>
                </>
              )}
            </WorkspaceBreadcrumb>
            {(allServers && connected.length > 0) ||
            (connected.length > 1 && environmentId !== null) ||
            ((away !== null || turnedOff) && connected.length > 0) ? (
              <Select
                value={allServers ? "" : (environmentId ?? asked)}
                itemToStringValue={(value) => value || "all"}
                onValueChange={(value) => {
                  if (value === null) return;
                  if (value === "") select({ definitions: "all" });
                  else select(editing ? { env: value, definitions: true } : { env: value });
                }}
              >
                <SelectTrigger
                  size="sm"
                  className="w-auto max-w-72"
                  aria-label={gt("Environment", { $context: "a T3 Code server to pick" })}
                >
                  <SelectValue>{serverLabel}</SelectValue>
                </SelectTrigger>
                <SelectPopup>
                  {editing && (allServers || connected.length > 1) ? (
                    <SelectItem value="">{gt("All servers")}</SelectItem>
                  ) : null}
                  {connected.map((environment) => (
                    <SelectItem key={environment.environmentId} value={environment.environmentId}>
                      {environment.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            ) : null}
            {search.file === undefined ? null : (
              <div ref={setFileActions} className="flex shrink-0 items-center gap-2" />
            )}
            {environmentId === null || editing ? null : (
              <Button size="sm" variant="outline" onClick={() => openDefinitions(null)}>
                <FileCode2Icon />
                <T context="workflow definition files">Definitions</T>
              </Button>
            )}
          </WorkspacePageHeader>
          {editing && fileEnvironmentId !== null ? (
            <Suspense
              fallback={
                <p className="p-6 text-sm text-muted-foreground" role="status">
                  <T>Loading the editor…</T>
                </p>
              }
            >
              <div
                className={cn(
                  "scrollbar-gutter-both",
                  allServers ? "min-h-0 flex-1 overflow-auto" : "contents",
                )}
              >
                {(allServers ? connected : [{ environmentId: fileEnvironmentId, label: null }]).map(
                  ({ environmentId: owner, label }) => (
                    <section
                      key={owner}
                      className={
                        allServers ? "mx-auto w-full max-w-3xl space-y-1 p-4 sm:p-6" : "contents"
                      }
                    >
                      {label === null ? null : (
                        <h2 dir="auto" className="truncate text-sm font-medium">
                          {label}
                        </h2>
                      )}
                      <WorkflowDefinitionEditor
                        environmentId={owner}
                        file={search.file ?? null}
                        away={away}
                        onOpen={(file) => openDefinitions(file, owner)}
                        actions={fileActions}
                        grouped={allServers}
                      />
                    </section>
                  ),
                )}
              </div>
            </Suspense>
          ) : starting ? (
            <p className="p-6 text-sm text-muted-foreground" role="status">
              {editing ? <T>Loading the workflow files…</T> : <T>Loading workflow runs…</T>}
            </p>
          ) : away !== null ? (
            <WorkflowsEmpty
              title={gt("{name} is not connected", { name: away })}
              description={gt(
                "Its workflows show again when it reconnects. Pick another environment to see its runs.",
              )}
            />
          ) : turnedOff ? (
            <WorkflowsEmpty
              title={gt("Workflows are off")}
              description={
                <T>
                  Turn them on for this server in{" "}
                  <Link to="/settings/labs" className="underline underline-offset-2">
                    Settings → Labs
                  </Link>
                  .
                </T>
              }
            />
          ) : environmentId === null ? (
            <WorkflowsEmpty
              title={gt("No environment connected")}
              description={gt("Connect an environment to see its workflow runs.")}
            />
          ) : (
            <WorkflowRunsView
              key={environmentId}
              onOpenDefinitions={() => openDefinitions(null)}
              environmentId={environmentId}
              selectedRunId={search.run ?? null}
              paneOpen={paneOpen}
              shownTab={shownTab}
              onSelect={(runId) => select({ ...env, ...(runId === null ? {} : { run: runId }) })}
              onOpenThread={(runId, thread) =>
                togglePane(runId, {
                  thread: thread.threadId,
                  ...(thread.environmentId === null ? {} : { env: thread.environmentId }),
                })
              }
              onOpenReference={(runId, reference: WorkflowRunReference) =>
                togglePane(runId, { kind: reference.kind, key: reference.key })
              }
            />
          )}
        </div>
        {environmentId === null || !paneOpen ? null : (
          <aside
            aria-label={gt("Beside the run")}
            className="min-h-0 w-full shrink-0 bg-background md:w-1/2 md:max-w-2xl md:border-s"
          >
            <WorkflowPane
              electron={isElectron}
              environmentId={environmentId}
              runId={search.run ?? null}
              state={pane}
              onChange={(next) => select({ ...env, ...run, ...next })}
            />
          </aside>
        )}
      </div>
    </SidebarInset>
  );
}
