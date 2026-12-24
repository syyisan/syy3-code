import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const environmentId = EnvironmentId.make("laptop");
const threadRef = scopeThreadRef(environmentId, ThreadId.make("step-thread"));
const state = vi.hoisted(() => ({
  family: { data: null, error: null, isPending: true, isSuccess: false } as object,
  held: [] as boolean[],
}));

vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: () => null,
}));
vi.mock(import("../../state/shell"), async (original) => ({
  ...(await original()),
  useEnvironmentShellStatus: () => "live" as const,
  useEnvironmentShellHasSnapshot: () => true,
}));
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => state.family) as never,
}));
vi.mock(import("./useWorkflowThreadOpen"), () => ({
  useWorkflowThreadOpen: () => ({ open: "direct" as const, label: "Laptop" }),
}));
vi.mock("../ThreadRouteView", () => ({
  useOpenThreadFamily: (_ref: unknown, missing: boolean) => void state.held.push(missing),
}));
vi.mock("../ChatView", () => ({ default: () => null }));

import WorkflowThreadPane from "./WorkflowThreadPane";

const pane = <WorkflowThreadPane viaEnvironmentId={environmentId} threadRef={threadRef} />;

it("reads a step thread the shell leaves out before saying it is gone", async () => {
  await using screen = await render(pane);
  await expect.element(screen.getByRole("status")).toHaveTextContent("Loading the thread…");
  expect(state.held.at(-1)).toBe(true);
});

it("says the thread is gone once its family has no such thread", async () => {
  state.family = { data: { threads: [] }, error: null, isPending: false, isSuccess: true };
  await using screen = await render(pane);
  await expect
    .element(screen.getByRole("status"))
    .toHaveTextContent("This thread is no longer there.");
});
