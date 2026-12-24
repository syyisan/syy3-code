import "~/index.css";
import {
  EnvironmentId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type { CommandOutputView } from "@t3tools/client-runtime/state/command-output";
import { EMPTY_TERMINAL_OUTPUT } from "@t3tools/shared/terminalOutput";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
let useRealOutputPanel = false;
vi.mock(import("./CommandOutputPanel"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    useCommandOutputStreaming: () => true,
    CommandOutputPanel: (props) =>
      useRealOutputPanel ? (
        <actual.CommandOutputPanel {...props} />
      ) : (
        <div>Command output stream</div>
      ),
  };
});

const commandOutputResult = (result: AsyncResult.AsyncResult<CommandOutputView, never>) =>
  Atom.make(result);
const commandOutput = (text: string) =>
  commandOutputResult(
    AsyncResult.success({ output: { ...EMPTY_TERMINAL_OUTPUT, text }, running: true }),
  );
let commandOutputAtom = commandOutput("");
vi.mock(import("../../state/orchestration"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    orchestrationEnvironment: {
      ...actual.orchestrationEnvironment,
      v2: { ...actual.orchestrationEnvironment.v2, commandOutput: () => commandOutputAtom },
    },
  };
});

import { render } from "../../../test/render";
import { attentionNowItems, backgroundWorkNowItems } from "./ThreadActivityBanners";
import { ThreadNow, type ThreadNowItem } from "./ThreadNow";

it("opens full command details for short labels and keeps pending tasks current", async () => {
  const command = "python3 audit.py -j 6\n> scratch/audit.log 2>&1";
  const commandItem = (status: "running" | "completed") => ({
    id: TurnItemId.make("bash-1"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status,
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
    type: "command_execution" as const,
    input: command,
    output: "Command running in background with ID: native-task",
  });
  const view = (
    description?: string,
    status: "running" | "completed" = "completed",
    explicitItem = true,
  ) => (
    <ThreadNow
      attention={[]}
      syncPhase={null}
      goal={null}
      work={
        backgroundWorkNowItems({
          environmentId: EnvironmentId.make("test"),
          threadId: ThreadId.make("thread"),
          locale: undefined,
          tasks: [
            {
              taskId: "native-task",
              itemId: explicitItem ? TurnItemId.make("bash-1") : undefined,
              kind: "command",
              description,
              command,
              awaited: true,
            },
          ],
          turnItems: [
            commandItem(status),
            {
              ...commandItem("running"),
              id: TurnItemId.make("native-match"),
              nativeItemRef: {
                driver: ProviderDriverKind.make("codex"),
                nativeId: "native-task",
                strength: "strong",
              },
              ordinal: 2,
            },
          ],
          stopDisabled: false,
          stopping: false,
          onStop: async () => undefined,
          onOpenThread: () => undefined,
        }).background
      }
    />
  );
  await using screen = await render(view("Audit"));
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  await vi.waitFor(() => expect(page.getByRole("dialog").element().textContent).toContain(command));
  await expect.element(page.getByText("Command output stream")).not.toBeInTheDocument();

  await screen.rerender(view(command));
  await expect.element(page.getByRole("heading", { name: "Command", exact: true })).toBeVisible();
  await screen.rerender(view());
  await expect.element(page.getByRole("heading", { name: "Command", exact: true })).toBeVisible();

  await screen.rerender(view("Check remaining modules", "running"));
  await expect
    .element(page.getByRole("heading", { name: "Check remaining modules" }))
    .toBeVisible();
  await expect.element(page.getByText("Command output stream")).toBeVisible();
  await screen.rerender(view("Native fallback", "completed", false));
  await expect.element(page.getByText("Command output stream")).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
});

it("gives a subagent the same status as the background work line", async () => {
  await using screen = await render(
    <ThreadNow
      attention={[]}
      syncPhase={null}
      goal={null}
      work={
        backgroundWorkNowItems({
          environmentId: EnvironmentId.make("test"),
          threadId: ThreadId.make("thread"),
          locale: undefined,
          tasks: [
            {
              taskId: "subagent-task",
              kind: "subagent",
              description: "Review refactor diffs",
              childThreadId: ThreadId.make("child"),
            },
          ],
          turnItems: [],
          stopDisabled: false,
          stopping: false,
          onStop: async () => undefined,
          onOpenThread: () => undefined,
        }).background
      }
    />,
  );
  await expect.element(page.getByText("Waiting · Review refactor diffs")).toBeVisible();
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  await expect
    .element(page.getByRole("dialog").getByText("Waiting", { exact: true }))
    .toBeVisible();
});

it("offers to open a subagent running in a linked environment", async () => {
  const remoteItemId = TurnItemId.make("subagent-item-1");
  await using screen = await render(
    <ThreadNow
      attention={[]}
      syncPhase={null}
      goal={null}
      work={
        backgroundWorkNowItems({
          environmentId: EnvironmentId.make("mac"),
          threadId: ThreadId.make("parent"),
          locale: undefined,
          tasks: [
            {
              taskId: "remote-task",
              itemId: remoteItemId,
              kind: "subagent",
              description: "Implement Anzen",
            },
          ],
          turnItems: [
            {
              id: remoteItemId,
              threadId: ThreadId.make("parent"),
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "running",
              title: "Implement Anzen",
              startedAt: null,
              completedAt: null,
              updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
              type: "subagent",
              subagentId: NodeId.make("subagent-1"),
              origin: "app_owned",
              driver: ProviderDriverKind.make("remote"),
              providerInstanceId: ProviderInstanceId.make("remote"),
              childThreadId: null,
              remoteChild: {
                environmentId: EnvironmentId.make("boat"),
                threadId: ThreadId.make("remote-child"),
                label: "Boat",
              },
              prompt: "",
              result: null,
            },
          ],
          stopDisabled: false,
          stopping: false,
          onStop: async () => undefined,
          onOpenThread: () => undefined,
        }).background
      }
    />,
  );
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  await expect
    .element(page.getByRole("dialog").getByRole("button", { name: "Open subagent" }))
    .toBeVisible();
});

it("gives work only the user can finish its own line, with one Stop in all", async () => {
  const login = {
    taskId: "login",
    kind: "command" as const,
    description: "Log in to the registry",
    awaited: true as const,
    needsUserAction: true as const,
  };
  const server = { taskId: "server", kind: "command" as const, description: "Dev server" };
  const view = (
    tasks: Parameters<typeof backgroundWorkNowItems>[0]["tasks"],
    childInput: ThreadNowItem | null = null,
  ) => {
    const items = backgroundWorkNowItems({
      environmentId: EnvironmentId.make("test"),
      threadId: ThreadId.make("thread"),
      locale: undefined,
      tasks,
      turnItems: [],
      stopDisabled: false,
      stopping: false,
      onStop: async () => undefined,
      onOpenThread: () => undefined,
    });
    return (
      <ThreadNow
        attention={attentionNowItems({
          unresponsiveStop: null,
          userAction: items.userAction,
          childInput,
        })}
        syncPhase={null}
        goal={null}
        work={items.background}
      />
    );
  };
  await using screen = await render(view([server, login]));
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Waiting on you Log in to the registry");
  await expect.element(page.getByText("Running · Dev server")).toBeVisible();
  expect(page.getByRole("button", { name: "Stop", exact: true }).elements()).toHaveLength(1);

  await screen.rerender(view([login]));
  await expect.element(page.getByText("Running · Dev server")).not.toBeInTheDocument();
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Waiting on you Log in to the registry");
  expect(page.getByRole("button", { name: "Stop", exact: true }).elements()).toHaveLength(1);

  // A subagent's question stays in sight beside the thread's own waiting work.
  await screen.rerender(
    view([login], { id: "child-input:child", icon: null, title: "Subagent has a question" }),
  );
  await expect.poll(() => page.getByRole("alert").elements()).toHaveLength(2);
  const [waiting, question] = page.getByRole("alert").elements();
  expect(waiting?.textContent).toContain("Waiting on you");
  expect(question?.textContent).toContain("Subagent has a question");
});

const runningCommandView = (width: number) => (
  <div style={{ width }}>
    <ThreadNow
      attention={[]}
      syncPhase={null}
      goal={null}
      work={
        backgroundWorkNowItems({
          environmentId: EnvironmentId.make("test"),
          threadId: ThreadId.make("thread"),
          locale: undefined,
          tasks: [
            {
              taskId: "shell-task",
              itemId: TurnItemId.make("shell-item"),
              kind: "command",
              description: "sleep 600 && echo done",
              command: "sleep 600 && echo done",
              awaited: true,
            },
          ],
          // A running command whose output can stream, as OpenCode reports a background shell.
          turnItems: [
            {
              id: TurnItemId.make("shell-item"),
              threadId: ThreadId.make("thread"),
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              ordinal: 1,
              status: "running",
              title: null,
              startedAt: null,
              completedAt: null,
              updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
              type: "command_execution",
              input: "sleep 600 && echo done",
            },
          ],
          stopDisabled: false,
          stopping: false,
          onStop: async () => undefined,
          onOpenThread: () => undefined,
        }).background
      }
    />
  </div>
);

it("offers Details for a task the line already shows only when the line is cut off", async () => {
  await using screen = await render(runningCommandView(600));
  await expect.element(page.getByText("Waiting · sleep 600 && echo done")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Stop", exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Details", exact: true }))
    .not.toBeInTheDocument();

  await screen.rerender(runningCommandView(160));
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  await expect.element(page.getByRole("dialog").getByText("sleep 600 && echo done")).toBeVisible();
  await page.getByRole("button", { name: "Close", exact: true }).click();

  // Once the command prints, Details shows its output even when the line fits.
  commandOutputAtom = commandOutput("ready\n");
  await screen.rerender(runningCommandView(600));
  commandOutputAtom = commandOutput("");
  await screen.rerender(runningCommandView(601));
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  await expect.element(page.getByText("Command output stream")).toBeVisible();
});

it("offers Details when the command's output cannot load", async () => {
  commandOutputAtom = commandOutputResult(
    AsyncResult.failure(Cause.die(new Error("Connection lost"))),
  );
  useRealOutputPanel = true;
  onTestFinished(() => {
    useRealOutputPanel = false;
  });
  await using screen = await render(runningCommandView(600));
  await screen.getByRole("button", { name: "Details", exact: true }).click();
  await expect.element(page.getByText("Couldn't load output: Connection lost")).toBeVisible();
});

it("keeps the ticking timer out of the alert that says a task waits on you", async () => {
  await using _screen = await render(
    <ThreadNow
      work={null}
      goal={null}
      syncPhase={null}
      attention={[
        backgroundWorkNowItems({
          environmentId: EnvironmentId.make("test"),
          threadId: ThreadId.make("thread"),
          locale: "en",
          tasks: [
            {
              taskId: "sign-in",
              itemId: TurnItemId.make("sign-in-item"),
              kind: "command",
              description: "Wait for sign-in",
              awaited: true,
              needsUserAction: true,
            },
          ],
          turnItems: [
            {
              id: TurnItemId.make("sign-in-item"),
              threadId: ThreadId.make("thread"),
              runId: null,
              nodeId: null,
              providerThreadId: null,
              providerTurnId: null,
              nativeItemRef: {
                driver: ProviderDriverKind.make("claudeAgent"),
                nativeId: "sign-in",
                strength: "strong",
              },
              parentItemId: null,
              ordinal: 1,
              status: "running",
              title: null,
              startedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
              completedAt: null,
              updatedAt: DateTime.makeUnsafe("2026-11-09T00:00:00Z"),
              type: "command_execution",
              input: "wait-for-sign-in",
            },
          ],
          stopDisabled: false,
          stopping: false,
          onStop: async () => undefined,
          onOpenThread: () => undefined,
        }).userAction!,
      ]}
    />,
  );
  await expect
    .element(page.getByRole("alert").getByText("Waiting on you", { exact: false }))
    .toBeVisible();
  const timer = page.getByText(/^\d.*[dhms]$/);
  await expect.element(timer).toBeVisible();
  // Every tick inside an alert is announced again.
  expect(timer.element().closest("[aria-live], [role]")?.getAttribute("role")).not.toBe("alert");
});
