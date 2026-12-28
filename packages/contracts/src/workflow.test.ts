import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  applyWorkflowRunsUpdate,
  WorkflowRunsSubscribeInput,
  WorkflowRunsUpdate,
} from "./workflow.ts";

const decodeUpdate = Schema.decodeUnknownSync(WorkflowRunsUpdate);
const encodeInput = Schema.encodeSync(WorkflowRunsSubscribeInput);
// The input of a server from before `changes`.
const decodeOlderInput = Schema.decodeUnknownSync(Schema.Struct({}));

describe("workflows.subscribe across versions", () => {
  it("reads a whole list from a server that does not send changes", () => {
    const list = { workflows: [], runs: [], questions: [] };
    expect(decodeUpdate(list)).toEqual(list);
  });

  it("asks for changes in a way an older server ignores", () => {
    expect(() => decodeOlderInput(encodeInput({ changes: true }))).not.toThrow();
  });
});

it("orders added questions the same way as a full snapshot with tied times", () => {
  const question = (runId: string, name: string) => ({
    runId,
    name,
    request: null,
    askedAt: "2026-12-26T00:00:00.000Z",
    thread: null,
  });
  const snapshot = {
    workflows: [],
    runs: [],
    questions: [question("a", "😀"), question("b", "approve")],
  };
  expect(
    applyWorkflowRunsUpdate(snapshot, {
      _tag: "changed",
      runs: [],
      removed: [],
      questions: [question("c", "approve"), question("a", "\uE000")],
      closed: [],
    }).questions,
  ).toEqual([
    question("a", "\uE000"),
    question("a", "😀"),
    question("b", "approve"),
    question("c", "approve"),
  ]);
});

it("forgets what the list left out once a change says nothing of it", () => {
  const nothing = { _tag: "changed", runs: [], removed: [], questions: [], closed: [] } as const;
  const unlisted = { runs: 2, questions: 1 };
  const told = applyWorkflowRunsUpdate(undefined, { ...nothing, unlisted });
  expect(told.unlisted).toEqual(unlisted);
  expect(applyWorkflowRunsUpdate(told, nothing)).not.toHaveProperty("unlisted");
});
