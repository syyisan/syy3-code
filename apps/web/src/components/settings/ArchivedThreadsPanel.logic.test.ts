import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { projectSearchPathTerm } from "@t3tools/shared/paletteSearch";
import { expect, it } from "vite-plus/test";
import { filterArchivedThreadGroups } from "./ArchivedThreadsPanel.logic";

it("filters grouped archived threads across environments while keeping their archive order", () => {
  const local = {
    id: ThreadId.make("local"),
    environmentId: EnvironmentId.make("local"),
    environmentLabel: "This machine",
    title: "Fix login",
    project: {
      title: "frontend",
      searchPath: projectSearchPathTerm("C:\\Users\\person\\dev\\frontend"),
    },
    branch: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    latestUserMessageAt: null,
    latestUserAuthoredMessageAt: null,
    opens: null,
  };
  const remote = {
    ...local,
    id: ThreadId.make("remote"),
    environmentId: EnvironmentId.make("remote"),
    environmentLabel: "Build machine",
    title: "Review login",
    project: {
      title: "frontend replica",
      searchPath: projectSearchPathTerm("/home/person/checkouts/replica"),
    },
  };
  const grouped = [{ title: "Product", threads: [remote, local] }];

  expect(filterArchivedThreadGroups(grouped, "  login ")[0]?.threads).toEqual([remote, local]);
  expect(filterArchivedThreadGroups(grouped, "product")[0]?.threads).toEqual([remote, local]);
  expect(filterArchivedThreadGroups(grouped, "build machine")[0]?.threads).toEqual([remote]);
  expect(filterArchivedThreadGroups(grouped, "dev/frontend")[0]?.threads).toEqual([local]);
  expect(filterArchivedThreadGroups(grouped, "checkouts/replica")[0]?.threads).toEqual([remote]);
  expect(filterArchivedThreadGroups(grouped, "person")).toEqual([]);
  const japanese = { ...local, id: ThreadId.make("japanese"), title: "画面の設定を直す" };
  expect(
    filterArchivedThreadGroups([{ title: "Product", threads: [local, japanese] }], "設定")[0]
      ?.threads,
  ).toEqual([japanese]);
  expect(filterArchivedThreadGroups(grouped, "   ")[0]?.threads).toEqual([remote, local]);
});

it("ignores the environment name when only one environment is shown", () => {
  const thread = {
    id: ThreadId.make("only"),
    environmentId: EnvironmentId.make("only"),
    environmentLabel: "This machine",
    title: "Fix login",
    project: { title: "frontend", searchPath: projectSearchPathTerm("/srv/frontend") },
    branch: null,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    latestUserMessageAt: null,
    latestUserAuthoredMessageAt: null,
    opens: null,
  };
  const grouped = [{ title: "Product", threads: [thread] }];
  expect(filterArchivedThreadGroups(grouped, "machine", false)).toEqual([]);
  expect(filterArchivedThreadGroups(grouped, "machine", true)[0]?.threads).toEqual([thread]);
});
