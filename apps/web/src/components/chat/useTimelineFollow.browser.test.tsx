import { Profiler, useRef } from "react";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { fakeTimers, act, render } from "../../../test/render";
import { attachTimelineViewport } from "./timelineViewport";
import { useTimelineFollow } from "./useTimelineFollow";

function Timeline() {
  const legendListRef = useRef(null);
  const follow = useTimelineFollow({
    legendListRef,
    composerTimelineInset: 0,
    routeThreadKey: "follow-test",
    activeThreadKey: "follow-test",
    isServerThread: false,
    detailLoaded: true,
    conversationRows: [],
    workRows: [],
    threadStatus: "live",
    activeActivityRun: null,
    activeRunningTurnId: null,
    timelineEntries: [],
    timelineAnchorMessageId: null,
    setTimelineAnchor: () => {},
  });
  const viewport = useRef<ReturnType<typeof attachTimelineViewport> | null>(null);
  return (
    <div
      ref={(node) => {
        if (!node) return;
        const timeline = attachTimelineViewport(node);
        viewport.current = timeline;
        const detach = follow.attachTimelineViewport(timeline);
        return () => {
          detach();
          timeline.dispose();
        };
      }}
    >
      <output>{follow.timelineLiveFollowEnabled ? "Following" : "Released"}</output>
      <button type="button" onClick={() => viewport.current?.navigate({ releasesFollow: true })}>
        Navigate
      </button>
      <button type="button" onClick={() => follow.onIsAtEndChangeStable(false)}>
        Leave end
      </button>
    </div>
  );
}

it("skips a render when scrolling away from the end after follow was released", async () => {
  const onRender = vi.fn();
  await using screen = await render(
    <Profiler id="timeline" onRender={onRender}>
      <Timeline />
    </Profiler>,
    // The timeline probe has no routes.
    { router: false },
  );
  await userEvent.click(screen.getByRole("button", { name: "Navigate" }));
  await expect.element(screen.getByText("Released")).toBeVisible();

  const beforeScroll = onRender.mock.calls.length;
  using _timers = fakeTimers();
  const leaveEnd = screen.getByRole("button", { name: "Leave end" }).element() as HTMLButtonElement;
  await act(() => leaveEnd.click());
  expect(onRender).toHaveBeenCalledTimes(beforeScroll);
});
