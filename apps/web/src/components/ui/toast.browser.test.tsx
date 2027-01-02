import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AnchoredToastProvider, ToastProvider, toastManager } from "./toast";

describe("toastManager", () => {
  it("shows a toast added before any provider mounted", async () => {
    toastManager.add({ type: "info", title: "Raised before the first render" });

    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);

    await expect.element(page.getByText("Raised before the first render")).toBeVisible();
  });

  it("exposes one Notifications landmark when both toast providers mount", async () => {
    await using _screen = await render(
      <ToastProvider>
        <AnchoredToastProvider>{null}</AnchoredToastProvider>
      </ToastProvider>,
    );

    const notifications = page.getByRole("region", { name: "Notifications" });
    await expect.element(notifications.first()).toBeInTheDocument();
    expect(
      notifications.elements(),
      "only the corner toast viewport should be a Notifications landmark",
    ).toHaveLength(1);
    await expect.element(notifications).toHaveAttribute("data-slot", "toast-viewport");

    const anchoredViewport = document.querySelector("[data-slot=toast-viewport-anchored]");
    expect(anchoredViewport).toHaveAttribute("aria-live", "polite");
  });

  it("lets a long error toast expand and collapse", async () => {
    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);
    const description = "The peer refused the link. ".repeat(12).trim();
    const toastId = toastManager.add({
      type: "error",
      title: "Could not link",
      description,
      timeout: 0,
    });
    using _cleanup = {
      [Symbol.dispose]() {
        toastManager.close(toastId);
      },
    };

    const showMore = page.getByRole("button", { name: "Show more" });
    await expect.element(showMore).toHaveAttribute("aria-expanded", "false");
    await showMore.click();
    await expect
      .element(page.getByRole("button", { name: "Show less" }))
      .toHaveAttribute("aria-expanded", "true");
  });

  it("keeps a toast visible and reachable among toasts of threads that are not open", async () => {
    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);
    const ids: ReturnType<typeof toastManager.add>[] = [];
    using _cleanup = {
      [Symbol.dispose]() {
        for (const id of ids) toastManager.close(id);
      },
    };
    const addElsewhere = (index: number) =>
      ids.push(
        toastManager.add({
          type: "error",
          title: `Elsewhere ${index}`,
          timeout: 0,
          data: {
            threadRef: {
              environmentId: EnvironmentId.make("local"),
              threadId: ThreadId.make(`elsewhere-${index}`),
            },
          },
        }),
      );
    ids.push(toastManager.add({ type: "error", title: "Older error", timeout: 0 }));
    for (const index of [1, 2, 3]) addElsewhere(index);

    const older = page.getByRole("dialog", { name: "Older error" });
    await expect.element(older).toBeInTheDocument();
    expect(older.element()).not.toHaveAttribute("data-limited");

    ids.push(toastManager.add({ type: "error", title: "Newer error", timeout: 0 }));
    const newer = page.getByRole("dialog", { name: "Newer error" });
    await expect.element(newer).toBeVisible();
    await userEvent.keyboard("{F6}");
    await userEvent.keyboard("{Tab}");
    await expect.element(newer).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await expect.element(older).toHaveFocus();
  });

  it("consumes Escape when dismissing a focused toast", async () => {
    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);
    const toastId = toastManager.add({ type: "info", title: "Escape toast", timeout: 0 });
    const escapeEvents: KeyboardEvent[] = [];
    let bubbledToWindow = 0;
    const onCaptureKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") escapeEvents.push(event);
    };
    const onBubbleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") bubbledToWindow += 1;
    };
    window.addEventListener("keydown", onCaptureKeyDown, true);
    window.addEventListener("keydown", onBubbleKeyDown);
    using _cleanup = {
      [Symbol.dispose]() {
        window.removeEventListener("keydown", onCaptureKeyDown, true);
        window.removeEventListener("keydown", onBubbleKeyDown);
        toastManager.close(toastId);
      },
    };

    const toast = page.getByRole("dialog", { name: "Escape toast" });
    await toast.click();
    await expect.element(toast).toHaveFocus();

    await userEvent.keyboard("{Escape}");

    await expect.element(toast).not.toBeInTheDocument();
    await vi.waitFor(() => {
      expect(escapeEvents).toHaveLength(1);
      expect(escapeEvents[0]?.defaultPrevented).toBe(true);
      expect(bubbledToWindow).toBe(0);
    });
  });

  it("clamps a long error description unless the toast asks for all of it", async () => {
    const clamped = "Clamped: the peer said no. ".repeat(8);
    const whole = "Whole: the peer said no. ".repeat(8);
    toastManager.add({ type: "error", title: "Clamped error", description: clamped });
    toastManager.add({
      type: "error",
      title: "Whole error",
      description: whole,
      data: { fullDescription: true },
    });

    await using _screen = await render(<ToastProvider>{null}</ToastProvider>);

    await expect.element(page.getByText(clamped.trim())).toHaveClass("line-clamp-4");
    await expect.element(page.getByText(whole.trim())).not.toHaveClass("line-clamp-4");
  });

  it("keeps the empty anchored toast viewport out of the accessibility tree", async () => {
    await using _screen = await render(<AnchoredToastProvider>{null}</AnchoredToastProvider>);

    const anchoredViewport = document.querySelector("[data-slot=toast-viewport-anchored]");
    expect(anchoredViewport).toHaveAttribute("aria-live", "polite");
    expect(anchoredViewport).not.toHaveAttribute("tabindex");
    expect(anchoredViewport).toHaveProperty("onclick", null);
    expect(document.querySelector("[data-slot=toast-portal-anchored]")).toHaveAttribute(
      "role",
      "none",
    );
  });
});
