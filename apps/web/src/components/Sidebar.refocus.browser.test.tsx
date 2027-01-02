import { createMemoryHistory } from "@tanstack/react-router";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { ORCHESTRATION_V2_WS_METHODS, type OrchestrationV2Command } from "@t3tools/contracts";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; its first transform would eat into the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import "~/index.css";
import { getRouter } from "~/router";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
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

// The whole app answers here; the one-second default runs out on a loaded machine.
const APP_WAIT = { timeout: 10_000 };

// regression: upstream issue `57058`, clicking the open thread's sidebar row again left focus on the row
it("clicking the open thread's sidebar row again focuses the composer, and F2 still renames", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("refocus-alpha", 1);
  const beta = threadWithHistory("refocus-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${alpha.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const betaKey = scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id));
  const betaRow = page.elementLocator(
    await vi.waitFor(() => {
      const row = document.querySelector<HTMLElement>(
        `[role="button"][data-sidebar-row="${betaKey}"]`,
      );
      expect(row).not.toBeNull();
      return row!;
    }, APP_WAIT),
  );
  await expect.element(betaRow).toBeVisible();

  await userEvent.click(betaRow);
  await vi.waitFor(() => expect(router.state.location.pathname).toContain(beta.id), APP_WAIT);
  const editor = page.getByTestId("composer-editor");
  await expect.element(editor).toHaveFocus();

  await userEvent.click(betaRow);
  await expect.element(editor).toHaveFocus();

  const focusedKeys: string[] = [];
  const recordKey = (event: Event) => {
    if (event instanceof KeyboardEvent) focusedKeys.push(event.key);
  };
  editor.element().addEventListener("keydown", recordKey);
  await userEvent.keyboard("{F2}");
  editor.element().removeEventListener("keydown", recordKey);
  await vi.waitFor(
    () => expect(document.querySelector(`[data-sidebar-row="${betaKey}"] input`)).toHaveFocus(),
    APP_WAIT,
  );
  // The focused surface (a terminal, when one has focus) must not also receive the F2.
  expect(focusedKeys).toEqual([]);
});

it("settling a thread again right after undoing it is sent, not ignored", async () => {
  await page.viewport(1400, 900);
  const alpha = threadWithHistory("resettle-alpha", 1);
  const beta = threadWithHistory("resettle-beta", 1);
  using _environment = installFakeEnvironment([alpha, beta]);
  const sent: string[] = [];
  const firstReply = Promise.withResolvers<void>();
  using _dispatch = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.dispatchCommand,
    (command: OrchestrationV2Command) => {
      if (!("threadId" in command) || command.threadId !== beta.id || !/settle/.test(command.type))
        return Effect.succeed({ sequence: 1 });
      sent.push(command.type);
      return Effect.promise(() => firstReply.promise).pipe(Effect.as({ sequence: 1 }));
    },
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${alpha.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const press = async (name: string) => {
    const button = await vi.waitFor(() => {
      const found = document
        .querySelector(
          `[data-sidebar-row="${scopedThreadKey(scopeThreadRef(ENVIRONMENT_ID, beta.id))}"]`,
        )
        ?.parentElement?.querySelector<HTMLElement>(`[aria-label="${name}"]`);
      expect(found).toBeTruthy();
      return found!;
    }, APP_WAIT);
    await act(() => button.click());
  };
  await press("Settle thread");
  await vi.waitFor(() => expect(sent).toEqual(["thread.settle"]), APP_WAIT);
  await page.getByRole("button", { name: /^Settled/ }).click();
  await press("Un-settle thread");
  await press("Settle thread");
  firstReply.resolve();
  await vi.waitFor(
    () => expect(sent).toEqual(["thread.settle", "thread.unsettle", "thread.settle"]),
    APP_WAIT,
  );
});
