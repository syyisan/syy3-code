import { describe, expect, it } from "@effect/vitest";
import { consoleMessageFromEvent } from "./headlessChrome.ts";

describe("HTML preview console", () => {
  it("preserves Chrome's counters and durations and explains failed assertions", () => {
    const consoleEvent = (type: string, ...values: ReadonlyArray<string | number>) =>
      consoleMessageFromEvent("Runtime.consoleAPICalled", {
        type,
        args: values.map((value) => ({ type: typeof value, value })),
      });

    expect(consoleEvent("count", "orders: 4")).toEqual({ level: "log", text: "orders: 4" });
    expect(consoleEvent("timeEnd", "hydrate: 12.5 ms")).toEqual({
      level: "log",
      text: "hydrate: 12.5 ms",
    });
    expect(consoleEvent("assert", "Expected %d rows, found %d", 5, 4)).toEqual({
      level: "error",
      text: "Assertion failed: Expected 5 rows, found 4",
    });
    expect(consoleEvent("dir", "literal %s", "value")?.text).toBe("literal %s value");
  });

  it("includes a thrown string when Chrome has no exception description", () => {
    expect(
      consoleMessageFromEvent("Runtime.exceptionThrown", {
        exceptionDetails: {
          text: "Uncaught",
          exception: { type: "string", value: "missing-order-id" },
        },
      }),
    ).toEqual({ level: "error", text: "Uncaught missing-order-id" });
  });
});
