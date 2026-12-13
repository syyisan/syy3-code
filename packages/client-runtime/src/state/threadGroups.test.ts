import { describe, expect, it } from "vite-plus/test";

import { listedThreadGroups } from "./threadGroups.ts";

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
