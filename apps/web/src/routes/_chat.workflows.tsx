import { graphemePrefix } from "@t3tools/shared/graphemes";
import { createFileRoute } from "@tanstack/react-router";

import { readWorkflowPane } from "../components/workflows/workflowPane.logic";
import { WorkflowsPage, type WorkflowsSearch } from "../components/workflows/WorkflowsPage";

export const Route = createFileRoute("/_chat/workflows")({
  validateSearch: (raw: Record<string, unknown>): WorkflowsSearch => ({
    ...(typeof raw.env === "string" && raw.env ? { env: graphemePrefix(raw.env, 200) } : {}),
    ...(typeof raw.run === "string" && raw.run ? { run: graphemePrefix(raw.run, 200) } : {}),
    ...readWorkflowPane(raw.pane, raw.tab),
    ...(raw.definitions === "all"
      ? { definitions: "all" as const }
      : raw.definitions === true || raw.definitions === "true"
        ? { definitions: true }
        : {}),
    ...(typeof raw.file === "string" && raw.file ? { file: graphemePrefix(raw.file, 200) } : {}),
  }),
  component: WorkflowsPage,
});
