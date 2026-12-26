import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { SidebarProvider, useSidebar } from "../ui/sidebar";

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
  await using screen = await render(
    <SidebarProvider>
      <WorkflowsPage />
    </SidebarProvider>,
    { router: "/workflows?definitions=all" },
  );

  await expect.element(screen.getByText("Files on laptop")).toBeVisible();
  await screen.getByText("Files on build-box").click();

  await expect.element(screen.getByText("Editing deploy.ts on build-box")).toBeVisible();
  await expect.element(screen.getByText("Files on laptop")).not.toBeInTheDocument();

  await screen.getByRole("button", { name: "Definitions" }).click();
  await expect.element(screen.getByText("Files on laptop")).toBeVisible();
  await expect.element(screen.getByText("Files on build-box")).toBeVisible();
});

function OpenState() {
  const { open, setOpen } = useSidebar();
  return (
    <button type="button" onClick={() => setOpen(!open)}>
      {open ? "Sidebar open" : "Sidebar closed"}
    </button>
  );
}

it("takes the sidebar's width while it is open, without changing what is remembered", async () => {
  const key = "test_sidebar_open";
  localStorage.removeItem(key);
  await page.viewport(1280, 800);
  const app = (onWorkflows: boolean) => (
    <SidebarProvider storageKey={key}>
      <OpenState />
      {onWorkflows ? <WorkflowsPage /> : null}
    </SidebarProvider>
  );
  const router = "/workflows?definitions=all";
  await using screen = await render(app(true), { router });
  await expect.element(screen.getByText("Sidebar closed")).toBeVisible();
  // A reload here would open with it, as the person left it.
  expect(localStorage.getItem(key)).toBeNull();
  await screen.rerender(app(false));
  await expect.element(screen.getByText("Sidebar open")).toBeVisible();

  // Opened and closed by the person meanwhile, it stays as they put it.
  await screen.rerender(app(true));
  await screen.getByText("Sidebar closed").click();
  await screen.getByText("Sidebar open").click();
  await screen.rerender(app(false));
  await expect.element(screen.getByText("Sidebar closed")).toBeVisible();
  localStorage.removeItem(key);
});
