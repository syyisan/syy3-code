import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, SecretRequestError, TurnItemId, WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { usePromptStashStore } from "~/promptStashStore";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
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

async function openAddSecret() {
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  await userEvent.keyboard("/secret");
  await expect.element(page.getByText("/secret", { exact: true }).last()).toBeVisible();
  await userEvent.keyboard("{Enter}");
  return {
    editor,
    value: page.getByLabelText("Value", { exact: true }),
    name: page.getByLabelText("Name", { exact: true }),
    add: page.getByRole("button", { name: "Add to message" }),
  };
}

it("a multi-line secret is saved unchanged, and one over the limit is refused", async () => {
  const thread = threadWithHistory("pem-secret", 1);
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
  const dialog = await openAddSecret();
  await userEvent.fill(dialog.name, "TLS_KEY");

  await userEvent.fill(dialog.value, "x".repeat(4097));
  await expect
    .element(page.getByText("This secret has 4097 characters. The limit is 4096."))
    .toBeVisible();
  await expect.element(dialog.add).toBeDisabled();

  const pem = "-----BEGIN FIXTURE-----\nZml4dHVyZQ==\n-----END FIXTURE-----\n";
  await userEvent.fill(dialog.value, pem);
  await userEvent.click(dialog.name);
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => stored).toEqual([{ threadId: thread.id, value: pem }]);
});

it("shows which part of NAME=value is saved, and hides all of a short secret", async () => {
  const thread = threadWithHistory("assigned-secret", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    pastedSecretFiles: true,
  });
  const stored: Array<unknown> = [];
  using _store = answerRpc(WS_METHODS.secretsStorePasted, (input) => {
    stored.push(input);
    return Effect.fail(new SecretRequestError({ reason: "store_failed" }));
  });
  onboarded();
  await using _app = await openThread(thread);
  const dialog = await openAddSecret();
  await userEvent.fill(dialog.value, "OTHER_TOKEN=4829");
  await expect.element(dialog.name).toHaveValue("OTHER_TOKEN");
  await expect
    .element(page.getByRole("checkbox", { name: "Save only the part after OTHER_TOKEN=" }))
    .toBeChecked();
  await userEvent.click(dialog.name);
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => stored).toEqual([{ threadId: thread.id, value: "4829" }]);

  const chip = page.getByRole("button", { name: "OTHER_TOKEN" });
  await expect.element(chip).toBeEnabled();
  await userEvent.click(chip);
  await expect.element(page.getByText("•••• ••••", { exact: true })).toBeVisible();
  expect(document.body.textContent).not.toContain("4829");
});

it("waits for an input method to finish composing before it inserts a saved key", async () => {
  const thread = threadWithHistory("composing", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    pastedSecretFiles: true,
  });
  const saved = Promise.withResolvers<{ file: string }>();
  using _store = answerRpc(WS_METHODS.secretsStorePasted, () =>
    Effect.promise(() => saved.promise),
  );
  onboarded();
  await using _app = await openThread(thread);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  paste(editor.element(), KEY);
  await userEvent.click(page.getByRole("button", { name: "Secure key" }));
  await userEvent.click(editor);
  let textWhenEnded: string | null = null;
  editor.element().addEventListener("compositionend", () => {
    textWhenEnded = editor.element().textContent;
  });
  await cdp().send("Input.imeSetComposition", {
    text: "にほん",
    selectionStart: 3,
    selectionEnd: 3,
  });
  await expect.poll(() => editor.element().textContent).toContain("にほん");

  saved.resolve({ file: FILE });
  // Composing on gives the save time to finish while the composition is still open.
  for (const text of ["にほんご", "にほんごの", "にほんごのぶ"]) {
    await cdp().send("Input.imeSetComposition", {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
    await expect.poll(() => editor.element().textContent).toContain(text);
  }
  expect(textWhenEnded).toBeNull();

  await cdp().send("Input.insertText", { text: "日本" });
  await expect.poll(() => editor.element().textContent).toContain("GITHUB_TOKEN");
  expect(editor.element().textContent).toContain("日本");
  expect(textWhenEnded).not.toContain("GITHUB_TOKEN");
});

it("pastes keys as they were, each on its own line of a mixed paste", async () => {
  const thread = threadWithHistory("plain-lines", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    pastedSecretFiles: true,
  });
  onboarded();
  await using _app = await openThread(thread);
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  const second = `ghp_${"zY9xW8vU7tS6rQ5pN4mL3kJ2hG1fE0dC".repeat(2).slice(0, 36)}`;
  const lines = ["HOST=example.test", `FIRST_TOKEN=${KEY}`, `SECOND_TOKEN=${second}`, "PORT=3000"];
  paste(editor.element(), lines.join("\n"));
  await expect.element(page.getByRole("button", { name: "SECOND_TOKEN" })).toBeVisible();
  // Typing on after the paste moves nothing before it.
  await userEvent.keyboard(" and go");

  for (const name of ["FIRST_TOKEN", "SECOND_TOKEN"]) {
    await userEvent.click(page.getByRole("button", { name }));
    await userEvent.click(page.getByRole("button", { name: "Paste as is" }));
    await userEvent.click(page.getByRole("button", { name: "Paste as is" }));
    await expect.element(page.getByRole("button", { name })).not.toBeInTheDocument();
  }
  await userEvent.click(editor);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "message.dispatch", text: `${lines.join("\n")} and go` }),
    ),
  );
});

it("saves a key added in another thread while the first thread's key is still being saved", async () => {
  const first = threadWithHistory("switch-from", 1);
  const second = threadWithHistory("switch-to", 1);
  using _environment = installFakeEnvironment([first, second], {
    acceptCommands: true,
    pastedSecretFiles: true,
  });
  const firstSaved = Promise.withResolvers<{ file: string }>();
  const stored: Array<{ readonly threadId: string }> = [];
  using _store = answerRpc(
    WS_METHODS.secretsStorePasted,
    (input: { readonly threadId: string }) => {
      stored.push(input);
      return input.threadId === first.id
        ? Effect.promise(() => firstSaved.promise)
        : Effect.succeed({ file: FILE });
    },
  );
  onboarded();
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${first.id}`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  paste(editor.element(), KEY);
  await userEvent.click(page.getByRole("button", { name: "Secure key" }));
  await expect.poll(() => stored).toEqual([{ threadId: first.id, value: KEY }]);

  await router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: second.id },
  });
  const dialog = await openAddSecret();
  await userEvent.fill(dialog.value, "another made-up value");
  await userEvent.fill(dialog.name, "SECOND_KEY");
  await userEvent.keyboard("{Enter}");

  await expect.poll(() => dialog.editor.element().textContent).toContain("SECOND_KEY");
  firstSaved.resolve({ file: FILE });
  await router.navigate({
    to: "/$environmentId/$threadId",
    params: { environmentId: ENVIRONMENT_ID, threadId: first.id },
  });
  await expect.element(page.getByRole("button", { name: "Secure key" })).toBeEnabled();
  expect(stored).toEqual([
    { threadId: first.id, value: KEY },
    { threadId: second.id, value: "another made-up value" },
  ]);
});

it("does not save a key again on the old machine when its draft moves during the save", async () => {
  using _environment = installFakeEnvironment([], {
    acceptCommands: true,
    pastedSecretFiles: true,
  });
  const saved = Promise.withResolvers<{ file: string }>();
  const stored: Array<{ readonly value: string }> = [];
  using _store = answerRpc(WS_METHODS.secretsStorePasted, (input: { readonly value: string }) => {
    stored.push(input);
    return Effect.promise(() => saved.promise);
  });
  onboarded();
  const draftId = DraftId.make("draft-moves-during-save");
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), draftId);
  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false });
  const editor = page.getByTestId("composer-editor");
  await userEvent.click(editor);
  paste(editor.element(), KEY);
  await userEvent.click(page.getByRole("button", { name: "Secure key" }));
  await expect.poll(() => stored).toHaveLength(1);
  const dialog = await openAddSecret();
  await userEvent.fill(dialog.value, "another made-up value");
  await userEvent.fill(dialog.name, "SECOND_KEY");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("button", { name: "SECOND_KEY" })).toBeVisible();

  store.setDraftThreadContext(draftId, {
    projectRef: scopeProjectRef(EnvironmentId.make("environment-other"), PROJECT_ID),
  });
  saved.resolve({ file: FILE });

  await expect.element(page.getByRole("button", { name: "SECOND_KEY" })).toBeEnabled();
  expect(stored.map(({ value }) => value)).toEqual([KEY]);
});

it("shows a key as expired in the draft and the stash once its file is gone", async () => {
  const thread = threadWithHistory("expired-key", 1);
  using _environment = installFakeEnvironment([thread], {
    acceptCommands: true,
    pastedSecretFiles: true,
  });
  using _store = answerRpc(WS_METHODS.secretsStorePasted, () => Effect.succeed({ file: FILE }));
  onboarded();
  const savedAt = Date.parse("2026-01-02T00:00:00.000Z");
  vi.setSystemTime(savedAt);
  onTestFinished(() => void vi.useRealTimers());
  // Earlier tests leave a key they pasted as is in their drafts.
  const key = `ghp_${"qL4wE7rT2yU9iO3pA6sD1fG8hJ5kZ0xC".repeat(2).slice(0, 36)}`;
  {
    await using _app = await openThread(thread);
    const editor = page.getByTestId("composer-editor");
    await userEvent.click(editor);
    paste(editor.element(), key);
    await userEvent.click(page.getByRole("button", { name: "Secure key" }));
    await expect.poll(() => editor.element().textContent).toContain("GITHUB_TOKEN");
    await expect.element(page.getByText("GITHUB_TOKEN (expired)")).not.toBeInTheDocument();
    expect(kept()).not.toContain(key);
  }

  vi.setSystemTime(savedAt + 24 * 60 * 60 * 1000 + 1000);
  await using _app = await openThread(thread);
  await expect.element(page.getByText("GITHUB_TOKEN (expired)")).toBeVisible();

  await userEvent.click(page.getByTestId("composer-editor"));
  await userEvent.keyboard("{ControlOrMeta>}s{/ControlOrMeta}");
  await expect.poll(() => usePromptStashStore.getState().entries).toHaveLength(1);
  await userEvent.click(page.getByRole("button", { name: /Open stash/ }));
  const stashed = page.getByRole("list", { name: "Stashed prompts" });
  await expect.poll(() => stashed.element().textContent).toContain("Key expired");
  expect(stashed.element().textContent).not.toContain("secrets/files");
});
