import { scopeProjectRef, scopedProjectKey } from "@t3tools/client-runtime/environment";
import { AuthOrchestrationReadScope, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { filterSearchableThreads } from "@t3tools/client-runtime/state/thread-search";
import { CheckIcon, MessageSquareIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { useProjects, useThreadLinkPickerShells } from "~/state/entities";
import { useConnectedEnvironmentIds, useEnvironmentLabel } from "~/state/environments";
import { useThreadSearch } from "~/state/queries";
import { useEnvironmentsWithScope } from "~/state/session";

import { threadLinkMatcher } from "./ThreadLinkPicker.logic";
import { Command, CommandInput, CommandItem, CommandList } from "./ui/command";
import { textDirection } from "~/textDirection";

type ThreadShell = ReturnType<typeof useThreadLinkPickerShells>[number];

/** Search over an environment's unarchived threads, to link one to a pull request or an issue. */
export function ThreadLinkPicker({
  environmentId,
  pending,
  isLinked,
  onSelect,
}: {
  environmentId: EnvironmentId;
  pending: boolean;
  isLinked: (thread: ThreadShell) => boolean;
  onSelect: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const threads = useThreadLinkPickerShells();
  const projects = useProjects();
  const connected = useConnectedEnvironmentIds();
  const readable = useEnvironmentsWithScope(
    connected.map((id) => ({ environmentId: id })),
    AuthOrchestrationReadScope,
  );
  const localEnvironmentIds = readable.has(environmentId) ? [environmentId] : [];
  const otherEnvironmentIds = connected.filter((id) => id !== environmentId && readable.has(id));
  const environmentLabel = useEnvironmentLabel(environmentId) ?? gt("this environment");
  const [query, setQuery] = useState("");
  const [highlightedId, setHighlightedId] = useState<string | null>(null);
  // Mounts older settled threads matching the query, which shells may leave out.
  const localSearch = useThreadSearch(localEnvironmentIds, query, { titlesOnly: true });
  const otherSearch = useThreadSearch(otherEnvironmentIds, query, { titlesOnly: true });
  const projectNames = new Map(
    projects.map((project) => [
      scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
      project.title,
    ]),
  );
  const projectNameFor = (thread: ThreadShell) =>
    projectNames.get(scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)));
  const matches = threadLinkMatcher(query);
  const matchedThreads = filterSearchableThreads(threads).filter(
    (thread) =>
      readable.has(thread.environmentId) &&
      matches(`${thread.title} ${projectNameFor(thread) ?? ""}`),
  );
  const candidates = matchedThreads
    .filter((thread) => thread.environmentId === environmentId)
    .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const matchesElsewhere = matchedThreads.some((thread) => thread.environmentId !== environmentId);
  const searchStatus = localSearch.isPending
    ? gt("Searching…")
    : localSearch.failed
      ? gt("Search failed")
      : otherSearch.isPending && !matchesElsewhere
        ? gt("Searching…")
        : null;
  return (
    <Command
      mode="none"
      value={query}
      onValueChange={setQuery}
      onItemHighlighted={(value) => setHighlightedId(typeof value === "string" ? value : null)}
      aria-label={gt("Choose a thread")}
    >
      <CommandInput placeholder={gt("Search threads or projects...")} disabled={pending} />
      <CommandList className="max-h-80 overflow-y-auto">
        {candidates.length === 0 ? (
          <div role="status" className="px-3 py-6 text-center text-sm text-muted-foreground">
            {searchStatus ??
              (matchesElsewhere ? (
                query.trim() === "" ? (
                  <T>
                    No active threads on <Var>{environmentLabel}</Var>. Threads on other
                    environments can't be linked here.
                  </T>
                ) : (
                  <T>
                    No matching active threads on <Var>{environmentLabel}</Var>. Threads on other
                    environments can't be linked here.
                  </T>
                )
              ) : (
                <T>No active threads found.</T>
              ))}
          </div>
        ) : (
          candidates.map((thread) => {
            const linked = isLinked(thread);
            return (
              <CommandItem
                key={thread.id}
                value={thread.id}
                active={thread.id === highlightedId}
                activeTone="muted"
                className="cursor-default"
                disabled={pending || linked}
                onClick={() => onSelect(thread.id)}
              >
                <MessageSquareIcon aria-hidden className="size-4 shrink-0" />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="truncate" dir={textDirection(thread.title)}>
                    {thread.title || gt("Untitled thread")}
                  </span>
                  <span className="truncate text-xs text-muted-foreground" dir="auto">
                    {projectNameFor(thread)}
                  </span>
                </span>
                {linked ? (
                  <>
                    <CheckIcon aria-hidden className="size-3.5" />
                    <span className="text-xs text-muted-foreground">
                      <T context="thread is linked">Linked</T>
                    </span>
                  </>
                ) : null}
              </CommandItem>
            );
          })
        )}
      </CommandList>
    </Command>
  );
}
