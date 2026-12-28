import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveThreadOrigin, splitThreadNames, threadReferenceRef } from "./threadOrigin.ts";

const here = EnvironmentId.make("environment-a");
const there = EnvironmentId.make("environment-b");
const parent = ThreadId.make("parent");
const other = ThreadId.make("other");
const lineage = {
  parentThreadId: null,
  relationshipToParent: null,
  rootThreadId: ThreadId.make("thread"),
};
const launchedFrom = { environmentId: there, threadId: other };

describe("resolveThreadOrigin", () => {
  it("prefers the closest origin", () => {
    const child = { ...lineage, parentThreadId: parent, rootThreadId: parent };
    const local = { environmentId: here, threadId: parent };
    const resolve = (thread: Partial<Parameters<typeof resolveThreadOrigin>[0]>) =>
      resolveThreadOrigin({ lineage, forkedFrom: null, launchedFrom, ...thread }, here);
    const delegatedFrom = { environmentId: there, threadId: parent, title: "Remote parent" };
    const workflowRun = { environmentId: here, runId: "run", workflow: "Ship", step: "Review" };

    expect(resolve({ lineage: { ...lineage, sideChatContextThreadId: parent } })).toEqual({
      kind: "side-chat",
      ref: local,
      title: null,
    });
    expect(resolve({ lineage: { ...child, relationshipToParent: "subagent" } })).toEqual({
      kind: "subagent",
      ref: local,
      title: null,
    });
    expect(resolve({ workflowRun, delegatedFrom })).toEqual({ kind: "workflow", run: workflowRun });
    expect(resolve({ delegatedFrom })).toEqual({
      kind: "subagent",
      ref: { environmentId: there, threadId: parent },
      title: "Remote parent",
    });
    expect(resolve({ lineage: { ...child, relationshipToParent: "fork" } })).toEqual({
      kind: "fork",
      ref: local,
      title: null,
    });
    expect(resolve({})).toEqual({ kind: "launched", ref: launchedFrom, title: null });
    expect(resolve({ launchedFrom: null })).toBeNull();
  });
});

it("reads a reference without an environment as one in the thread's own", () => {
  expect(threadReferenceRef({ threadId: parent }, here)).toEqual({
    environmentId: here,
    threadId: parent,
  });
});

describe("splitThreadNames", () => {
  const long = { threadId: parent, title: "Fix login tests" };
  const short = { threadId: other, title: "Fix login" };

  it("links each name where the summary lists it, and the longer of two that overlap first", () => {
    expect(
      splitThreadNames("2 delegated tasks finished: Fix login tests, Fix login", [short, long]),
    ).toEqual({ parts: ["2 delegated tasks finished: ", long, ", ", short, ""], unnamed: [] });
  });

  it("leaves over threads the text does not list", () => {
    expect(splitThreadNames("Fix logins were delayed", [short])).toEqual({
      parts: ["Fix logins were delayed"],
      unnamed: [short],
    });
  });
});
