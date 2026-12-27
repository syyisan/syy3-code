import { AuthOrchestrationReadScope, AuthTerminalReadScope } from "@t3tools/contracts";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import type { FakeDriver } from "../../test/fakeEnvironment";
import { openSidebarRowStates, sidebarRow } from "../../test/openSidebarRowStates";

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

// Alone in its file, since a session's grants outlive the app that fetched them.
it("keeps the marks but not the controls for a connection that may only read", async () => {
  await page.viewport(1400, 2400);
  await using _app = await openSidebarRowStates(
    {
      sidebarRowLayout: {
        top: ["title", "spacer", "time"],
        middle: ["environment:wide", "spacer", "projectName", "projectIcon"],
        bottom: ["agents", "issues", "pullRequest", "terminals"],
      },
    },
    { scopes: [AuthOrchestrationReadScope, AuthTerminalReadScope] },
  );
  const labels = () =>
    [...sidebarRow("pinned")!.querySelectorAll("[aria-label]")].map((element) =>
      element.getAttribute("aria-label"),
    );
  await expect.poll(labels).toContain("Pinned");
  expect(sidebarRow("pinned")!.textContent).toContain("Working");
  expect(labels()).toEqual(
    expect.arrayContaining(["PR #41 - Open: Example change", "2 linked issues"]),
  );
  expect(labels()).not.toContain("Unpin thread");
  expect(labels()).not.toContain("Snooze thread");
});
