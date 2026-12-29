import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type OrchestrationV2Run,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { fakeTimers, render } from "../../../test/render";
import { composerTargetKey, useComposerDraftStore } from "../../composerDraftStore";
import type { Thread } from "../../types";
import {
  ComposerReplySuggestions,
  REPLY_SUGGESTION_SEND_DELAY_SECONDS,
} from "./ComposerReplySuggestions";
import { useReplySuggestions } from "./useReplySuggestions";

const envId = EnvironmentId.make("env-reply-suggestions");
const threadA = "env-reply-suggestions:thread-a";
const threadB = "env-reply-suggestions:thread-b";
const run1 = RunId.make("run-reply-1");
const run2 = RunId.make("run-reply-2");

it("counts down 5 seconds, announces text and seconds, and sends once without double-send", async () => {
  const onSendReply = vi.fn().mockResolvedValue(true);
  const onDismiss = vi.fn();

  await using screen = await render(
    <ComposerReplySuggestions
      threadKey={threadA}
      runId={run1}
      replies={["OK", "Wait"]}
      canSend
      onSendReply={onSendReply}
      onDismiss={onDismiss}
    />,
    // Pure banner component without route navigation.
    { router: false },
  );
  await expect.element(screen.getByRole("region", { name: "Suggested replies" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "OK" })).toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Wait" })).toBeVisible();

  using _timers = fakeTimers();

  // Rapid double-click must only start one countdown and send one message.
  const okButton = screen.getByRole("button", { name: "OK" }).element() as HTMLButtonElement;
  okButton.click();
  okButton.click();

  const status = screen.getByRole("status");
  await expect
    .element(status)
    .toHaveTextContent(`Sending "OK" in ${REPLY_SUGGESTION_SEND_DELAY_SECONDS} seconds`);
  await expect
    .element(screen.getByText(`Sending in ${REPLY_SUGGESTION_SEND_DELAY_SECONDS}s`))
    .toBeVisible();
  await expect.element(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();

  for (let second = REPLY_SUGGESTION_SEND_DELAY_SECONDS - 1; second >= 1; second -= 1) {
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onSendReply).not.toHaveBeenCalled();
    await expect.element(screen.getByText(`Sending in ${second}s`)).toBeVisible();
  }
  await expect
    .element(status)
    .toHaveTextContent(`Sending "OK" in ${REPLY_SUGGESTION_SEND_DELAY_SECONDS} seconds`);

  await vi.advanceTimersByTimeAsync(1_000);
  expect(onSendReply).toHaveBeenCalledTimes(1);
  expect(onSendReply).toHaveBeenCalledWith("OK", run1);
  await expect.element(status).toHaveTextContent('Sent "OK"');

  await vi.advanceTimersByTimeAsync(10_000);
  expect(onSendReply).toHaveBeenCalledTimes(1);
});

it("supports keyboard selection and cancels via Cancel button or Escape", async () => {
  const onSendReply = vi.fn().mockResolvedValue(true);

  await using screen = await render(
    <ComposerReplySuggestions
      threadKey={threadA}
      runId={run1}
      replies={["OK", "Wait"]}
      canSend
      onSendReply={onSendReply}
      onDismiss={vi.fn()}
    />,
    // Pure banner component without route navigation.
    { router: false },
  );
  await expect.element(screen.getByRole("button", { name: "OK" })).toBeVisible();

  using _timers = fakeTimers();

  const okButton = screen.getByRole("button", { name: "OK" }).element() as HTMLButtonElement;
  okButton.focus();
  await userEvent.keyboard("{Enter}");

  await expect.element(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  await userEvent.keyboard("{Escape}");

  await expect.element(screen.getByRole("status")).toHaveTextContent('Cancelled sending "OK"');
  await expect.element(screen.getByRole("button", { name: "OK" })).toBeVisible();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(onSendReply).not.toHaveBeenCalled();

  // Select again and cancel with the Cancel button.
  await userEvent.click(screen.getByRole("button", { name: "Wait" }));
  await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await expect.element(screen.getByRole("status")).toHaveTextContent('Cancelled sending "Wait"');
  await vi.advanceTimersByTimeAsync(10_000);
  expect(onSendReply).not.toHaveBeenCalled();
});

it("cancels pending send on thread switch, new turn, another message send, or unmount", async () => {
  const onSendReply = vi.fn().mockResolvedValue(true);

  await using screen = await render(
    <ComposerReplySuggestions
      threadKey={threadA}
      runId={run1}
      replies={["OK"]}
      canSend
      cancelTrigger={0}
      onSendReply={onSendReply}
      onDismiss={vi.fn()}
    />,
    // Pure banner component without route navigation.
    { router: false },
  );
  await expect.element(screen.getByRole("button", { name: "OK" })).toBeVisible();

  using _timers = fakeTimers();

  // 1. Thread switch cancels countdown.
  await userEvent.click(screen.getByRole("button", { name: "OK" }));
  await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
  await vi.advanceTimersByTimeAsync(2_000);
  await screen.rerender(
    <ComposerReplySuggestions
      threadKey={threadB}
      runId={run1}
      replies={["OK"]}
      canSend
      cancelTrigger={0}
      onSendReply={onSendReply}
      onDismiss={vi.fn()}
    />,
  );
  await vi.advanceTimersByTimeAsync(10_000);
  expect(onSendReply).not.toHaveBeenCalled();

  // 2. Sending another message (cancelTrigger increments) cancels countdown.
  await userEvent.click(screen.getByRole("button", { name: "OK" }));
  await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
  await vi.advanceTimersByTimeAsync(2_000);
  await screen.rerender(
    <ComposerReplySuggestions
      threadKey={threadB}
      runId={run1}
      replies={["OK"]}
      canSend
      cancelTrigger={1}
      onSendReply={onSendReply}
      onDismiss={vi.fn()}
    />,
  );
  await vi.advanceTimersByTimeAsync(10_000);
  expect(onSendReply).not.toHaveBeenCalled();

  // 3. New turn (runId changes) cancels countdown.
  await userEvent.click(screen.getByRole("button", { name: "OK" }));
  await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
  await vi.advanceTimersByTimeAsync(2_000);
  await screen.rerender(
    <ComposerReplySuggestions
      threadKey={threadB}
      runId={run2}
      replies={["OK"]}
      canSend
      cancelTrigger={1}
      onSendReply={onSendReply}
      onDismiss={vi.fn()}
    />,
  );
  await vi.advanceTimersByTimeAsync(10_000);
  expect(onSendReply).not.toHaveBeenCalled();

  // 4. Unmounting (closing screen) cancels countdown.
  await userEvent.click(screen.getByRole("button", { name: "OK" }));
  await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
  await vi.advanceTimersByTimeAsync(2_000);
  await screen.unmount();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(onSendReply).not.toHaveBeenCalled();
});

it("disables reply buttons for read-only users without send permission", async () => {
  const onSendReply = vi.fn().mockResolvedValue(true);

  await using screen = await render(
    <ComposerReplySuggestions
      threadKey={threadA}
      runId={run1}
      replies={["OK", "Wait"]}
      canSend={false}
      sendDisabledReason="You do not have permission to send messages in this environment."
      onSendReply={onSendReply}
      onDismiss={vi.fn()}
    />,
    // Pure banner component without route navigation.
    { router: false },
  );

  const okButton = screen.getByRole("button", { name: "OK" });
  const waitButton = screen.getByRole("button", { name: "Wait" });
  await expect.element(okButton).toBeDisabled();
  await expect.element(waitButton).toBeDisabled();

  using _timers = fakeTimers();
  (okButton.element() as HTMLButtonElement).click();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(onSendReply).not.toHaveBeenCalled();
});

it("leaves composer draft text and attachments untouched when sending a suggested reply", async () => {
  const draftTarget = {
    environmentId: envId,
    threadId: ThreadId.make("thread-draft-preserve"),
  };
  useComposerDraftStore.getState().setPrompt(draftTarget, "Unsent work-in-progress draft");
  useComposerDraftStore.getState().addImages(draftTarget, [
    {
      type: "image",
      id: "img-1",
      name: "diagram.png",
      mimeType: "image/png",
      sizeBytes: 128,
      previewUrl: "blob:diagram",
      file: new File(["png"], "diagram.png", { type: "image/png" }),
    },
  ]);

  const onSendReply = vi.fn().mockResolvedValue(true);
  await using screen = await render(
    <ComposerReplySuggestions
      threadKey={`${envId}:${draftTarget.threadId}`}
      runId={run1}
      replies={["OK"]}
      canSend
      onSendReply={onSendReply}
      onDismiss={vi.fn()}
    />,
    // Pure banner component without route navigation.
    { router: false },
  );
  await expect.element(screen.getByRole("button", { name: "OK" })).toBeVisible();

  using _timers = fakeTimers();
  await userEvent.click(screen.getByRole("button", { name: "OK" }));
  await expect.element(screen.getByText("Sending in 5s")).toBeVisible();
  for (let second = REPLY_SUGGESTION_SEND_DELAY_SECONDS - 1; second >= 1; second -= 1) {
    await vi.advanceTimersByTimeAsync(1_000);
    await expect.element(screen.getByText(`Sending in ${second}s`)).toBeVisible();
  }
  await vi.advanceTimersByTimeAsync(1_000);

  expect(onSendReply).toHaveBeenCalledTimes(1);
  expect(onSendReply).toHaveBeenCalledWith("OK", run1);

  const draft = useComposerDraftStore.getState().draftsByThreadKey[composerTargetKey(draftTarget)];
  expect(draft?.prompt).toBe("Unsent work-in-progress draft");
  expect(draft?.images).toHaveLength(1);
  expect(draft?.images[0]?.id).toBe("img-1");

  useComposerDraftStore.getState().clearDraftThread(draftTarget);
});

it("keeps dismissed reply suggestions hidden across remounts for the same run", async () => {
  const dismissRunId = RunId.make("run-dismiss-persist");
  const now = DateTime.makeUnsafe("2026-04-20T00:00:00.000Z");
  const completedRun: OrchestrationV2Run = {
    id: dismissRunId,
    threadId: ThreadId.make("thread-dismiss"),
    ordinal: 1,
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "claude-sonnet" },
    providerThreadId: null,
    userMessageId: MessageId.make("msg-1"),
    rootNodeId: NodeId.make("node-1"),
    activeAttemptId: null,
    status: "completed",
    requestedAt: now,
    startedAt: now,
    completedAt: now,
    checkpointId: null,
    contextHandoffId: null,
    replySuggestions: {
      replies: ["OK", "Wait"],
      updatedAt: "2026-04-20T00:00:00.000Z",
    },
  };
  const thread = {
    id: completedRun.threadId,
    latestRun: {
      runId: dismissRunId,
      status: "completed" as const,
      startedAt: "2026-04-20T00:00:00.000Z",
    },
  } as unknown as Thread;

  function Harness() {
    const { suggestions, dismiss } = useReplySuggestions(envId, thread, [completedRun]);
    if (suggestions === null) return <div data-testid="empty">none</div>;
    return (
      <ComposerReplySuggestions
        threadKey="env:thread-dismiss"
        runId={suggestions.runId}
        replies={suggestions.replies}
        canSend
        onSendReply={vi.fn()}
        onDismiss={dismiss}
      />
    );
  }

  {
    await using screen = await render(<Harness />, { router: false });
    await expect.element(screen.getByRole("button", { name: "OK" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Dismiss suggested replies" }));
    await expect.element(screen.getByTestId("empty")).toBeVisible();
  }

  // Remounting for the same run keeps the dismissed state.
  {
    await using remounted = await render(<Harness />, { router: false });
    await expect.element(remounted.getByTestId("empty")).toBeVisible();
  }
});

it("permanently discards countdown on permission loss, disconnect, or A -> B -> A switch", async () => {
  const onSendReply = vi.fn().mockResolvedValue(true);

  await using screen = await render(
    <ComposerReplySuggestions
      threadKey={threadA}
      runId={run1}
      replies={["OK"]}
      canSend
      isConnected
      onSendReply={onSendReply}
      onDismiss={vi.fn()}
    />,
    { router: false },
  );
  await expect.element(screen.getByRole("button", { name: "OK" })).toBeVisible();

  using _timers = fakeTimers();

  // 1. Losing and regaining permission must NOT resume countdown.
  await userEvent.click(screen.getByRole("button", { name: "OK" }));
  await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
  await vi.advanceTimersByTimeAsync(2_000);
  await screen.rerender(
    <ComposerReplySuggestions
      threadKey={threadA}
      runId={run1}
      replies={["OK"]}
      canSend={false}
      isConnected
      onSendReply={onSendReply}
      onDismiss={vi.fn()}
    />,
  );
  await screen.rerender(
    <ComposerReplySuggestions
      threadKey={threadA}
      runId={run1}
      replies={["OK"]}
      canSend
      isConnected
      onSendReply={onSendReply}
      onDismiss={vi.fn()}
    />,
  );
  await expect.element(screen.getByRole("button", { name: "OK" })).toBeVisible();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(onSendReply).not.toHaveBeenCalled();

  // 2. Switching A -> B -> A must NOT resume countdown.
  await userEvent.click(screen.getByRole("button", { name: "OK" }));
  await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
  await vi.advanceTimersByTimeAsync(2_000);
  await screen.rerender(
    <ComposerReplySuggestions
      threadKey={threadB}
      runId={run1}
      replies={["OK"]}
      canSend
      isConnected
      onSendReply={onSendReply}
      onDismiss={vi.fn()}
    />,
  );
  await screen.rerender(
    <ComposerReplySuggestions
      threadKey={threadA}
      runId={run1}
      replies={["OK"]}
      canSend
      isConnected
      onSendReply={onSendReply}
      onDismiss={vi.fn()}
    />,
  );
  await expect.element(screen.getByRole("button", { name: "OK" })).toBeVisible();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(onSendReply).not.toHaveBeenCalled();

  // 3. Disconnecting and reconnecting must NOT resume countdown.
  await userEvent.click(screen.getByRole("button", { name: "OK" }));
  await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
  await vi.advanceTimersByTimeAsync(2_000);
  await screen.rerender(
    <ComposerReplySuggestions
      threadKey={threadA}
      runId={run1}
      replies={["OK"]}
      canSend
      isConnected={false}
      onSendReply={onSendReply}
      onDismiss={vi.fn()}
    />,
  );
  await screen.rerender(
    <ComposerReplySuggestions
      threadKey={threadA}
      runId={run1}
      replies={["OK"]}
      canSend
      isConnected
      onSendReply={onSendReply}
      onDismiss={vi.fn()}
    />,
  );
  await expect.element(screen.getByRole("button", { name: "OK" })).toBeVisible();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(onSendReply).not.toHaveBeenCalled();
});

it("yields Escape to open menus, dialogs, IME, and inner handlers instead of capturing on window", async () => {
  const onSendReply = vi.fn().mockResolvedValue(true);

  await using screen = await render(
    <div>
      <div
        data-testid="inner-layer"
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.key === "Escape") event.preventDefault();
        }}
      >
        inner
      </div>
      <ComposerReplySuggestions
        threadKey={threadA}
        runId={run1}
        replies={["OK"]}
        canSend
        onSendReply={onSendReply}
        onDismiss={vi.fn()}
      />
    </div>,
    { router: false },
  );
  await expect.element(screen.getByRole("button", { name: "OK" })).toBeVisible();

  using _timers = fakeTimers();
  await userEvent.click(screen.getByRole("button", { name: "OK" }));
  await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeVisible();

  // An inner element's Escape handler must run before any window listener (no window capture).
  const inner = screen.getByTestId("inner-layer").element() as HTMLElement;
  inner.focus();
  inner.dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
  );
  await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeVisible();

  // An open menu popup takes Escape priority.
  const menu = document.createElement("div");
  menu.setAttribute("data-slot", "menu-popup");
  menu.setAttribute("data-open", "");
  document.body.append(menu);
  try {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
    await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeVisible();
  } finally {
    menu.remove();
  }

  // IME composition Escape (keyCode 229) must not cancel.
  const imeEvent = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  Object.defineProperty(imeEvent, "keyCode", { value: 229 });
  window.dispatchEvent(imeEvent);
  await expect.element(screen.getByRole("button", { name: "Cancel" })).toBeVisible();

  // Plain Escape with no open layer and focus outside inner-layer cancels.
  (screen.getByRole("button", { name: "Cancel" }).element() as HTMLButtonElement).focus();
  await userEvent.keyboard("{Escape}");
  await expect.element(screen.getByRole("button", { name: "OK" })).toBeVisible();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(onSendReply).not.toHaveBeenCalled();
});

it("tracks deadline under render stalls, announces only start/cancel/result, and wraps long labels", async () => {
  const longReply = "Continue with the migration and run the targeted server tests before pushing";
  const onSendReply = vi
    .fn()
    .mockResolvedValueOnce({ ok: false, reason: "This suggested reply is no longer available." })
    .mockResolvedValueOnce({ ok: true });

  await using screen = await render(
    <div style={{ width: "220px" }}>
      <ComposerReplySuggestions
        threadKey={threadA}
        runId={run1}
        replies={[longReply]}
        canSend
        onSendReply={onSendReply}
        onDismiss={vi.fn()}
      />
    </div>,
    { router: false },
  );

  const replyButton = screen
    .getByRole("button", { name: longReply })
    .element() as HTMLButtonElement;
  const computed = window.getComputedStyle(replyButton);
  expect(computed.whiteSpace).toBe("normal");
  expect(computed.textOverflow).not.toBe("ellipsis");

  using _timers = fakeTimers();
  await userEvent.click(screen.getByRole("button", { name: longReply }));

  const status = screen.getByRole("status");
  await expect
    .element(status)
    .toHaveTextContent(`Sending "${longReply}" in ${REPLY_SUGGESTION_SEND_DELAY_SECONDS} seconds`);

  // Intermediate visual ticks must NOT change the screen-reader status announcement.
  await vi.advanceTimersByTimeAsync(1_000);
  await expect.element(screen.getByText("Sending in 4s")).toBeVisible();
  await expect
    .element(status)
    .toHaveTextContent(`Sending "${longReply}" in ${REPLY_SUGGESTION_SEND_DELAY_SECONDS} seconds`);

  // Simulate a 3.5s main-thread stall; one more 1s tick passes the 5s deadline and sends immediately.
  vi.setSystemTime(Date.now() + 3_500);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(onSendReply).toHaveBeenCalledTimes(1);

  // Rejection reason is announced and shown cleanly.
  await expect.element(status).toHaveTextContent("This suggested reply is no longer available.");
  await expect
    .element(screen.getByText("This suggested reply is no longer available.").nth(1))
    .toBeVisible();
});
