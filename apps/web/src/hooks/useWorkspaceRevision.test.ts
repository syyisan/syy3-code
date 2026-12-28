import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  advanceWorkspaceVisit,
  threadChatGitStatusAtom,
  workspaceRevisionOf,
} from "./useWorkspaceRevision";

const live = await vi.hoisted(async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const state = { reads: 0, refName: "main", mutationId: Atom.make<string | null>("tool-1") };
  // Each read answers with new objects, as the server's status stream does.
  const status = Atom.make(() => {
    state.reads += 1;
    return AsyncResult.success({
      isRepo: true,
      refName: state.refName,
      headSha: "abc",
      hasWorkingTreeChanges: true,
      pr: { number: 42, title: "PR", state: "open" },
    });
  });
  return Object.assign(state, { status });
});

vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("../state/threads", () => ({
  environmentThreadDetails: { workspaceMutationIdAtom: () => live.mutationId },
}));
vi.mock("@t3tools/client-runtime/state/vcs", () => ({
  createVcsActionManager: () => ({}),
  createVcsEnvironmentAtoms: () => ({ status: () => live.status }),
  createVcsStatusRevalidationAtomFamily: () => () => null,
}));

function visitThread(threadKey: string, unloaded: boolean, mutationId: string | null) {
  let visit = advanceWorkspaceVisit(null, { threadKey, unloaded, mutationId }, "view");
  return (next: { unloaded: boolean; mutationId: string | null }) => {
    visit = advanceWorkspaceVisit(visit, { threadKey, ...next }, "view");
    return workspaceRevisionOf(visit, next.mutationId);
  };
}

describe("workspace revision", () => {
  it("keeps the visit's revision for the mutation id the history loads with, not for a later one", () => {
    const render = visitThread("thread-b", true, null);
    const pending = render({ unloaded: true, mutationId: null });
    expect(pending.pending).toBe(true);
    expect(pending.revision).not.toBeNull();

    expect(render({ unloaded: false, mutationId: "b1" })).toEqual({
      revision: pending.revision,
      pending: false,
    });
    expect(render({ unloaded: false, mutationId: "b2" }).revision).toBe("b2");
    expect(render({ unloaded: false, mutationId: "b1" }).revision).toBe(pending.revision);
  });

  it("treats the first mutation of a thread whose history loaded without one as a change", () => {
    const render = visitThread("thread-b", true, null);
    const loaded = render({ unloaded: false, mutationId: null });
    expect(loaded.revision).not.toBeNull();
    expect(render({ unloaded: false, mutationId: "b1" }).revision).toBe("b1");
  });

  it("is the mutation id when the visit began with the history known", () => {
    const render = visitThread("thread-b", false, "b1");
    expect(render({ unloaded: false, mutationId: "b1" })).toEqual({
      revision: "b1",
      pending: false,
    });
  });

  it("starts over, under another revision, for another thread and for a later visit", () => {
    const input = { unloaded: true, mutationId: null };
    const first = advanceWorkspaceVisit(null, { threadKey: "thread-a", ...input }, "view");
    const second = advanceWorkspaceVisit(first, { threadKey: "thread-b", ...input }, "view");
    const again = advanceWorkspaceVisit(second, { threadKey: "thread-a", ...input }, "view");
    expect(new Set([first.revision, second.revision, again.revision]).size).toBe(3);
    expect(workspaceRevisionOf(again, null).pending).toBe(true);
  });
});

describe("a thread's Git status", () => {
  it("is read once more per finished tool and reaches its reader only when it changed", async () => {
    const registry = AtomRegistry.make();
    const detailRef = {
      environmentId: EnvironmentId.make("environment-1"),
      threadId: ThreadId.make("thread-1"),
    };
    const visit = advanceWorkspaceVisit(
      null,
      { threadKey: "thread-1", unloaded: false, mutationId: "tool-1" },
      "view",
    );
    const status = threadChatGitStatusAtom(detailRef.environmentId, "/repo", { detailRef, visit });
    const heard: unknown[] = [];
    registry.subscribe(status, (value) => heard.push(value));
    expect(registry.get(status)).toMatchObject({ refName: "main", pr: { number: 42 } });
    const finishTool = async (id: string) => {
      const before = live.reads;
      registry.set(live.mutationId, id);
      // The refetch is deferred by one microtask.
      await Promise.resolve();
      return live.reads - before;
    };
    await finishTool("tool-2");
    heard.length = 0;

    expect(await finishTool("tool-3")).toBe(1);
    expect(heard).toEqual([]);

    live.refName = "feature";
    expect(await finishTool("tool-4")).toBe(1);
    expect(heard).toEqual([expect.objectContaining({ refName: "feature" })]);
    expect(registry.get(status)).toMatchObject({ refName: "feature" });
    registry.dispose();
  });
});
