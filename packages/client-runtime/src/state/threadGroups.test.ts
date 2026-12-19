import { describe, expect, it } from "vite-plus/test";

import {
  type EnvironmentId,
  type ProjectId,
  ProviderInstanceId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";

import {
  createListedThreadGroupsCache,
  listedThreadGroups,
  threadGroupName,
  threadGroupPullRequestCount,
} from "./threadGroups.ts";

describe("listedThreadGroups", () => {
  it("lists each open group once by name, leaving out settled and archived ones", () => {
    const thread = (
      group: string | null,
      settledOverride: "settled" | "active" | null = null,
      archivedAt: string | null = null,
    ) => ({
      group: group === null ? null : { id: group, name: group },
      settledOverride,
      archivedAt,
    });
    expect(
      listedThreadGroups([
        thread("release"),
        thread("release", "settled"),
        thread("bugs", "settled"),
        thread("docs", null, "2026-01-01T00:00:00.000Z"),
        thread("api"),
        thread(null),
      ]).map((group) => group.name),
    ).toEqual(["api", "release"]);
  });
});

describe("createListedThreadGroupsCache", () => {
  it("keeps the same array until a group changes", () => {
    const read = createListedThreadGroupsCache();
    const thread = (name: string) => ({
      group: { id: "g", name },
      settledOverride: null,
      archivedAt: null,
    });
    const first = read([thread("api")]);
    expect(read([thread("api"), thread("api")])).toBe(first);
    expect(read([thread("docs")]).map((group) => group.name)).toEqual(["docs"]);
  });
});

describe("threadGroupPullRequestCount", () => {
  it("counts a pull request that a fork kept from its source once", () => {
    const link = (number: number): ThreadPullRequestLink => ({
      host: "github.com",
      repository: "team/repo",
      number,
      url: `https://github.com/team/repo/pull/${number}`,
      source: "manual",
      linkedAt: "2026-01-01T00:00:00.000Z",
      snapshot: null,
      stack: null,
    });
    const member = (pullRequests: ThreadPullRequestLink[]) => ({
      environmentId: "env" as EnvironmentId,
      projectId: "project" as ProjectId,
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
      pullRequests,
      linkedPullRequest: null,
      branchPullRequest: null,
    });
    expect(threadGroupPullRequestCount([member([link(1)]), member([link(1), link(2)])])).toBe(2);
  });
});

describe("threadGroupName", () => {
  it("turns control characters into spaces and keeps what the contract accepts", () => {
    expect(threadGroupName("  Release\tTrain\n")).toBe("Release Train");
    expect(threadGroupName("\t \n")).toBeNull();
    expect(threadGroupName("x".repeat(100))).toBe("x".repeat(80));
  });
});
