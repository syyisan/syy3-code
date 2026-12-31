import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform takes seconds.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { registerTerminalFocusTarget } from "~/lib/terminalFocus";
import { getRouter } from "~/router";
import { useTerminalUiStateStore } from "~/terminalUiStateStore";
import {
  ENVIRONMENT_ID,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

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

const loading = vi.hoisted(() => Promise.withResolvers<void>());
const thread = threadWithHistory("terminal-loading", 1);
const threadRef = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make(thread.id));

// Its own file: the terminal's code loads once per page, and this holds that load.
vi.mock("./ThreadTerminalDrawer", async () => {
  await loading.promise;
  const attach = (element: HTMLTextAreaElement) =>
    registerTerminalFocusTarget({
      threadRef,
      terminalId: "term-1",
      element,
      focus: () => {
        element.focus();
        return true;
      },
    });
  return { default: () => <textarea aria-label="Shell" ref={attach} /> };
});

it("does not send a command typed while the terminal's code loads to the agent", async () => {
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  useTerminalUiStateStore.getState().ensureTerminal(threadRef, "term-1");
  useTerminalUiStateStore.getState().setTerminalOpen(threadRef, false);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const composer = page.getByTestId("composer-editor");
  // The shortcut works once this device's terminal permission has loaded.
  await expect.element(page.getByRole("button", { name: "Toggle terminal drawer" })).toBeEnabled();
  await userEvent.click(composer);
  await userEvent.keyboard("{ControlOrMeta>}j{/ControlOrMeta}");
  await vi.waitFor(() =>
    expect(
      Object.values(useTerminalUiStateStore.getState().terminalUiStateByThreadKey)[0]?.terminalOpen,
    ).toBe(true),
  );
  await userEvent.keyboard("ls{Enter}");

  expect(composer.element().textContent).not.toContain("ls");
  expect(dispatchedCommands().filter(({ type }) => type.startsWith("message"))).toEqual([]);

  loading.resolve();
  const shell = page.getByRole("textbox", { name: "Shell" });
  await expect.element(shell).toHaveFocus();
  await userEvent.keyboard("pwd");
  await expect.element(shell).toHaveValue("pwd");
});
