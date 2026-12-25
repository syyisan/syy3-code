import type { ChildThreadApproval } from "@t3tools/client-runtime/state/thread-requests";
import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  respond: vi.fn(),
  approvalsAtom: null as unknown,
  canWriteSettings: true,
}));

vi.mock("../../state/session", async (original) => ({
  ...(await original<typeof import("../../state/session")>()),
  useEnvironmentScope: (_: unknown, scope: string) =>
    scope !== "settings:write" || state.canWriteSettings,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.respond }));
vi.mock("../../state/threads", () => ({
  childThreadApprovalsAtom: () => state.approvalsAtom,
  threadEnvironment: { respondToApproval: {} },
}));

import { ChildThreadApprovals } from "./ChildThreadApprovals";

function setup() {
  state.respond.mockReset();
  state.respond
    .mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("Child environment offline"))))
    .mockResolvedValueOnce(AsyncResult.success(undefined));
  const thread = {
    environmentId: EnvironmentId.make("child-env"),
    threadId: ThreadId.make("child"),
  };
  state.approvalsAtom = Atom.make<ReadonlyArray<ChildThreadApproval>>([
    {
      thread,
      title: "Compile task",
      approval: {
        requestId: RuntimeRequestId.make("approval"),
        requestKind: "command",
        detail: "Run compiler",
        createdAt: "2026-11-01T00:00:00.000Z",
        responseCapability: "live",
      },
    },
  ]);
  return thread;
}

it("shows a failed decision and clears the error when the user retries", async () => {
  const thread = setup();
  await using screen = await render(
    <ChildThreadApprovals threadRef={thread} onOpenThread={() => {}} />,
  );
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Child environment offline");
  await screen.getByRole("button", { name: "Approve", exact: true }).click();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});

it("shows the runtime mode reset hint beside thread-scoped approval options", async () => {
  const thread = setup();
  state.respond.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.approvalsAtom = Atom.make<ReadonlyArray<ChildThreadApproval>>([
    {
      thread,
      title: "Antigravity child",
      approval: {
        requestId: RuntimeRequestId.make("agy-approval"),
        requestKind: "command",
        detail: "git status",
        createdAt: "2026-11-01T00:00:00.000Z",
        options: [
          { decision: "accept", label: "Allow once" },
          { decision: "acceptForSession", label: "Allow for this thread", resetOnModeChange: true },
          { decision: "decline", label: "Deny" },
          { decision: "cancel", label: "Cancel" },
        ],
        responseCapability: "live",
      },
    },
  ]);
  await using screen = await render(
    <ChildThreadApprovals threadRef={thread} onOpenThread={() => {}} />,
  );
  await expect.element(screen.getByText("git status")).toBeVisible();
  await screen.getByRole("button", { name: "More approval options" }).click();
  await expect
    .element(screen.getByRole("menuitem", { name: "Allow for this thread" }))
    .toBeVisible();
  await expect
    .element(
      screen.getByText(
        "Switching the permission mode clears approvals remembered for this thread.",
      ),
    )
    .toBeVisible();
});

it.each([true, false])(
  "offers a project approval only with permission to change settings: %s",
  async (canWriteSettings) => {
    const thread = setup();
    state.canWriteSettings = canWriteSettings;
    state.approvalsAtom = Atom.make<ReadonlyArray<ChildThreadApproval>>([
      {
        thread,
        title: "Codex child",
        approval: {
          requestId: RuntimeRequestId.make("t3-tool"),
          requestKind: "mcp-elicitation",
          detail: "delegate_task",
          createdAt: "2026-11-01T00:00:00.000Z",
          options: [
            { decision: "accept", label: "Allow once" },
            { decision: "acceptForSession", label: "Allow for this session" },
            { decision: "acceptAlways", label: "Always allow in this project", scope: "project" },
            { decision: "decline", label: "Deny" },
          ],
          responseCapability: "live",
        },
      },
    ]);
    await using screen = await render(
      <ChildThreadApprovals threadRef={thread} onOpenThread={() => {}} />,
    );
    await screen.getByRole("button", { name: "More approval options" }).click();
    await expect
      .element(screen.getByRole("menuitem", { name: "Allow for this session" }))
      .toBeVisible();
    const always = screen.getByRole("menuitem", {
      name: "Always allow in this project",
      exact: true,
    });
    expect(always.elements()).toHaveLength(canWriteSettings ? 1 : 0);
    if (canWriteSettings) {
      await expect
        .element(always)
        .toHaveAccessibleDescription(
          "Allows every future call to this tool, whatever its arguments.",
        );
      // In the menu itself: a tooltip never opens on touch.
      await expect
        .element(always.getByText("Allows every future call to this tool, whatever its arguments."))
        .toBeVisible();
    }
    state.canWriteSettings = true;
  },
);
