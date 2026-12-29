import { expect, it } from "@effect/vitest";

import { mergeListSlices, parseResumePoint } from "./mergedListPage.ts";

const at = (id: string, updatedAt = "2026-12-27T12:00:00Z") => ({ id, updatedAt });
const options = {
  limit: 2,
  idOf: (row: ReturnType<typeof at>) => row.id,
  compare: (left: ReturnType<typeof at>, right: ReturnType<typeof at>) =>
    right.updatedAt.localeCompare(left.updatedAt),
};

it("does not resend an ID that left and returned to a slice with tied timestamps", () => {
  const load = (first: string, cursor?: string) =>
    mergeListSlices(
      [
        {
          key: "first",
          from: parseResumePoint(cursor)!,
          rows: [at(first), at("b")],
          nextCursor: null,
        },
        {
          key: "second",
          from: parseResumePoint(undefined)!,
          rows: [at("other", "2026-12-28T12:00:00Z")],
          nextCursor: null,
        },
      ],
      options,
    );
  const first = load("a");
  const second = load("c", first.nextCursors.first);
  const third = load("a", second.nextCursors.first);
  expect(first.rows.map((row) => row.id)).toEqual(["other", "a"]);
  expect(second.rows.map((row) => row.id)).toEqual(["other", "c"]);
  expect(third.rows.map((row) => row.id)).toEqual(["other", "b"]);
});

it("continues a cut slice when the host cursor and sent IDs exceed 4096 characters", () => {
  const hostCursor = "a".repeat(4096);
  const rows = [at("a"), at("b"), at("c")];
  const first = mergeListSlices(
    [{ key: "scope", from: parseResumePoint(hostCursor)!, rows, nextCursor: null }],
    options,
  );
  const cursor = first.nextCursors.scope;
  expect(cursor).toBeDefined();
  const second = mergeListSlices(
    [{ key: "scope", from: parseResumePoint(cursor)!, rows, nextCursor: null }],
    options,
  );
  expect(parseResumePoint(cursor)?.cursor).toBe(hostCursor);
  expect(second.rows.map((row) => row.id)).toEqual(["c"]);
  expect(second.nextCursors).toEqual({});
});
