import { describe, expect, it } from "vite-plus/test";

import {
  EnvironmentId,
  type ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";

import {
  adjacentGroupMembers,
  createListedThreadGroupsCache,
  listedThreadGroups,
  nestLaunchedThreads,
  searchableThreadGroups,
  threadGroupName,
  threadGroupPullRequestCount,
  threadGroupSearch,
} from "./threadGroups.ts";

describe("nestLaunchedThreads", () => {
  // `id@env<launcher@env`; the environment defaults to "a".
  const ref = (text: string) => {
    const [id, environment = "a"] = text.split("@");
    return {
      threadId: ThreadId.make(id!),
      environmentId: EnvironmentId.make(environment),
    };
  };
  const thread = (text: string, group?: string) => {
    const [own, launcher] = text.split("<");
    const { threadId: id, environmentId } = ref(own!);
    return {
      id,
      environmentId,
      launchedFrom: launcher === undefined ? null : ref(launcher),
      group: group === undefined ? null : { id: group, name: group },
    };
  };
  // One line per row: a bar for each connector that goes on below it, then the thread's id.
  const draw = (rows: ReturnType<typeof nestLaunchedThreads<ReturnType<typeof thread>>>) =>
    rows.map(({ thread: { id }, depth, rails }) => {
      const lines = Array.from({ length: depth + 1 }, (_, level) =>
        rails & (1 << level) ? "|" : ".",
      );
      return `${lines.join("")} ${id}`;
    });

  it.each([
    ["no recorded launcher", ["m", "n", "o"], ["| m", "| n", ". o"]],
    [
      "launched threads between and before their launchers",
      ["s1<m", "n", "m", "s2<m", "t<n"],
      ["| n", "|. t", ". m", ".| s1", ".. s2"],
    ],
    [
      "deeper launches stop at the second step",
      ["m", "a<m", "b<a", "c<b", "d<c", "e<a", "f<m"],
      [". m", ".| a", ".|| b", ".|| c", ".|| d", ".|. e", ".. f"],
    ],
    [
      "the same id on another machine is another thread",
      ["m@b", "m", "x@b<m", "y<m@b"],
      ["| m", "|. y", ". m", ".. x"],
    ],
    ["a launcher outside the list", ["x<gone", "y<x", "z<gone"], ["| x", "|. y", ". z"]],
    ["itself as launcher", ["x<x", "y"], ["| x", ". y"]],
    ["a cycle", ["n", "a<b", "b<c", "c<a", "d<b"], ["| n", ". a", ".. c", "..| b", "... d"]],
  ])("%s", (_, members, expected) => {
    const threads = members.map((text) => thread(text));
    const rows = nestLaunchedThreads(threads);
    expect(draw(rows)).toEqual(expected);
    expect(new Set(rows.map((row) => row.thread))).toEqual(new Set(threads));
    expect(draw(nestLaunchedThreads(rows.map((row) => row.thread)))).toEqual(expected);
  });

  it("nests only within a group, which keeps its place in the list", () => {
    expect(
      adjacentGroupMembers([
        thread("x"),
        thread("s<m", "g"),
        thread("y<m"),
        thread("m", "g"),
        thread("t<m", "h"),
      ]).map(({ id }) => id),
    ).toEqual(["x", "m", "s", "y", "t"]);
  });
});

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

it.each([
  ["Réunion", "reunion", true],
  ["Reunion", "Réu", true],
  ["が", "か", true],
  ["Réunion", "union x", false],
])("finds the group %s when %s is typed: %s", (name, query, found) => {
  const groups = searchableThreadGroups([{ id: "g", name: name.normalize("NFD") }]);
  expect(groups.some(threadGroupSearch(query))).toBe(found);
});
