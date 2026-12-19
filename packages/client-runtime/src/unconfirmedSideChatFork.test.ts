import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { scopeThreadRef } from "./environment/scoped.ts";
import { makeUnconfirmedSideChatForks } from "./unconfirmedSideChatFork.ts";

it("recovers the same first send after reloading with a started side chat", () => {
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
    initialMessage: { commandId: CommandId.make("send"), messageId: MessageId.make("question") },
  };
  makeUnconfirmedSideChatForks(storage).write(parent, firstSend);

  const reloaded = makeUnconfirmedSideChatForks(storage);
  expect(reloaded.readReusable(parent, startedShell)).toEqual(firstSend);

  reloaded.write(parent, fork);
  expect(reloaded.readReusable(parent, startedShell)).toBeNull();
});
