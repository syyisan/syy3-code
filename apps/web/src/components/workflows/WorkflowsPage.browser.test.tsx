import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const [laptop, buildBox] = [EnvironmentId.make("laptop"), EnvironmentId.make("build-box")];

vi.mock(import("@tanstack/react-router"), async (original) => {
  const actual = await original();
  // The test router has no workflows route to read the search from.
  return { ...actual, useSearch: (() => actual.useSearch({ strict: false })) as never };
});
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => laptop,
  useConnectedEnvironmentIds: () => [laptop, buildBox],
  useEnvironments: (() => ({
    environments: [
      { environmentId: laptop, label: "Laptop" },
      { environmentId: buildBox, label: "Build box" },
    ],
  })) as never,
}));
vi.mock(import("./useWorkflowEnvironmentIds"), () => ({
  useWorkflowEnvironmentIds: () => [laptop, buildBox],
  useWorkflowsStarting: () => false,
}));
vi.mock("./WorkflowDefinitionEditor", () => ({
  default: ({
    environmentId,
    file,
    onOpen,
  }: {
    readonly environmentId: string;
    readonly file: string | null;
    readonly onOpen: (file: string | null) => void;
  }) => (
    <button type="button" onClick={() => onOpen("deploy.ts")}>
      {file === null ? `Files on ${environmentId}` : `Editing ${file} on ${environmentId}`}
    </button>
  ),
}));

import { WorkflowsPage } from "./WorkflowsPage";

it("lists every server's definitions, opens a file on its own server, and goes back to all", async () => {
  await using screen = await render(<WorkflowsPage />, { router: "/workflows?definitions=all" });

  await expect.element(screen.getByText("Files on laptop")).toBeVisible();
  await screen.getByText("Files on build-box").click();

  await expect.element(screen.getByText("Editing deploy.ts on build-box")).toBeVisible();
  await expect.element(screen.getByText("Files on laptop")).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Definitions" }).click();
  await expect.element(screen.getByText("Files on laptop")).toBeVisible();
  await expect.element(screen.getByText("Files on build-box")).toBeVisible();
});
