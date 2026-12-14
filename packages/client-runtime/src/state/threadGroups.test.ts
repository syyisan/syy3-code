import { describe, expect, it } from "vite-plus/test";

import { createListedThreadGroupsCache, listedThreadGroups } from "./threadGroups.ts";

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
