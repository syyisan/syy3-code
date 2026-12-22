import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The draft route loads ChatView lazily; importing it here keeps its first transform out of the test's timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { useSidebarPendingFileDropStore } from "~/sidebarPendingFileDropStore";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  installFakeEnvironment,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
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

it("attaches files dropped on a draft row only once the navigation to it is allowed", async () => {
  using _environment = installFakeEnvironment([]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-file-drop");
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);
  store.setPrompt(draftId, "Drop files here");
  using _draft = { [Symbol.dispose]: () => store.clearDraftThread(draftId) };

  await page.viewport(1400, 900);
  const router = getRouter(createMemoryHistory({ initialEntries: ["/workflows"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const row = page.getByTestId("sidebar-draft-row");
  await expect.element(row).toBeVisible();
  const drop = (name: string) => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([name], name, { type: "text/plain" }));
    row
      .element()
      .dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer }));
  };
  const attached = () => store.getComposerDraft(draftId)?.files.map((file) => file.name) ?? [];

  // An unsaved editor asks before leaving, and the user stays.
  const askToLeave = vi.fn(async () => true);
  const unblock = router.history.block({ blockerFn: askToLeave });
  await act(async () => {
    drop("cancelled.txt");
    await vi.waitFor(() => expect(askToLeave).toHaveBeenCalledOnce());
  });
  unblock();
  expect(router.state.location.pathname).toBe("/workflows");
  expect(useSidebarPendingFileDropStore.getState().pending).toEqual([]);

  await act(async () => drop("kept.txt"));
  await vi.waitFor(() => expect(attached()).toEqual(["kept.txt"]));
  expect(router.state.location.pathname).toBe(`/draft/${draftId}`);
});
