import { MessageId, ThreadId, type WorktreeSetupSnapshot } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { resolveVisibleWorktreeSetup, resolveWorktreeSetupSnapshot } from "./worktreeSetup.ts";

const threadId = ThreadId.make("setup-thread");
const running: WorktreeSetupSnapshot = {
  threadId,
  sequence: 1,
  phase: "running",
  startedAt: "2026-09-17T00:00:00.000Z",
  endedAt: null,
  branch: "feature",
  baseRef: "main",
  worktreePath: null,
  setupScript: null,
  stages: [],
  error: null,
};

const setupRun = (id: string, status: "completed" | "queued", at: string) => ({
  status,
  userMessageId: MessageId.make(id),
  requestedAt: DateTime.makeUnsafe(at),
  startedAt: status === "queued" ? null : DateTime.makeUnsafe(at),
});
const firstMessage = { id: "first", createdAt: running.startedAt };
const followUp = { id: "follow-up", createdAt: "2026-09-17T00:01:00.000Z" };

describe("resolveVisibleWorktreeSetup", () => {
  const failedScript = (endedAt: string): WorktreeSetupSnapshot => ({
    ...running,
    phase: "done",
    endedAt,
    stages: [
      {
        id: "setup-script",
        status: "failed",
        startedAt: running.startedAt,
        endedAt,
        percent: null,
        detail: null,
        tail: [],
      },
    ],
  });
  const visible = (
    live: WorktreeSetupSnapshot,
    userMessages: ReadonlyArray<{ id: string; createdAt: string }>,
    runs = [setupRun("first", "completed", running.startedAt)],
  ) => resolveVisibleWorktreeSetup({ live, recorded: null, runs, userMessages });

  it("shows a setup script that fails after a follow-up was sent", () => {
    const late = failedScript("2026-09-17T00:02:00.000Z");
    expect(visible(late, [firstMessage, followUp])).toBe(late);
  });

  it("retires a failure once a later follow-up is sent or queued", () => {
    const early = failedScript("2026-09-17T00:00:30.000Z");
    expect(visible(early, [firstMessage])).toBe(early);
    expect(visible(early, [firstMessage, followUp])).toBeNull();
    expect(
      visible(
        early,
        [firstMessage],
        [
          setupRun("first", "completed", running.startedAt),
          setupRun("follow-up", "queued", followUp.createdAt),
        ],
      ),
    ).toBeNull();
  });
});

describe("resolveWorktreeSetupSnapshot", () => {
  it("keeps the setup identity after its card retires so the working header can take over", () => {
    const done = { ...running, phase: "done" as const, sequence: 2 };
    const held = resolveWorktreeSetupSnapshot(threadId, done, running);
    expect(held).toBe(done);
    expect(
      resolveVisibleWorktreeSetup({
        live: held,
        recorded: null,
        runs: [],
        userMessages: [firstMessage],
      }),
    ).toBe(done);
    expect(
      resolveVisibleWorktreeSetup({
        live: held,
        recorded: null,
        runs: [setupRun("first", "completed", running.startedAt)],
        userMessages: [firstMessage],
      }),
    ).toBeNull();
    expect(
      resolveVisibleWorktreeSetup({
        live: held,
        recorded: null,
        userMessages: [firstMessage],
        runs: [
          setupRun("first", "completed", running.startedAt),
          { ...setupRun("first", "completed", running.startedAt), startedAt: null },
        ],
      }),
    ).toBeNull();
    expect(resolveWorktreeSetupSnapshot(threadId, undefined, held)).toBe(done);
  });

  it.each(["failed", "cancelled"] as const)(
    "retains %s details after the stream closes",
    (phase) => {
      const settled = { ...running, phase, sequence: 3 };
      const held = resolveWorktreeSetupSnapshot(threadId, settled, running);
      expect(resolveWorktreeSetupSnapshot(threadId, null, held)).toBe(settled);
      expect(resolveWorktreeSetupSnapshot(threadId, running, held)).toBe(settled);
      expect(
        resolveVisibleWorktreeSetup({
          live: held,
          recorded: null,
          runs: [],
          userMessages: [firstMessage],
        }),
      ).toBe(settled);
      expect(
        resolveVisibleWorktreeSetup({
          live: held,
          recorded: null,
          runs: [],
          userMessages: [firstMessage, followUp],
        }),
      ).toBeNull();
    },
  );

  it("does not carry a previous thread's progress across navigation", () => {
    const otherId = ThreadId.make("other-thread");
    expect(resolveWorktreeSetupSnapshot(otherId, running, running)).toBeNull();
    const other = { ...running, threadId: otherId };
    expect(resolveWorktreeSetupSnapshot(otherId, other, running)).toBe(other);
  });

  it("drops a held running setup once the server settles on null, but not while pending", () => {
    expect(resolveWorktreeSetupSnapshot(threadId, undefined, running)).toBe(running);
    expect(resolveWorktreeSetupSnapshot(threadId, null, running)).toBeNull();
    expect(resolveWorktreeSetupSnapshot(threadId, null, null)).toBeNull();
  });

  it("takes a retried attempt over a higher held sequence", () => {
    const previous = { ...running, attemptId: "previous", sequence: 9 };
    const retry = { ...running, attemptId: "retry", sequence: 0 };
    expect(resolveWorktreeSetupSnapshot(threadId, retry, previous)).toBe(retry);
    const sameAttemptLagging = { ...previous, sequence: 4 };
    expect(resolveWorktreeSetupSnapshot(threadId, sameAttemptLagging, previous)).toBe(previous);
  });

  it("tells attempts apart by start time when an older server sends no attemptId", () => {
    const previous = { ...running, sequence: 9 };
    const retry = { ...running, sequence: 0, startedAt: "2026-09-17T00:05:00.000Z" };
    expect(resolveWorktreeSetupSnapshot(threadId, retry, previous)).toBe(retry);
    const sameAttemptLagging = { ...previous, sequence: 4 };
    expect(resolveWorktreeSetupSnapshot(threadId, sameAttemptLagging, previous)).toBe(previous);
  });
});
