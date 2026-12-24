import { EnvironmentId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { userEvent } from "vite-plus/test/browser";
import { expect, it } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { fillPendingSecretRequest, SecretRequestCard } from "./SecretRequestCard";

const environmentId = EnvironmentId.make("environment-local");
const threadId = ThreadId.make("thread-secret");
const at = DateTime.makeUnsafe("2026-12-24T00:00:00.000Z");
const item = {
  id: TurnItemId.make("secret-1"),
  threadId,
  runId: RunId.make("run-1"),
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 0,
  status: "running" as const,
  title: null,
  startedAt: at,
  completedAt: null,
  updatedAt: at,
  type: "secret_request" as const,
  label: "DEPLOY_TOKEN",
  reason: "Needed to deploy.",
  secretStatus: "pending" as const,
};
const fill = (thread: string, value: string) =>
  act(() => fillPendingSecretRequest(environmentId, thread, value));

it("takes a pasted key only for its own thread, into an empty field, and only while open", async () => {
  {
    await using _screen = await render(
      <SecretRequestCard environmentId={environmentId} item={item} visibility="local" />,
    );
    const input = document.querySelector<HTMLInputElement>('input[type="password"]');
    if (!input) throw new Error("expected the secret input");

    expect(await fill("another-thread", "dummy-value")).toBe(false);
    expect(input.value).toBe("");

    // Save treats a whitespace-only field as empty, so a paste fills it too.
    await userEvent.type(input, "   ");
    expect(await fill(threadId, "dummy-value")).toBe(true);
    expect(input.value).toBe("dummy-value");
    expect(document.activeElement).toBe(input);

    expect(await fill(threadId, "second-value")).toBe(false);
    expect(input.value).toBe("dummy-value");
  }
  expect(await fill(threadId, "dummy-value")).toBe(false);
});

it("fills the newest of two open requests, whichever was shown first", async () => {
  const newest = { ...item, id: TurnItemId.make("secret-2"), ordinal: 5, label: "NEWEST" };
  await using _screen = await render(
    <>
      <SecretRequestCard environmentId={environmentId} item={newest} visibility="local" />
      <SecretRequestCard environmentId={environmentId} item={item} visibility="local" />
    </>,
  );
  expect(await fill(threadId, "dummy-value")).toBe(true);
  const [first, second] = document.querySelectorAll<HTMLInputElement>('input[type="password"]');
  expect(first?.value).toBe("dummy-value");
  expect(second?.value).toBe("");
});
