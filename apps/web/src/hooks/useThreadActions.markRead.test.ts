import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { useMarkThreadRead } from "./useThreadActions";

const visit = vi.hoisted(() => vi.fn());
const thread = vi.hoisted(() => ({
  updatedAt: "2026-04-10T08:00:00.000Z",
  latestRun: { completedAt: "2026-04-10T08:00:00.000Z" },
  lastVisitedAt: "2026-04-10T08:30:00.000Z",
  snoozedAt: "2026-04-10T08:30:00.000Z",
  snoozedUntil: null as string | null,
}));
vi.mock("../state/use-atom-command", () => ({ useAtomCommand: () => visit }));
vi.mock("../uiStateStore", () => ({ useUiStateStore: () => vi.fn() }));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  readEnvironmentServerConfigLoaded: () => true,
  readThreadShell: () => thread,
}));

const target = {
  environmentId: EnvironmentId.make("mark-read-env"),
  threadId: ThreadId.make("thread"),
};

beforeEach(() => {
  vi.useFakeTimers({ now: new Date("2026-04-10T12:00:00.000Z") });
  visit.mockReset();
});
afterEach(() => void vi.useRealTimers());

it.each([
  {
    snooze: "ended",
    snoozedUntil: "2026-04-10T10:00:00.000Z",
    visitedAt: "2026-04-10T10:00:00.000Z",
  },
  { snooze: "still runs", snoozedUntil: "2026-04-10T14:00:00.000Z", visitedAt: thread.updatedAt },
])("marks a thread whose snooze $snooze read up to $visitedAt", ({ snoozedUntil, visitedAt }) => {
  thread.snoozedUntil = snoozedUntil;
  useMarkThreadRead()(target);
  expect(visit).toHaveBeenCalledExactlyOnceWith({
    environmentId: target.environmentId,
    input: { threadId: target.threadId, visitedAt },
  });
});
