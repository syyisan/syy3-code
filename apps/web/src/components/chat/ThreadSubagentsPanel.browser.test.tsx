import "~/index.css";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, NodeId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

const state = vi.hoisted(() => ({ projection: null as unknown }));

vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: null,
    isSuccess: false,
    isPending: false,
    error: null,
  })) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useReopenedRemoteTasks: () => new Set(),
  useSettledDelegations: (() => []) as never,
  useQuietThreadShell: (() => null) as never,
  useQuietThreadProjection: (() => ({ projection: state.projection })) as never,
  useDescendantSubagentShells: (() => []) as never,
  useProjects: (() => []) as never,
  useServerConfigs: (() => new Map([["environment", {}]])) as never,
  useHiddenThreadKeys: (() => new Set()) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentConnected: (() => false) as never,
  useEnvironmentProvidersIgnoringCheckedAt: (() => new Map()) as never,
}));
vi.mock(import("../ThreadRouteView"), () => ({ useOpenThreadFamily: () => {} }) as never);

import { render } from "../../../test/render";
import { ThreadSubagentsPanel } from "./ThreadSubagentsPanel";

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("parent");

it.each([
  {
    name: "the model and effort its run used, unconnected",
    record: { model: "gpt-5.4", executedEffort: { id: "reasoningEffort", value: "high" } },
    row: "GPT-5.4",
    tooltip: "GPT-5.4 · high",
  },
  {
    name: "the model that ran instead of the one asked for",
    record: { model: "gpt-5.4", executedModel: "gpt-5.4-mini" },
    row: "GPT-5.4-Mini",
    tooltip: "GPT-5.4-Mini",
  },
  {
    name: "no model for a record without one",
    record: { model: null },
    row: null,
    tooltip: "Not reported",
  },
])("shows on a remote subagent's row $name", async ({ record, row, tooltip }) => {
  const at = DateTime.makeUnsafe("2026-10-31T20:00:00.000Z");
  state.projection = {
    thread: { id: threadId, title: "Parent" },
    runs: [],
    subagents: [
      {
        id: NodeId.make("remote-agent"),
        threadId,
        runId: null,
        parentNodeId: NodeId.make("root"),
        origin: "app_owned",
        createdBy: "agent",
        driver: "remote",
        providerInstanceId: "codex",
        providerThreadId: null,
        childThreadId: null,
        nativeTaskRef: null,
        prompt: "Run remote task",
        title: "Remote task",
        status: "completed",
        result: "Found two problems",
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        remoteChild: {
          environmentId: EnvironmentId.make("remote-env"),
          threadId: ThreadId.make("remote-thread"),
          label: "Remote",
        },
        ...record,
      },
    ],
  };
  await using screen = await render(
    <div style={{ width: 320, height: 400 }}>
      <ThreadSubagentsPanel threadRef={scopeThreadRef(environmentId, threadId)} />
    </div>,
    { router: "/environment/parent" },
  );

  const listed = screen.getByRole("listitem");
  const meta = row === null ? "Found two problems" : `${row}· Found two problems`;
  // The elapsed time comes right before the row's second line.
  await vi.waitFor(() => expect(listed.element().textContent).toContain(`0s${meta}`));
  await userEvent.hover(screen.getByText("Remote task", { exact: true }));
  await vi.waitFor(() => {
    const popup = document.querySelector('[data-slot="tooltip-popup"]');
    expect(popup?.querySelector(".text-foreground\\/75")?.textContent).toBe(tooltip);
    expect(popup?.textContent).toContain("Read the thread on Remote");
  });
});
