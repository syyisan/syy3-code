import { createMemoryHistory } from "@tanstack/react-router";
import { TurnItemId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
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

const KEY = `ghp_${"aB3dEF5gH7jK9mN1pQ2rS4tU6vW8xY0zA".repeat(2).slice(0, 36)}`;

/** The thread's only turn still runs, waiting on a secret request card. */
function threadWithSecretRequest(name: string): FakeThread {
  const thread = threadWithHistory(name, 1);
  const run = { ...thread.runs[0]!, status: "running" as const, completedAt: null };
  const at = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  return {
    ...thread,
    runs: [run],
    items: [
      ...thread.items,
      {
        id: TurnItemId.make(`${name}-secret`),
        threadId: thread.id,
        runId: run.id,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 2,
        status: "running",
        title: null,
        startedAt: at,
        completedAt: null,
        updatedAt: at,
        type: "secret_request",
        label: "Deploy token",
        reason: "Needed to deploy.",
        secretStatus: "pending",
      },
    ],
  };
}

const paste = (editor: Element, text: string) => {
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", text);
  editor.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
  );
};

it("a key pasted in the composer fills the open secret request and never reaches the draft", async () => {
  const thread = threadWithSecretRequest("paste-key");
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, {
    // AppRoot brings its own router.
    router: false,
  });
  const field = page.getByLabelText("Deploy token", { exact: true });
  await expect.element(field).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);

  paste(editor.element(), `${KEY}\n`);
  await expect.element(field).toHaveValue(KEY);
  await expect.element(field).toHaveFocus();
  await expect.element(editor).not.toHaveTextContent(KEY);

  // Ordinary text still goes to the message.
  await userEvent.click(editor);
  paste(editor.element(), "deploy the ghp_ branch");
  await expect.element(editor).toHaveTextContent("deploy the ghp_ branch");
  expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(KEY);
});
