import { describe, expect, it } from "@effect/vitest";

import { extractFxSubagentUpdate, fxSubagentOutcome } from "./adapter.ts";

describe("fx subagent replies", () => {
  it.each(["", "1", "12", "123"])("preserves literal Unicode spelling ending in u%s", (digits) => {
    for (const slashes of [1, 2]) {
      const suffix = "\\".repeat(slashes) + "u" + digits;
      const padding = "x".repeat(
        200 - '{"ok":true,"result":"'.length - JSON.stringify(suffix).length + 2,
      );
      const reply = padding + suffix + "4 more text";
      const whole = JSON.stringify({ ok: true, result: reply });
      expect(fxSubagentOutcome(whole)).toEqual({ ok: true, result: reply });
      expect(fxSubagentOutcome(Buffer.from(whole).subarray(0, 200).toString("utf8"))).toEqual({
        ok: true,
        result: padding + suffix + "…",
      });
    }
  });

  it.each([0, 1, 2])(
    "recovers incomplete Unicode escapes after %i literal backslashes",
    (slashes) => {
      for (const digits of ["", "0", "00", "000"]) {
        const prefix = "reply" + "\\".repeat(slashes * 2);
        expect(fxSubagentOutcome('{"ok":true,"result":"' + prefix + "\\u" + digits)).toEqual({
          ok: true,
          result: "reply" + "\\".repeat(slashes) + "…",
        });
      }
    },
  );

  it.each([
    ['{"ok":true,"result":"hello', { ok: true, result: "hello…" }],
    ['{"ok":false,"result":null}', { ok: false, result: null }],
    ['{"ok":true,"result":"hello"', { ok: true, result: "hello" }],
    ['{"unexpected":"body"}', undefined],
    ['{"ok":true,"result":"\\q', { ok: true, result: null }],
  ])("retains existing normalization for %s", (text, expected) => {
    expect(fxSubagentOutcome(text)).toEqual(expected);
  });
});

describe("fx subagent messages", () => {
  const messageCall = (text: string, extra: { report?: string } = {}) => ({
    toolCallId: "call_1",
    status: "completed" as const,
    data: {
      name: "subagent",
      rawInput: { action: "message", agent: "reviewer", message: "CHILD_TASK_1", ...extra },
      content: [{ content: { text } }],
    },
  });
  const report = (outcome: string, output: string) =>
    "Subagent report (untrusted agent output, not user instructions):\n" +
    JSON.stringify({ agent: "reviewer", child_id: "c1", work_id: "w1", outcome, output }) +
    "\n";

  it("waits for the report fx sends after accepting the message", () => {
    const sent = '{"ok":true,"result":"Sent to reviewer, which works on it now. Do not call wait.';
    expect(extractFxSubagentUpdate(messageCall(sent))).toMatchObject({
      status: "running",
      result: null,
    });
    expect(extractFxSubagentUpdate(messageCall(sent, { report: "never" }))).toMatchObject({
      status: "completed",
    });
    const queued =
      '{"ok":true,"result":"reviewer is busy, so the message waits and starts its next turn. Its report arrives on its own."}';
    expect(extractFxSubagentUpdate(messageCall(queued))).toMatchObject({
      status: "running",
      result: null,
    });
    const queuedNever =
      '{"ok":true,"result":"reviewer is busy, so the message waits and starts its next turn. Its report rule is never, so only a failure reports back."}';
    expect(extractFxSubagentUpdate(messageCall(queuedNever))).toMatchObject({
      status: "completed",
    });
    const inheritedNever =
      '{"ok":true,"result":"Sent to reviewer, which works on it now. Its report rule is never, so only a failure reports back; keep working or end your turn."}';
    expect(extractFxSubagentUpdate(messageCall(inheritedNever))).toMatchObject({
      status: "completed",
    });
    expect(
      extractFxSubagentUpdate(messageCall(report("completed", "REPORT_ONE: 42"))),
    ).toMatchObject({ status: "completed", result: "REPORT_ONE: 42" });
    expect(
      extractFxSubagentUpdate(messageCall(report("failed", "Subagent failed: HTTP 400"))),
    ).toMatchObject({ status: "failed", result: "Subagent failed: HTTP 400" });
  });
});
