import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import { SharedTooltipProvider, SharedTooltipTrigger } from "./shared-tooltip";
import { Tooltip, TooltipPopup, TooltipScrollDismissArea, TooltipTrigger } from "./tooltip";

function TimelineAction({ shared }: { shared: boolean }) {
  if (shared) {
    return (
      <SharedTooltipProvider>
        <SharedTooltipTrigger label="Description" render={<button type="button" />}>
          Timeline action
        </SharedTooltipTrigger>
      </SharedTooltipProvider>
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger>Timeline action</TooltipTrigger>
      <TooltipPopup>Description</TooltipPopup>
    </Tooltip>
  );
}

it("allows pointer selection in a path tooltip opened by a direct trigger", async () => {
  const path = "/tmp/reports/quarterly-summary.png";
  await using screen = await render(
    <div className="p-20">
      <Tooltip>
        <TooltipTrigger>Quarterly summary</TooltipTrigger>
        <TooltipPopup variant="path">{path}</TooltipPopup>
      </Tooltip>
    </div>,
  );

  await userEvent.hover(screen.getByRole("button", { name: "Quarterly summary" }));
  const filename = page.getByText("quarterly-summary.png", { exact: true });
  await expect.element(filename).toBeVisible();
  const popup = filename.element().closest<HTMLElement>('[data-slot="tooltip-popup"]')!;
  await userEvent.tripleClick(popup);
  expect(window.getSelection()?.toString()).toBe(path);
  await expect.element(filename).toBeVisible();

  await commands.resetPointer();
  await expect.element(filename).not.toBeInTheDocument();
});

it.each([
  { shared: false, focus: "mouse", keptOpen: false },
  { shared: false, focus: "keyboard", keptOpen: true },
  { shared: true, focus: "mouse", keptOpen: false },
  { shared: true, focus: "keyboard", keptOpen: true },
])(
  "scrolling with a $focus-focused hovered trigger (shared: $shared) keeps it open: $keptOpen",
  async (c) => {
    const onScroll = vi.fn();
    await using screen = await render(
      <TooltipScrollDismissArea
        data-testid="timeline"
        onScrollCapture={onScroll}
        className="h-32 overflow-y-auto"
      >
        <TimelineAction shared={c.shared} />
        <div className="h-96" />
      </TooltipScrollDismissArea>,
    );
    const trigger = screen.getByRole("button", { name: "Timeline action" });
    if (c.focus === "mouse") {
      // A press closes the tooltip; hovering again reopens it with mouse focus kept.
      await userEvent.click(trigger);
      await userEvent.unhover(trigger);
    } else {
      await userEvent.keyboard("{Tab}");
    }
    await userEvent.hover(trigger);
    await expect.element(trigger).toHaveFocus();
    await expect.element(page.getByText("Description")).toBeVisible();

    // One pixel keeps the pointer over the trigger, so only the scroll can close it.
    screen.getByTestId("timeline").element().scrollTop = 1;
    await vi.waitFor(() => expect(onScroll).toHaveBeenCalledOnce());

    if (c.keptOpen) await expect.element(page.getByText("Description")).toBeVisible();
    else await expect.element(page.getByText("Description")).not.toBeInTheDocument();
  },
);

it("refreshes an open shared tooltip's label and links aria-describedby on focus", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger label="Copy code" render={<button type="button" />}>
        Copy
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );
  const trigger = screen.getByRole("button", { name: "Copy" });
  await userEvent.keyboard("{Tab}");
  await expect.element(trigger).toHaveFocus();
  const popup = page.getByText("Copy code");
  await expect.element(popup).toBeVisible();
  const popupId = trigger.element().getAttribute("aria-describedby");
  expect(popupId).toBeTruthy();
  expect(document.getElementById(popupId!)?.textContent).toBe("Copy code");

  await screen.rerender(
    <SharedTooltipProvider>
      <SharedTooltipTrigger label="Copied" render={<button type="button" />}>
        Copy
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );
  await expect.element(page.getByText("Copied")).toBeVisible();

  await userEvent.keyboard("{Tab}");
  await vi.waitFor(() => expect(trigger.element().getAttribute("aria-describedby")).toBeNull());
});

it("refreshes a pending shared tooltip if its label changes during the open delay", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger label="Copied" render={<button type="button" />}>
        Copy
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );
  const trigger = screen.getByRole("button", { name: "Copy" });
  await userEvent.hover(trigger);
  await screen.rerender(
    <SharedTooltipProvider>
      <SharedTooltipTrigger label="Copy code" render={<button type="button" />}>
        Copy
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );
  await expect.element(page.getByText("Copy code")).toBeVisible();
  expect(page.getByText("Copied").query()).toBeNull();
});

it("opens a shared tooltip in place the first time", async () => {
  await using _screen = await render(
    // Away from the corner the unpositioned popup sits in, so a slide from there is a real move.
    <div className="p-40">
      <SharedTooltipProvider>
        <SharedTooltipTrigger label="Description" render={<button type="button" />}>
          Target
        </SharedTooltipTrigger>
      </SharedTooltipProvider>
    </div>,
  );
  // Focus opens it at once, while a position transition would still be running.
  await userEvent.keyboard("{Tab}");
  await expect.element(page.getByText("Description")).toBeVisible();
  const moving = document
    .getAnimations()
    .filter((animation) => animation instanceof CSSTransition)
    .map((transition) => transition.transitionProperty)
    .filter((property) => ["top", "left", "right", "bottom", "transform"].includes(property));
  expect(moving).toEqual([]);
});

it("jumps between unlike shared tooltips instead of sliding across what is under the pointer", async () => {
  await using screen = await render(
    // The side card opens away from the other triggers, so it never covers them.
    <div className="flex gap-10 p-40">
      <SharedTooltipProvider>
        <SharedTooltipTrigger label="Snooze thread" render={<button type="button" />}>
          Snooze
        </SharedTooltipTrigger>
        <SharedTooltipTrigger label="Settle thread" render={<button type="button" />}>
          Settle
        </SharedTooltipTrigger>
        <SharedTooltipTrigger
          label="Thread details"
          side="right"
          align="start"
          variant="glass"
          render={<button type="button" />}
        >
          Thread
        </SharedTooltipTrigger>
      </SharedTooltipProvider>
    </div>,
  );
  const slides = () =>
    getComputedStyle(document.querySelector("[data-slot=tooltip-positioner]")!)
      .transitionProperty.split(", ")
      .some((property) => ["top", "left", "transform"].includes(property));

  await userEvent.hover(screen.getByRole("button", { name: "Thread" }));
  await expect.element(page.getByText("Thread details")).toBeVisible();

  await userEvent.hover(screen.getByRole("button", { name: "Snooze" }));
  await expect.element(page.getByText("Snooze thread")).toBeVisible();
  expect(slides()).toBe(false);

  await userEvent.hover(screen.getByRole("button", { name: "Settle" }));
  await expect.element(page.getByText("Settle thread")).toBeVisible();
  expect(slides()).toBe(true);
});

it("closes the shared tooltip when its open trigger is removed", async () => {
  const tree = (showReaction: boolean) => (
    <SharedTooltipProvider>
      {showReaction ? (
        <SharedTooltipTrigger label="Ada reacted" render={<button type="button" />}>
          Reaction
        </SharedTooltipTrigger>
      ) : null}
      <SharedTooltipTrigger label="Add reaction" render={<button type="button" />}>
        Add
      </SharedTooltipTrigger>
    </SharedTooltipProvider>
  );
  await using screen = await render(tree(true));
  await userEvent.keyboard("{Tab}");
  await expect.element(screen.getByRole("button", { name: "Reaction" })).toHaveFocus();
  await expect.element(page.getByText("Ada reacted")).toBeVisible();

  // A refresh drops the reaction under the pointer; a removed trigger fires no pointerleave.
  await screen.rerender(tree(false));
  await expect.element(page.getByText("Ada reacted")).not.toBeInTheDocument();
});

it("does not leave a focused trigger's tooltip as loose text after the page for screen readers", async () => {
  await using screen = await render(
    <main>
      <Tooltip>
        <TooltipTrigger>Context</TooltipTrigger>
        <TooltipPopup>91,325 of 1,000,000 tokens</TooltipPopup>
      </Tooltip>
      <p>End of page</p>
    </main>,
  );

  await userEvent.keyboard("{Tab}");
  await expect.element(screen.getByRole("button", { name: "Context" })).toHaveFocus();
  const details = page.getByText("91,325 of 1,000,000 tokens");
  await expect.element(details).toBeVisible();

  const popup = details.element();
  const end = screen.getByText("End of page").element();
  const followsPage = Boolean(
    end.compareDocumentPosition(popup) & Node.DOCUMENT_POSITION_FOLLOWING,
  );
  const exposed = popup.closest('[aria-hidden="true"]') === null;
  expect(followsPage && exposed).toBe(false);
});

it("describes a focused trigger with its tooltip, next to the trigger's own description", async () => {
  await using screen = await render(
    <>
      <p id="own">Own hint.</p>
      <Tooltip>
        <TooltipTrigger render={<button type="button" aria-describedby="own" />}>
          Context
        </TooltipTrigger>
        <TooltipPopup>
          <div className="flex flex-col">
            <span>14,102 cached</span>
            <span>Output: 4</span>
          </div>
        </TooltipPopup>
      </Tooltip>
      <button type="button">Next</button>
    </>,
  );

  const trigger = screen.getByRole("button", { name: "Context" });
  await userEvent.keyboard("{Tab}");
  await expect
    .element(trigger)
    .toHaveAccessibleDescription(/^Own hint\. 14,102 cached ?Output: 4$/);

  await userEvent.keyboard("{Tab}");
  await expect.element(trigger).toHaveAccessibleDescription("Own hint.");
});

it("keeps a popup's own links reachable by screen readers", async () => {
  await using screen = await render(
    <Tooltip>
      <TooltipTrigger>Issues</TooltipTrigger>
      <TooltipPopup interactive>
        <a href="#issue">Open issue</a>
      </TooltipPopup>
    </Tooltip>,
  );

  await userEvent.keyboard("{Tab}");
  await expect.element(page.getByRole("link", { name: "Open issue" })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Issues" }))
    .not.toHaveAttribute("aria-describedby");
});

it("restores an enclosing shared tooltip when moving off a nested trigger back onto it", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger
        label="Thread details"
        side="right"
        render={<div className="flex w-60 items-center justify-between p-2" />}
      >
        <span>Thread title</span>
        <SharedTooltipTrigger label="Settle thread" render={<button type="button" />}>
          Settle
        </SharedTooltipTrigger>
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );

  await userEvent.hover(screen.getByText("Thread title"));
  await expect.element(page.getByText("Thread details")).toBeVisible();

  await userEvent.hover(screen.getByRole("button", { name: "Settle" }));
  await expect.element(page.getByText("Settle thread")).toBeVisible();

  const title = screen.getByText("Thread title");
  await userEvent.hover(title);
  const details = page.getByText("Thread details");
  await expect.element(details).toBeVisible();

  // The moving popup can cross the pointer and uncover the title after the row has regained hover.
  using _timers = fakeTimers();
  details
    .element()
    .dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: title.element() }));
  await act(() => vi.runOnlyPendingTimersAsync());
  expect(title.element().parentElement!.hasAttribute("aria-describedby")).toBe(true);
});

it("keeps a pending parent restore when leaving a disabled nested sibling", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger
        label="Thread details"
        side="right"
        render={<div className="flex w-60 items-center justify-between gap-2 p-2" />}
      >
        <span>Thread title</span>
        <SharedTooltipTrigger label="Disabled action" disabled render={<span />}>
          Inactive
        </SharedTooltipTrigger>
        <SharedTooltipTrigger label="Settle thread" render={<button type="button" />}>
          Settle
        </SharedTooltipTrigger>
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );

  await userEvent.hover(screen.getByRole("button", { name: "Settle" }));
  await userEvent.hover(screen.getByText("Inactive"));
  await userEvent.hover(screen.getByText("Thread title"));
  await expect.element(page.getByText("Thread details")).toBeVisible();
});

it("closes a nested tooltip when exiting both nested and enclosing triggers directly", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <div className="flex flex-col gap-8 p-4">
        <SharedTooltipTrigger
          label="Thread details"
          side="right"
          render={<div className="flex w-60 items-center justify-between p-2" />}
        >
          <span>Thread title</span>
          <SharedTooltipTrigger label="Settle thread" render={<button type="button" />}>
            Settle
          </SharedTooltipTrigger>
        </SharedTooltipTrigger>
        <button type="button">Outside</button>
      </div>
    </SharedTooltipProvider>,
  );

  await userEvent.hover(screen.getByRole("button", { name: "Settle" }));
  await expect.element(page.getByText("Settle thread")).toBeVisible();

  await userEvent.hover(screen.getByRole("button", { name: "Outside" }));
  await expect.element(page.getByText("Settle thread")).not.toBeInTheDocument();
});
