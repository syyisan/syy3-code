import { createMemoryHistory } from "@tanstack/react-router";
import { IssueTrackerKind, ProjectId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

// The socket is the only fake layer.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

it("offers snooze on an active thread row inside a boring sidebar folder", async () => {
  await page.viewport(1400, 900);
  const thread = threadWithHistory("snoozable", 1);
  using _environment = installFakeEnvironment([thread]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const row = page.getByTestId("sidebar-row-folder").filter({ hasText: thread.title });
  await expect.element(row.getByRole("button", { name: "Settle thread" })).toBeInTheDocument();
  await expect.element(row.getByRole("button", { name: "Snooze thread" })).toBeInTheDocument();

  // Hovered, the actions keep the slot's height and the hidden status label takes no clicks.
  await userEvent.hover(row);
  const settle = row.getByRole("button", { name: "Settle thread" }).element();
  const label = settle.parentElement?.previousElementSibling;
  expect(label && getComputedStyle(label).pointerEvents).toBe("none");
  for (const name of ["Settle thread", "Snooze thread"]) {
    expect(row.getByRole("button", { name }).element().getBoundingClientRect().height).toBe(24);
  }
});

it.each([
  { boring: false, testId: "sidebar-row-card" },
  { boring: true, testId: "sidebar-row-folder" },
])("shows a whole issue key beside free room in $testId", async ({ boring, testId }) => {
  await page.viewport(1400, 900);
  const issue = {
    tracker: IssueTrackerKind.make("linear"),
    host: "linear.app",
    scope: "example",
    key: "ABCDEFG-12345",
    projectId: ProjectId.make("project"),
    url: "https://linear.app/example/issue/ABCDEFG-12345",
    source: "manual" as const,
    linkedAt: "2026-01-01T00:00:00.000Z",
    displayKey: "ABCDEFG-12345",
    title: "Login redirect loops",
  };
  const short = { ...threadWithHistory("a", 1), issues: [issue] };
  const long = { ...threadWithHistory("long ".repeat(20), 1), issues: [issue] };
  using _environment = installFakeEnvironment([short, long]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: boring,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  // Room for the short row's text and the whole key, but not for the long title.
  document
    .querySelector<HTMLElement>('[data-slot="sidebar-wrapper"]')!
    .style.setProperty("--sidebar-width", "360px");
  const badge = (title: string) =>
    page
      .getByTestId(testId)
      .filter({ hasText: title })
      .getByRole("button", { name: /^Issue ABCDEFG-12345/ });
  await expect.element(badge(short.title)).toBeInTheDocument();
  await vi.waitFor(() => {
    const key = badge(short.title).element().querySelector("span > span")!;
    expect(key.clientWidth).toBeGreaterThan(64);
    expect(key.scrollWidth).toBeLessThanOrEqual(key.clientWidth);
  });
  // A title that needs the room keeps it: the badge stays at its 78px starting width.
  if (boring) {
    expect(badge(long.title).element().getBoundingClientRect().width).toBeLessThan(80);
  }
});

it("opens the row above through the Snooze label, and names a focused row action", async () => {
  await page.viewport(1400, 900);
  using _environment = installFakeEnvironment(
    ["one", "two", "three"].map((name) => threadWithHistory(name, 1)),
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    boringSidebarEnabled: true,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const rows = page.getByTestId("sidebar-row-folder");
  await vi.waitFor(() => expect(rows.elements()).toHaveLength(3));
  const row = rows.nth(1);
  const above = rows.nth(0);
  const popup = () => document.querySelector('[data-slot="tooltip-popup"][data-open]');

  await userEvent.hover(row);
  const snooze = row.getByRole("button", { name: "Snooze thread" });
  await userEvent.hover(snooze);
  await vi.waitFor(() => {
    expect(popup()?.textContent).toBe("Snooze thread");
    expect(popup()!.getAnimations({ subtree: true })).toEqual([]);
  });
  const label = popup()!.getBoundingClientRect();
  const box = above.element().getBoundingClientRect();
  expect(label.top).toBeLessThan(box.bottom);
  await userEvent.click(above, {
    position: { x: label.left + 4 - box.left, y: Math.max(label.top, box.top) + 2 - box.top },
    timeout: 3_000,
  });
  await expect.element(above).toHaveAttribute("aria-current");

  (row.element() as HTMLElement).focus();
  await vi.waitFor(async () => {
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(snooze.element());
  });
  await vi.waitFor(() => expect(popup()?.textContent).toBe("Snooze thread"));
  expect(snooze.element().getAttribute("aria-describedby")).toBe(popup()!.id);
  expect(row.element()).not.toHaveAttribute("aria-describedby");
});
