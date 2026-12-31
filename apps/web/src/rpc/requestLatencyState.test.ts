import { WS_METHODS } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import {
  acknowledgeRpcRequest,
  subscribeSlowRpcAckRequests,
  trackRpcRequestSent,
} from "./requestLatencyState";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("warns about a slow worktree creation until it finishes", () => {
  const slow: string[][] = [];
  const unsubscribe = subscribeSlowRpcAckRequests((requests) =>
    slow.push(requests.map((request) => request.tag)),
  );
  try {
    trackRpcRequestSent("worktree", WS_METHODS.vcsCreateWorktree);
    vi.advanceTimersByTime(14_999);
    expect(slow).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(slow).toEqual([[WS_METHODS.vcsCreateWorktree]]);
    acknowledgeRpcRequest("worktree");
    expect(slow.at(-1)).toEqual([]);
  } finally {
    unsubscribe();
  }
});
