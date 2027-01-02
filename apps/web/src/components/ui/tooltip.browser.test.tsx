import { useState } from "react";
import { createPortal } from "react-dom";
import { expect, it, vi } from "vite-plus/test";
import { commands, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../../test/render";
import { useThreadPopoutStore } from "~/threadPopoutStore";
import { openTestPopout } from "../../../test/popoutWindow";
import { DialogWindow } from "../DialogWindow";
import { Dialog, DialogPopup, DialogTitle } from "./dialog";
import { Popover, PopoverPopup, PopoverTrigger } from "./popover";
import { SharedTooltipDelay, SharedTooltipProvider, SharedTooltipTrigger } from "./shared-tooltip";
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

it.each([false, true])(
  "keeps a popup's own links reachable by screen readers (shared: %s)",
  async (shared) => {
    const link = <a href="#issue">Open issue</a>;
    await using screen = await render(
      shared ? (
        <SharedTooltipProvider>
          <SharedTooltipTrigger label={link} interactive render={<button type="button" />}>
            Issues
          </SharedTooltipTrigger>
        </SharedTooltipProvider>
      ) : (
        <Tooltip>
          <TooltipTrigger>Issues</TooltipTrigger>
          <TooltipPopup interactive>{link}</TooltipPopup>
        </Tooltip>
      ),
    );

    await userEvent.keyboard("{Tab}");
    await expect.element(page.getByRole("link", { name: "Open issue" })).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Issues" }))
      .not.toHaveAttribute("aria-describedby");
  },
);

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

it("opens the next menu item's tooltip when the menu moves focus to it", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <button type="button">Open menu</button>
      <div role="menu" className="flex flex-col items-start p-4">
        {[
          { item: "Rename", width: "w-32" },
          { item: "Archive", width: "w-48" },
        ].map(({ item, width }) => (
          // A menu focuses the item under the pointer as it moves, blurring the one it left.
          <SharedTooltipTrigger
            key={item}
            hoverable
            label={`${item} hint`}
            side="right"
            sideOffset={40}
            className="h-24"
            render={
              <button
                type="button"
                role="menuitem"
                className={`h-6 ${width}`}
                onPointerMove={(event) => event.currentTarget.focus()}
              />
            }
          >
            {item}
          </SharedTooltipTrigger>
        ))}
      </div>
    </SharedTooltipProvider>,
  );

  // Opened by a click, so focus that follows the pointer is not keyboard focus.
  await userEvent.click(screen.getByRole("button", { name: "Open menu" }));
  await userEvent.hover(screen.getByRole("menuitem", { name: "Rename" }));
  await expect.element(page.getByText("Rename hint")).toBeVisible();
  // Archive's wider end lies on the way to Rename's popup, so Archive waits behind the safe polygon.
  const archive = screen.getByRole("menuitem", { name: "Archive" });
  await userEvent.hover(archive, { position: { x: 150, y: 2 } });
  await expect.element(page.getByText("Archive hint")).toBeVisible();
});

it("keeps a held side popup in place when its trigger moves as the pointer enters the popup", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <div className="group flex w-64 justify-end p-2">
        {/* Like a sidebar row whose hover actions push its badge aside, then hide when the row loses hover.
            The badge moves less than half its width, so the pointer stays on it and off the popup. */}
        <SharedTooltipTrigger
          label="Linked pull request"
          interactive
          side="right"
          align="start"
          sideOffset={0}
          holdPositionOnExit
          render={<button type="button" className="w-24 group-hover:mr-8" />}
        >
          Badge
        </SharedTooltipTrigger>
      </div>
    </SharedTooltipProvider>,
  );

  const trigger = screen.getByRole("button", { name: "Badge" });
  await userEvent.hover(trigger);
  const label = page.getByText("Linked pull request");
  await expect.element(label).toBeVisible();
  const popup = label.element().closest<HTMLElement>('[data-slot="tooltip-popup"]')!;
  const triggerLeft = trigger.element().getBoundingClientRect().left;
  await vi.waitFor(() =>
    expect(popup.getBoundingClientRect().left).toBeCloseTo(
      trigger.element().getBoundingClientRect().right,
      0,
    ),
  );
  const popupLeft = popup.getBoundingClientRect().left;

  await userEvent.hover(popup);
  await vi.waitFor(() =>
    expect(trigger.element().getBoundingClientRect().left).toBeGreaterThan(triggerLeft),
  );
  await expect.element(label).toBeVisible();
  await vi.waitFor(() => expect(document.getAnimations()).toEqual([]));
  expect(popup.getBoundingClientRect().left).toBeCloseTo(popupLeft, 0);
});

it("does not swallow the wheel when the pointer rests on a tooltip over a scrolling list", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <div data-testid="list" className="h-48 w-64 overflow-y-auto">
        <div className="h-24" />
        <SharedTooltipTrigger hoverable label="Snooze thread" render={<button type="button" />}>
          Snooze
        </SharedTooltipTrigger>
        <div className="h-96" />
      </div>
    </SharedTooltipProvider>,
  );
  const list = screen.getByTestId("list").element();
  const label = page.getByText("Snooze thread");
  await userEvent.hover(screen.getByRole("button", { name: "Snooze" }));
  await expect.element(label).toBeVisible();

  await userEvent.hover(label);
  await commands.pointerWheel(60);

  // Either the list scrolls, or the tooltip gets out of the way of the next notch.
  await vi.waitFor(() => expect(list.scrollTop > 0 || label.query() === null).toBe(true));
});

it("keeps a tooltip open while the wheel scrolls its own content", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger
        hoverable
        label={
          <div data-testid="links" className="h-16 overflow-y-auto">
            <div className="h-96">Linked pull requests</div>
          </div>
        }
        render={<button type="button" />}
      >
        Badge
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );
  await userEvent.hover(screen.getByRole("button", { name: "Badge" }));
  const links = page.getByTestId("links");
  await expect.element(links).toBeVisible();

  await userEvent.hover(links);
  await commands.pointerWheel(60);

  await vi.waitFor(() => expect(links.element().scrollTop).toBeGreaterThan(0));
  await expect.element(links).toBeVisible();
  expect(links.element().closest("[data-open]")).not.toBeNull();
});

it("shows a disabled-reason tooltip on a disabled trigger that opts in", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger
        label="Unavailable on another environment"
        disabled={false}
        render={<div role="option" aria-disabled="true" {...({ disabled: true } as object)} />}
      >
        Disabled item
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );

  await userEvent.hover(screen.getByRole("option", { name: "Disabled item" }));
  await expect.element(page.getByText("Unavailable on another environment")).toBeVisible();
});

function OpensSaveUnderPointer() {
  const [open, setOpen] = useState(false);
  return (
    <SharedTooltipProvider>
      {open ? (
        <SharedTooltipTrigger
          label="Save to composer"
          render={<button type="button" className="h-10 w-40" />}
        >
          Save
        </SharedTooltipTrigger>
      ) : (
        <button type="button" className="h-10 w-40" onClick={() => setOpen(true)}>
          Cite
        </button>
      )}
    </SharedTooltipProvider>
  );
}

it("waits for the pointer to move before opening on a trigger that appears under it", async () => {
  await using screen = await render(<OpensSaveUnderPointer />);
  {
    using _timers = fakeTimers();
    await userEvent.click(screen.getByRole("button", { name: "Cite" }));
    const save = screen.getByRole("button", { name: "Save" }).element();
    expect(save.matches(":hover")).toBe(true);
    await act(() => vi.advanceTimersByTime(1_000));
    expect(document.querySelector('[data-slot="tooltip-popup"]')).toBeNull();
  }

  await userEvent.hover(screen.getByRole("button", { name: "Save" }), {
    position: { x: 10, y: 10 },
  });
  await expect.element(page.getByText("Save to composer")).toBeVisible();
});

it("follows SharedTooltipDelay for the hover delay", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipDelay value={150}>
        <SharedTooltipTrigger label="Thread details" render={<button type="button" />}>
          Thread
        </SharedTooltipTrigger>
      </SharedTooltipDelay>
    </SharedTooltipProvider>,
  );
  using _timers = fakeTimers();
  // The faked clock starts at zero, which reads as just after another tooltip closed.
  vi.advanceTimersByTime(1_000);
  // userEvent.hover() moves the faked clock itself when the browser is slow.
  const button = screen.getByRole("button", { name: "Thread" }).element();
  for (const type of ["pointerover", "pointermove"]) {
    button.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: "mouse" }));
  }
  await act(() => vi.advanceTimersByTime(149));
  expect(page.getByText("Thread details").query()).toBeNull();
  await act(() => vi.advanceTimersByTime(1));
  expect(page.getByText("Thread details").query()).not.toBeNull();
});

it("closes when its open trigger becomes disabled, and opens once enabled under the pointer", async () => {
  const tree = (disabled: boolean) => (
    <SharedTooltipProvider>
      <SharedTooltipTrigger label="Full name" disabled={disabled} render={<button type="button" />}>
        Name
      </SharedTooltipTrigger>
    </SharedTooltipProvider>
  );
  await using screen = await render(tree(true));
  await userEvent.hover(screen.getByRole("button", { name: "Name" }));
  await screen.rerender(tree(false));
  await expect.element(page.getByText("Full name")).toBeVisible();
  await screen.rerender(tree(true));
  await expect.element(page.getByText("Full name")).not.toBeInTheDocument();
});

it.each(["top", "bottom"] as const)(
  "clicks the neighbouring row through a %s label that covers it",
  async (side) => {
    const onOpen = vi.fn();
    await using screen = await render(
      <SharedTooltipProvider>
        <div className="flex w-60 flex-col py-20">
          {["First", "Second", "Third"].map((name) => (
            <div key={name} className="flex h-9">
              <button type="button" className="flex-1" onClick={() => onOpen(name)}>
                {name}
              </button>
              <SharedTooltipTrigger
                label="Snooze thread"
                side={side}
                render={<button type="button" className="w-12" aria-label={`Snooze ${name}`} />}
              />
            </div>
          ))}
        </div>
      </SharedTooltipProvider>,
    );
    await userEvent.hover(screen.getByRole("button", { name: "Snooze Second" }));
    const label = page.getByText("Snooze thread");
    await expect.element(label).toBeVisible();
    await vi.waitFor(() => expect(document.getAnimations()).toEqual([]));

    const name = side === "top" ? "First" : "Third";
    const row = screen.getByRole("button", { name, exact: true });
    const box = row.element().getBoundingClientRect();
    const popup = label.element().closest('[data-slot="tooltip-popup"]')!.getBoundingClientRect();
    const x = (Math.max(box.left, popup.left) + Math.min(box.right, popup.right)) / 2;
    const y = (Math.max(box.top, popup.top) + Math.min(box.bottom, popup.bottom)) / 2;
    expect(popup.left).toBeLessThan(box.right);
    await userEvent.click(row, { position: { x: x - box.left, y: y - box.top }, timeout: 2_000 });
    expect(onOpen).toHaveBeenCalledExactlyOnceWith(name);
  },
);

it.each([
  { kind: "text", props: {}, pressable: false },
  { kind: "path", props: { variant: "path" as const }, pressable: true },
  { kind: "interactive", props: { interactive: true }, pressable: true },
  { kind: "hoverable", props: { hoverable: true }, pressable: true },
])("keeps a popover open when its trigger's $kind tooltip is pressed", async (c) => {
  const onOpenChange = vi.fn();
  const onUnder = vi.fn();
  await using _screen = await render(
    <SharedTooltipProvider>
      <Popover defaultOpen onOpenChange={onOpenChange}>
        <PopoverTrigger>Options</PopoverTrigger>
        <PopoverPopup>
          <div className="flex w-60">
            <SharedTooltipTrigger
              label="Copies-the-link"
              side="right"
              render={<button type="button" />}
              {...c.props}
            >
              Copy
            </SharedTooltipTrigger>
            <button type="button" className="flex-1" onClick={onUnder}>
              Under
            </button>
          </div>
        </PopoverPopup>
      </Popover>
    </SharedTooltipProvider>,
  );
  const copy = page.getByRole("button", { name: "Copy" });
  await userEvent.hover(copy);
  const label = page.getByText("Copies-the-link");
  await expect.element(label).toBeVisible();
  await vi.waitFor(() => expect(document.getAnimations()).toEqual([]));
  const popup = label.element().closest('[data-slot="tooltip-popup"]')!;
  const under = page.getByRole("button", { name: "Under" });
  if (c.pressable) {
    await userEvent.click(popup);
    expect(onUnder).not.toHaveBeenCalled();
    await expect.element(label).toBeVisible();
  } else {
    const box = popup.getBoundingClientRect();
    const underBox = under.element().getBoundingClientRect();
    await userEvent.click(under, {
      position: { x: (box.left + box.right) / 2 - underBox.left, y: underBox.height / 2 },
      timeout: 2_000,
    });
    expect(onUnder).toHaveBeenCalledOnce();
  }
  expect(onOpenChange).not.toHaveBeenCalled();
  expect(copy.element().closest('[data-slot="popover-popup"]')).toHaveAttribute("data-open");
});

it("still closes a popover when the page beside its tooltip is pressed", async () => {
  await using _screen = await render(
    <SharedTooltipProvider>
      <Popover defaultOpen>
        <PopoverTrigger>Options</PopoverTrigger>
        <PopoverPopup>
          <button type="button">Copy</button>
        </PopoverPopup>
      </Popover>
      <p className="pt-60">Page</p>
    </SharedTooltipProvider>,
  );
  await expect.element(page.getByRole("button", { name: "Copy" })).toBeVisible();
  await userEvent.click(page.getByText("Page"));
  await expect.element(page.getByRole("button", { name: "Copy" })).not.toBeInTheDocument();
});

it("shows a nested button's own tooltip on keyboard focus, not the card around it", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger label="Thread details" render={<div role="group" tabIndex={0} />}>
        Thread
        <SharedTooltipTrigger label="Snooze thread" render={<button type="button" />}>
          Snooze
        </SharedTooltipTrigger>
        <button type="button">Plain</button>
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );
  await userEvent.keyboard("{Tab}");
  await expect.element(page.getByText("Thread details")).toBeVisible();

  await userEvent.keyboard("{Tab}");
  const snooze = screen.getByRole("button", { name: "Snooze" });
  await expect.element(snooze).toHaveFocus();
  await expect.element(page.getByText("Snooze thread")).toBeVisible();
  await expect.element(snooze).toHaveAttribute("aria-describedby");
  expect(page.getByText("Thread details").query()).toBeNull();
  expect(screen.getByRole("group").element()).not.toHaveAttribute("aria-describedby");
});

it("ignores focus and the pointer in a popup drawn outside the trigger", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <SharedTooltipTrigger label="Thread details" render={<div />}>
        Thread
        {createPortal(<button type="button">Rename</button>, document.body)}
      </SharedTooltipTrigger>
    </SharedTooltipProvider>,
  );
  using _timers = fakeTimers();
  const rename = page.getByRole("button", { name: "Rename" });
  await userEvent.keyboard("{Tab}");
  await expect.element(rename).toHaveFocus();
  await userEvent.hover(rename);
  await act(() => vi.advanceTimersByTime(1_000));
  expect(page.getByText("Thread details").query()).toBeNull();
  await userEvent.hover(screen.getByText("Thread"));
  await act(() => vi.advanceTimersByTime(1_000));
  expect(page.getByText("Thread details").query()).not.toBeNull();
});

it("Escape on a focused trigger closes its tooltip and leaves the dialog open", async () => {
  await using _screen = await render(
    <SharedTooltipProvider>
      <Dialog defaultOpen>
        <DialogPopup>
          <DialogTitle>Commit</DialogTitle>
          <SharedTooltipTrigger label="Copies the link" render={<button type="button" />}>
            Copy
          </SharedTooltipTrigger>
        </DialogPopup>
      </Dialog>
    </SharedTooltipProvider>,
  );
  const dialog = page.getByRole("dialog", { name: "Commit" });
  await expect.element(dialog).toBeVisible();
  const copy = page.getByRole("button", { name: "Copy" });
  // Tab from the page into the dialog, so the focus shows and opens the tooltip.
  await vi.waitFor(async () => {
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(copy.element());
  });
  const label = page.getByText("Copies the link");
  await expect.element(label).toBeVisible();

  const composing = new KeyboardEvent("keydown", {
    key: "Escape",
    isComposing: true,
    bubbles: true,
    cancelable: true,
  });
  await act(() => void copy.element().dispatchEvent(composing));
  expect(composing.defaultPrevented).toBe(false);
  await expect.element(label).toBeVisible();

  await userEvent.keyboard("{Escape}");
  await expect.element(label).not.toBeInTheDocument();
  await expect.element(dialog).toHaveAttribute("data-open");
  await userEvent.keyboard("{Escape}");
  await expect.element(dialog).not.toBeInTheDocument();
});

it("leaves Escape to the focused field while its tooltip is open", async () => {
  const onEscape = vi.fn();
  await using _screen = await render(
    <SharedTooltipProvider>
      <Popover defaultOpen>
        <PopoverTrigger>Options</PopoverTrigger>
        <PopoverPopup>
          <SharedTooltipTrigger
            label="Records a shortcut"
            render={
              <input
                aria-label="Shortcut"
                onKeyDown={(event) => {
                  if (event.key !== "Escape") return;
                  event.stopPropagation();
                  onEscape();
                }}
              />
            }
          />
        </PopoverPopup>
      </Popover>
    </SharedTooltipProvider>,
  );
  const field = page.getByRole("textbox", { name: "Shortcut" });
  (field.element() as HTMLElement).focus();
  await userEvent.hover(field);
  await expect.element(page.getByText("Records a shortcut")).toBeVisible();
  await userEvent.keyboard("{Escape}");
  expect(onEscape).toHaveBeenCalledOnce();
  await expect.element(field).toBeVisible();
});

it("opens in the window its dialog is drawn in", async () => {
  using popout = openTestPopout();
  const popups = popout.document.createElement("div");
  popout.document.body.append(popups);
  Object.assign(useThreadPopoutStore.getState().popouts[0]!, { popups });
  useThreadPopoutStore.setState({ workingKey: "test-popout" });
  using _working = {
    [Symbol.dispose]: () => useThreadPopoutStore.setState({ workingKey: null }),
  };
  await using _screen = await render(
    <SharedTooltipProvider>
      {popout.draw(
        <DialogWindow onWindowClosed={() => {}}>
          <SharedTooltipTrigger label="Copies the link" render={<button type="button" />}>
            Copy
          </SharedTooltipTrigger>
        </DialogWindow>,
      )}
    </SharedTooltipProvider>,
  );
  const copy = popout.document.querySelector("button")!;
  await act(() => {
    copy.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    copy.dispatchEvent(new PointerEvent("pointermove", { bubbles: true }));
  });
  await vi.waitFor(() => expect(popups.textContent).toBe("Copies the link"));
});
