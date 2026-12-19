import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { scopeThreadRef } from "./environment/scoped.ts";
import { makeUnconfirmedSideChatForks } from "./unconfirmedSideChatFork.ts";

it.each([
  { action: "resending the same question", stored: "original", incoming: "original", reuse: true },
  { action: "sending an edited question", stored: "original", incoming: "edited", reuse: false },
  {
    action: "explicitly opening a blank side chat",
    stored: "original",
    incoming: null,
    reuse: false,
  },
  { action: "retrying a legacy record", stored: undefined, incoming: "original", reuse: false },
])("handles a pending first send when $action", ({ stored, incoming, reuse }) => {
  const records = new Map<string, string>();
  const storage = () => ({
    getItem: (key: string) => records.get(key) ?? null,
    setItem: (key: string, value: string) => void records.set(key, value),
    removeItem: (key: string) => void records.delete(key),
  });
  const parent = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("parent"));
  const fork = { targetThreadId: ThreadId.make("side-chat"), commandId: CommandId.make("fork") };
  const startedShell = () => ({ latestRun: {}, latestUserMessageAt: null });
  const firstSend = {
    ...fork,
    initialMessage: {
      commandId: CommandId.make("send"),
      messageId: MessageId.make("question"),
      ...(stored === undefined ? {} : { fingerprint: stored }),
    },
  };
  makeUnconfirmedSideChatForks(storage).write(parent, firstSend);

  const reloaded = makeUnconfirmedSideChatForks(storage);
  const discarded: ThreadId[] = [];
  // A shell may still be absent while the client syncs the side chat after a reconnect.
  const readShell = incoming === null ? () => null : startedShell;
  expect(
    reloaded.readReusable(parent, readShell, {
      fingerprint: incoming,
      onDiscard: (threadId: ThreadId) => discarded.push(threadId),
    }),
  ).toEqual(reuse ? firstSend : null);
  expect(discarded).toEqual(reuse ? [] : [fork.targetThreadId]);
  if (!reuse)
    expect(makeUnconfirmedSideChatForks(storage).readReusable(parent, readShell)).toBeNull();

  reloaded.write(parent, fork);
  expect(reloaded.readReusable(parent, startedShell)).toBeNull();
});
