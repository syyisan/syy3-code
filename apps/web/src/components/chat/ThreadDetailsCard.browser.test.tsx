import { StrictMode, useState } from "react";
import { EnvironmentId, ProjectId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { startWorkspaceFocusIn } from "../../lib/workspaceFocus";
import { act, render } from "../../../test/render";
import { selectThreadPanelOpen, useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadDetailsCard } from "./ThreadDetailsCard";
import { ThreadRepositorySections } from "./ThreadRepositorySections";
import { useThreadRepositoryPinsStore } from "../../threadRepositoryPinsStore";

vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: () => ({ data: null, error: null }) as never,
}));

const threadA: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread-a"),
};
const threadB: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread-b"),
};
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;

function setup() {
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => anchor.remove(),
  };
}

const popoverOpen = (threadRef: ScopedThreadRef) =>
  selectThreadPanelOpen(
    useRightPanelStore.getState().threadPanelVisibilityByThreadKey,
    threadRef,
    "popover",
  );

function Card({
  threadRef,
  inline,
  fixture,
  rows = 1,
  automationRows = 0,
  serverOverflowRows = 0,
  compactHeight = 50,
  topInset = 0,
  onMeasure = () => {},
}: {
  threadRef: ScopedThreadRef;
  inline: boolean;
  fixture: ReturnType<typeof setup>;
  /** Rows of 100px shown at full density. */
  rows?: number;
  /** What the rows take at the other densities. */
  compactHeight?: number;
  /** The find bar's height over the card. */
  topInset?: number;
  /** Rows of 100px in an automations list shown at full density. */
  automationRows?: number;
  /** Rows of 100px that expanded server lists add, which density ignores. */
  serverOverflowRows?: number;
  onMeasure?: () => void;
}) {
  return (
    // The web root renders in StrictMode, which re-runs ref callbacks on every mount.
    <StrictMode>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          measureDetailsCard: onMeasure,
          detailsCardTopInset: topInset,
          detailsCardWidth: 280,
          preferredDetailsCard: placement,
          detailsCardPlacement: inline ? placement : null,
        }}
      >
        <ThreadDetailsCard
          threadRef={threadRef}
          anchor={fixture.anchor}
          handle={fixture.handle}
          contentKey={String(rows)}
        >
          {(density) => (
            <>
              <p style={{ height: density === "full" ? rows * 100 : compactHeight }}>
                Details for {threadRef.threadId}
              </p>
              <button type="button">Details action</button>
              {density === "full" && automationRows > 0 ? (
                <section data-thread-automations-panel style={{ height: automationRows * 100 }} />
              ) : null}
              {density === "full" && serverOverflowRows > 0 ? (
                <div
                  data-thread-details-server-overflow
                  style={{ height: serverOverflowRows * 100 }}
                />
              ) : null}
            </>
          )}
        </ThreadDetailsCard>
      </ChatCanvasContext>
    </StrictMode>
  );
}

it("stays open once opened", async () => {
  using fixture = setup();
  await using _screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", true));
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
  expect(popoverOpen(threadB)).toBe(true);
});

it("moves an open popover inline, and does not reopen it on the way back", async () => {
  using fixture = setup();
  await using screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  const panels = useRightPanelStore.getState();
  panels.setThreadPanelOpen(threadB, "inline", false);
  await act(() => panels.setThreadPanelOpen(threadB, "popover", true));
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();

  await screen.rerender(<Card threadRef={threadB} inline fixture={fixture} />);
  await expect.element(page.getByRole("region", { name: "Thread details" })).toBeVisible();
  expect(popoverOpen(threadB)).toBe(false);

  await screen.rerender(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  await act(() => panels.setThreadPanelOpen(threadB, "popover", true));
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
});

it("keeps keyboard focus in a card that turns inline after it took focus", async () => {
  using fixture = setup();
  using cleanup = new DisposableStack();
  cleanup.defer(startWorkspaceFocusIn(document));
  let fitInline = () => {};
  function MeasuredCard() {
    const [measured, setMeasured] = useState(false);
    return (
      <>
        <button
          type="button"
          onClick={() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", true)}
        >
          Toggle details
        </button>
        <Card
          threadRef={threadB}
          inline={measured}
          fixture={fixture}
          onMeasure={() => {
            fitInline = () => setMeasured(true);
          }}
        />
      </>
    );
  }
  useRightPanelStore.getState().setThreadPanelOpen(threadB, "inline", false);
  await using _screen = await render(<MeasuredCard />);
  page.getByRole("button", { name: "Toggle details" }).element().focus();
  await userEvent.keyboard("{Enter}");

  const action = page.getByRole("button", { name: "Details action" });
  await expect.element(action).toHaveFocus();
  await act(() => fitInline());
  await vi.waitFor(() => {
    expect(document.querySelector('[data-slot="popover-popup"]')).toBeNull();
    expect(action.element().closest('[data-thread-details-panel="inline"]')).not.toBeNull();
    expect(document.activeElement).toBe(action.element());
  });
});

it("removes the leaving thread's popup on a thread switch", async () => {
  using fixture = setup();
  await using screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  await act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", true));
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();

  await screen.rerender(<Card threadRef={threadA} inline={false} fixture={fixture} />);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  await expect.element(page.getByText("Details for thread-a")).not.toBeInTheDocument();
});

it("reopens after a normal close", async () => {
  using fixture = setup();
  await using _screen = await render(<Card threadRef={threadB} inline={false} fixture={fixture} />);
  const setOpen = (open: boolean) =>
    act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", open));
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
  await setOpen(false);
  await expect.element(page.getByText("Details for thread-b")).not.toBeInTheDocument();
  await setOpen(true);
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
});

it("returns to full density when hidden items make the content fit", async () => {
  using fixture = setup();
  await using screen = await render(<Card threadRef={threadB} inline fixture={fixture} rows={6} />);
  const card = page.getByRole("region", { name: "Thread details" });
  await expect.element(card).toHaveAttribute("data-density", "compact");

  await screen.rerender(<Card threadRef={threadB} inline fixture={fixture} rows={2} />);
  await expect.element(card).toHaveAttribute("data-density", "full");
});

it("keeps full density when many automations make the content tall", async () => {
  using fixture = setup();
  await using _screen = await render(
    <Card threadRef={threadB} inline fixture={fixture} rows={2} automationRows={6} />,
  );
  await expect.element(page.getByText("Details for thread-b")).toBeVisible();
  await expect
    .element(page.getByRole("region", { name: "Thread details" }))
    .toHaveAttribute("data-density", "full");
});

it("stays full while expanded server rows overflow", async () => {
  using fixture = setup();
  await using _screen = await render(
    <Card threadRef={threadB} inline fixture={fixture} rows={2} serverOverflowRows={4} />,
  );
  await expect
    .element(page.getByRole("region", { name: "Thread details" }))
    .toHaveAttribute("data-density", "full");
});

it("keeps the repository list reachable after Show more expands it", async () => {
  using fixture = setup();
  using _pins = {
    [Symbol.dispose]() {
      for (let index = 1; index <= 30; index++)
        useThreadRepositoryPinsStore.getState().unpin(threadB, `/repos/repo-${index}`);
    },
  };
  for (let index = 1; index <= 30; index++) {
    useThreadRepositoryPinsStore
      .getState()
      .pin(threadB, { repositoryPath: `/repos/repo-${index}`, name: `repo-${index}` });
  }
  await using _screen = await render(
    <StrictMode>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          measureDetailsCard: () => {},
          detailsCardTopInset: 0,
          detailsCardWidth: 280,
          preferredDetailsCard: placement,
          detailsCardPlacement: placement,
        }}
      >
        <ThreadDetailsCard
          threadRef={threadB}
          anchor={fixture.anchor}
          handle={fixture.handle}
          contentKey="repositories"
        >
          {(density) =>
            // As ThreadDetailsPanel does, essential density drops the repository section.
            density === "essential" ? null : (
              <ThreadRepositorySections
                environmentId={threadB.environmentId}
                threadId={threadB.threadId}
                projectId={ProjectId.make("project")}
                isServerThread={false}
                threadCwd="/repos"
                taskFolder={null}
                reachesTracked
                onTaskFolderChange={() => {}}
                explainsEmpty={false}
                showActions={false}
              />
            )
          }
        </ThreadDetailsCard>
      </ChatCanvasContext>
    </StrictMode>,
  );
  await page.getByRole("button", { name: "Show 26 more" }).click();

  await expect.element(page.getByRole("button", { name: "Show fewer" })).toBeVisible();
  await expect
    .element(page.getByRole("region", { name: "Thread details" }))
    .not.toHaveAttribute("data-density", "essential");
});

it.for([0, 48])(
  "opens below the title bar when the window is too low for it (find bar: %i)",
  async (topInset) => {
    // The size limits are in the styles. Loaded here, as the tests above run without them.
    await import("~/index.css");
    using fixture = setup();
    const size = { width: window.innerWidth, height: window.innerHeight };
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(size.width, size.height),
    };
    await page.viewport(900, 440);
    fixture.anchor.current.style.cssText = "position:fixed;inset:0 0 auto 200px;height:52px";
    await using _screen = await render(
      <Card
        threadRef={threadB}
        inline={false}
        fixture={fixture}
        rows={6}
        compactHeight={420}
        topInset={topInset}
      />,
    );
    await act(() => useRightPanelStore.getState().setThreadPanelOpen(threadB, "popover", true));
    const action = page.getByRole("button", { name: "Details action" });
    await expect.element(action).toBeInTheDocument();
    await vi.waitFor(() => {
      const card = document.querySelector("[data-thread-details-card]")!.getBoundingClientRect();
      expect(card.top).toBeGreaterThanOrEqual(52 + topInset);
      expect(card.bottom).toBeLessThanOrEqual(440);
    });
    action.element().scrollIntoView();
    await expect.element(action).toBeInViewport({ ratio: 1 });
  },
);
