import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { useRouter } from "@tanstack/react-router";
import type { ComponentProps } from "react";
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

// The page's part is the address: what the list names in it, and what Back then returns to.
vi.mock(import("./WorkflowInbox"), () => ({
  WorkflowInbox: ((props: ComponentProps<typeof WorkflowInbox>) => (
    <div>
      <p>{`Run ${props.selectedRunId} by ${props.selectedBy}, ${props.runOpen ? "open" : "asked"}`}</p>
      <button type="button" onClick={() => props.onPickRun("b", "pick-b")}>
        Pick b
      </button>
      <button type="button" onClick={() => props.onPickRun("c", "pick-c")}>
        Pick c
      </button>
      <button type="button" onClick={() => props.onOpenRunDetail("b")}>
        Open b
      </button>
      <button type="button" onClick={props.onCloseRunDetail}>
        Close run
      </button>
    </div>
  )) as never,
}));

import type { WorkflowInbox } from "./WorkflowInbox";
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

function HistoryLength() {
  const router = useRouter();
  return (
    <button
      type="button"
      onClick={(event) => (event.currentTarget.value = `${router.history.length}`)}
    >
      Steps
    </button>
  );
}

it("puts the picked run in the address without a step for Back, and closes the run that is open", async () => {
  await using screen = await render(
    <SidebarProvider>
      <HistoryLength />
      <WorkflowsPage />
    </SidebarProvider>,
    { router: "/workflows?env=laptop&view=queue" },
  );
  const steps = async () => {
    const button = screen.getByRole("button", { name: "Steps" });
    await button.click();
    return (button.element() as HTMLButtonElement).value;
  };
  const press = (name: string) => screen.getByRole("button", { name }).click();
  await expect.element(screen.getByText("Run null by null, asked")).toBeVisible();
  const before = await steps();
  await press("Pick b");
  await expect.element(screen.getByText("Run b by pick-b, asked")).toBeVisible();
  await press("Pick c");
  await expect.element(screen.getByText("Run c by pick-c, asked")).toBeVisible();
  expect(await steps()).toBe(before);

  // The run stays open as the list moves on; closing it keeps the run it moved on to.
  await press("Open b");
  await expect.element(screen.getByText("Run b by null, open")).toBeVisible();
  await press("Pick c");
  await expect.element(screen.getByText("Run c by pick-c, open")).toBeVisible();
  await press("Close run");
  await expect.element(screen.getByText(/^Run c by .*, asked$/)).toBeVisible();
});
