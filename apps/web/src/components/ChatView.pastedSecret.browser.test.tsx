import { createMemoryHistory } from "@tanstack/react-router";
import { SecretRequestError, TurnItemId, WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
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
  answerRpc,
  dispatchedCommands,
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

async function openThread(thread: FakeThread) {
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${thread.id}`] }),
  );
  await router.load();
  // AppRoot brings its own router.
  return render(<AppRoot router={router} />, { router: false });
}

const onboarded = () =>
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });

/** Everything the browser keeps after a reload, and every command sent to the server. */
const kept = () =>
  JSON.stringify([{ ...localStorage }, { ...sessionStorage }, dispatchedCommands()]);

const FILE = "/home/me/.syy3code/userdata/secrets/files/0439a05833b753350439a05833b75335";

it("a key pasted in the composer fills the open secret request and never reaches the draft", async () => {
  const thread = threadWithSecretRequest("paste-key");
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  onboarded();
  await using _app = await openThread(thread);
  const field = page.getByLabelText("Deploy token", { exact: true });
  await expect.element(field).toBeVisible();
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);

  paste(editor.element(), `${KEY}\n`);
  await expect.element(field).toHaveValue(KEY);
  await expect.element(field).toHaveFocus();
  expect(editor.element().textContent).not.toContain(KEY);

  // Ordinary text still goes to the message.
  await userEvent.click(editor);
  paste(editor.element(), "deploy the ghp_ branch");
  await expect.element(editor).toHaveTextContent("deploy the ghp_ branch");
  expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(KEY);
});

it("a secured key is sent as its name and file, and its value is kept nowhere", async () => {
  const thread = threadWithHistory("secure-key", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    pastedSecretFiles: true,
  });
  const stored: Array<unknown> = [];
  using _store = answerRpc(WS_METHODS.secretsStorePasted, (input) => {
    stored.push(input);
    return Effect.succeed({ file: FILE });
  });
  onboarded();
  await using _app = await openThread(thread);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);

  paste(editor.element(), `Deploy with this\nDEPLOY_TOKEN=${KEY}`);
  await expect.element(page.getByRole("button", { name: "DEPLOY_TOKEN" })).toBeVisible();
  await expect.element(editor).toHaveTextContent("Deploy with this");
  expect(editor.element().textContent).not.toContain(KEY);

  // Neither Enter nor the stash takes a message whose key is still pending.
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await expect
    .element(page.getByText("Secure or remove pending keys before stashing.").first())
    .toBeVisible();
  expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(false);
  expect(kept()).not.toContain(KEY);

  await userEvent.click(page.getByRole("button", { name: "Secure key" }));
  await expect.element(page.getByRole("button", { name: "Secure key" })).not.toBeInTheDocument();
  await expect.poll(() => editor.element().textContent).toContain("DEPLOY_TOKEN");
  expect(stored).toEqual([{ threadId: thread.id, value: KEY }]);

  // Undo steps back through the draft without ever reaching the value.
  await userEvent.click(editor);
  for (let step = 0; step < 4; step++) {
    await userEvent.keyboard("{ControlOrMeta>}z{/ControlOrMeta}");
    expect(editor.element().textContent).not.toContain(KEY);
  }
  for (let step = 0; step < 4; step++)
    await userEvent.keyboard("{ControlOrMeta>}{Shift>}z{/Shift}{/ControlOrMeta}");
  await expect.poll(() => editor.element().textContent).toContain("DEPLOY_TOKEN");

  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(JSON.stringify(dispatchedCommands())).toContain(FILE));
  expect(JSON.stringify(dispatchedCommands())).toContain("DEPLOY_TOKEN (saved in");
  expect(kept()).not.toContain(KEY);
});

it("a key that could not be saved stays pending, and only a confirmed paste shows it", async () => {
  const thread = threadWithHistory("save-fails", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    pastedSecretFiles: true,
  });
  using _store = answerRpc(WS_METHODS.secretsStorePasted, () =>
    Effect.fail(new SecretRequestError({ reason: "store_failed", cause: `echo ${KEY}` })),
  );
  onboarded();
  await using _app = await openThread(thread);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);

  paste(editor.element(), KEY);
  await userEvent.click(page.getByRole("button", { name: "Secure key" }));
  await expect
    .element(page.getByText("Could not secure all keys. Try again.").first())
    .toBeVisible();
  const chip = page.getByRole("button", { name: "GITHUB_TOKEN" });
  await expect.element(chip).toBeEnabled();
  expect(document.body.textContent).not.toContain(KEY);
  expect(kept()).not.toContain(KEY);

  await userEvent.click(chip);
  await userEvent.click(page.getByRole("button", { name: "Paste as is" }));
  expect(editor.element().textContent).not.toContain(KEY);
  await userEvent.click(page.getByRole("button", { name: "Paste as is" }));
  await expect.element(editor).toHaveTextContent(KEY);
  await expect.element(chip).not.toBeInTheDocument();
});

it("a server that cannot store keys leaves a pasted key as text", async () => {
  const thread = threadWithHistory("old-server", 1);
  using _environment = installFakeEnvironment([thread], { acceptCommands: true });
  onboarded();
  await using _app = await openThread(thread);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  paste(editor.element(), KEY);
  await expect.element(editor).toHaveTextContent(KEY);
  await expect.element(page.getByRole("button", { name: "Secure key" })).not.toBeInTheDocument();
});

it("a secret in any format can be added with /secret, where the caret was", async () => {
  const thread = threadWithHistory("add-secret", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    pastedSecretFiles: true,
  });
  const stored: Array<unknown> = [];
  using _store = answerRpc(WS_METHODS.secretsStorePasted, (input) => {
    stored.push(input);
    return Effect.succeed({ file: FILE });
  });
  onboarded();
  await using _app = await openThread(thread);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("/secret");
  await expect.element(page.getByText("/secret", { exact: true }).last()).toBeVisible();
  await userEvent.keyboard("{Enter}");

  const value = "an unusual pass phrase";
  await userEvent.fill(page.getByLabelText("Value", { exact: true }), value);
  await userEvent.fill(page.getByLabelText("Name", { exact: true }), " VAULT_PASS ");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => editor.element().textContent).toContain("VAULT_PASS");
  expect(stored).toEqual([{ threadId: thread.id, value }]);
  expect(kept()).not.toContain(value);
});
