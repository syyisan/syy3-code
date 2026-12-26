import { graphemePrefix } from "@t3tools/shared/graphemes";
import { createFileRoute } from "@tanstack/react-router";

import { readWorkflowPane } from "../components/workflows/workflowPane.logic";
import { WorkflowsPage, type WorkflowsSearch } from "../components/workflows/WorkflowsPage";

const paramPrefix = (value: unknown) => {
  if (typeof value !== "string") return undefined;
  const prefix = graphemePrefix(value, 200);
  return prefix.trim() ? prefix : undefined;
};

export const Route = createFileRoute("/_chat/workflows")({
  validateSearch: (raw: Record<string, unknown>): WorkflowsSearch => ({
    // Always set so a number or blank in the URL cannot fall through from the unvalidated search.
    env: paramPrefix(raw.env),
    run: paramPrefix(raw.run),
    ...readWorkflowPane(raw.pane, raw.tab),
    ...(raw.definitions === "all"
      ? { definitions: "all" as const }
      : raw.definitions === true || raw.definitions === "true"
        ? { definitions: true }
        : {}),
    ...(raw.view === "queue" ? { view: "queue" as const } : {}),
    ...(raw.detail === "run" ? { detail: "run" as const } : {}),
    // Kept whole: a cut name would open, and save over, a different file.
    file: typeof raw.file === "string" && raw.file.trim() ? raw.file : undefined,
  }),
  component: WorkflowsPage,
});
