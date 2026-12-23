import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import { useRightPanelStore } from "../../rightPanelStore";
import { useFocusComposerOnThreadOpen } from "./useFocusComposerOnThreadOpen";

function ThreadProbe(props: { threadId: string }) {
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  useFocusComposerOnThreadOpen(
    scopeThreadRef(EnvironmentId.make("rename"), ThreadId.make(props.threadId)),
    root,
    true,
    false,
    () => composerRef.current?.focus(),
  );
  return (
    <div ref={setRoot}>
      <div data-sidebar-row="thread:beta">
        <input aria-label="Thread title" />
      </div>
      <textarea aria-label="Message" ref={composerRef} />
    </div>
  );
}

// regression: #27195 double-clicking another thread's row lost its rename field to the composer
it("keeps the sidebar rename input when a double-click opens another thread", async () => {
  // Focus lands immediately on mount and must not steal a rename input on the next frame either.
  using _frames = fakeTimers();
  await using screen = await render(<ThreadProbe threadId="alpha" />, {
    // A bare hook probe; nothing here navigates.
    router: false,
  });
  expect(document.activeElement).toBe(screen.getByRole("textbox", { name: "Message" }).element());

  const renameInput = screen.getByRole("textbox", { name: "Thread title" });
  renameInput.element().focus();
  await screen.rerender(<ThreadProbe threadId="beta" />);
  await act(() => vi.advanceTimersToNextFrame());
  await expect.element(renameInput).toHaveFocus();
});

function SideChatProbe(props: { threadId: string }) {
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  useFocusComposerOnThreadOpen(
    scopeThreadRef(EnvironmentId.make("side-focus"), ThreadId.make(props.threadId)),
    root,
    true,
    false,
    () => composerRef.current?.focus(),
  );
  return (
    <div ref={setRoot}>
      <div data-workspace-area="composer">
        <textarea aria-label="Message" ref={composerRef} />
      </div>
      {props.threadId === "main" ? (
        <div data-side-chat-pane="side">
          <div data-workspace-area="composer">
            <div aria-label="Side message" contentEditable role="textbox" />
          </div>
        </div>
      ) : null}
    </div>
  );
}

it("returns to the side chat's composer only while that side chat is still showing", async () => {
  const mainRef = scopeThreadRef(EnvironmentId.make("side-focus"), ThreadId.make("main"));
  useRightPanelStore.getState().openThread(mainRef, ThreadId.make("side"));
  await using screen = await render(<SideChatProbe threadId="main" />, { router: false });
  const message = screen.getByRole("textbox", { name: "Message", exact: true });
  const sideMessage = screen.getByRole("textbox", { name: "Side message" });
  await expect.element(message).toHaveFocus();
  sideMessage.element().focus();

  await screen.rerender(<SideChatProbe threadId="other" />);
  await expect.element(message).toHaveFocus();
  await screen.rerender(<SideChatProbe threadId="main" />);
  await expect.element(sideMessage).toHaveFocus();

  await screen.rerender(<SideChatProbe threadId="other" />);
  useRightPanelStore.getState().close(mainRef);
  await screen.rerender(<SideChatProbe threadId="main" />);
  await expect.element(message).toHaveFocus();
});
