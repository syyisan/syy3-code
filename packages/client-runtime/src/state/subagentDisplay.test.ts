import { describe, expect, it } from "vite-plus/test";

import { ProviderInstanceId } from "@t3tools/contracts";

import {
  remoteSubagentExecution,
  subagentCardDetail,
  subagentDetailPreview,
} from "./subagentDisplay.js";
import { formatSelectedEffort } from "./threadExecution.ts";

describe("remoteSubagentExecution", () => {
  const providerInstanceId = ProviderInstanceId.make("codex");
  const asked = (options?: ReadonlyArray<{ id: string; value: string }>) => ({
    providerInstanceId,
    model: "gpt-5.4",
    modelSelection: {
      instanceId: providerInstanceId,
      model: "gpt-5.4",
      ...(options === undefined ? {} : { options }),
    },
  });
  const low = [{ id: "reasoningEffort", value: "low" }];
  const high = { id: "reasoningEffort", value: "high" };

  it.each([
    ["the effort asked for while it runs", asked(low), "gpt-5.4", "low"],
    ["no effort nobody named", asked(), "gpt-5.4", null],
    [
      "the effort reported when none was asked for",
      { ...asked(), executedEffort: high },
      "gpt-5.4",
      "high",
    ],
    [
      "the reported effort over the one asked for",
      { ...asked(low), executedEffort: high },
      "gpt-5.4",
      "high",
    ],
    [
      "another model without the effort of the one asked for",
      { ...asked(low), executedModel: "gpt-5.4-mini" },
      "gpt-5.4-mini",
      null,
    ],
    [
      "another model with its reported effort",
      { ...asked(low), executedModel: "gpt-5.4-mini", executedEffort: high },
      "gpt-5.4-mini",
      "high",
    ],
    [
      "the model asked for when the report only adds its thinking level",
      { ...asked(low), executedModel: "gpt-5.4-low" },
      "gpt-5.4",
      "low",
    ],
    ["an old record's model alone", { providerInstanceId, model: "gpt-5.4" }, "gpt-5.4", null],
    ["nothing for a record without a model", { providerInstanceId, model: null }, null, null],
  ])("gives %s", (_name, record, model, effort) => {
    const execution = remoteSubagentExecution(record);
    expect(execution.model).toBe(model);
    expect(formatSelectedEffort(execution.modelSelection)).toBe(effort);
  });
});

describe("subagentDetailPreview", () => {
  it("prefers progress for live work and results for settled work", () => {
    const details = { progress: "Reading files", result: "Found two\n  problems" };
    expect(subagentDetailPreview({ ...details, status: "running" })).toBe("Reading files");
    expect(subagentDetailPreview({ ...details, status: "completed" })).toBe("Found two problems");
    expect(
      subagentDetailPreview({ status: "failed", progress: "Last progress", result: " " }),
    ).toBe("Last progress");
    expect(subagentDetailPreview({ status: "pending" })).toBeNull();
  });
});

it.each([279, 280, 281])("preserves the preview boundary at %i characters", (length) => {
  const result = "x".repeat(length);
  expect(subagentDetailPreview({ status: "completed", result })).toBe(
    length > 280 ? "x".repeat(280) + "…" : result,
  );
});

it.each(["🇯🇵", "👩‍💻", "e\u0301"])("keeps %s whole at the preview boundary", (grapheme) => {
  const prefix = "a".repeat(281 - grapheme.length);
  expect(
    subagentDetailPreview({ status: "running", progress: `${prefix}${grapheme} trailing` }),
  ).toBe(`${prefix}…`);
});

it("normalizes Unicode whitespace and ignores a large hidden suffix", () => {
  const progress = " \u00a0Reading\tfiles\n" + "x".repeat(1_000_000);
  expect(subagentDetailPreview({ status: "running", progress })).toBe(
    "Reading files " + "x".repeat(266) + "…",
  );
  expect(
    subagentDetailPreview({ status: "completed", result: "x".repeat(280) + " \n\u2028" }),
  ).toBe("x".repeat(280));
  expect(subagentDetailPreview({ status: "completed", result: "x".repeat(279) + " \n y" })).toBe(
    "x".repeat(279) + "…",
  );
  expect(
    subagentDetailPreview({ status: "running", progress: "\uFEFF\u2029", result: " Done " }),
  ).toBe("Done");
  expect(subagentDetailPreview({ status: "failed", result: "x".repeat(279) + "😀" })).toBe(
    "x".repeat(279) + "…",
  );
});

describe("subagentCardDetail", () => {
  it.each([
    ["![screenshot](screenshots/shot.png) Verified", "screenshot Verified"],
    ["[docs](https://en.wikipedia.org/wiki/T3_(protocol))", "docs"],
    ["[report](outputs/report%20(final).md)", "report"],
    ["[report](outputs/report\\(final.md)", "report"],
    [
      "Summary\n\n## Follow-up\n**Result:** fixed *all* of `snake_case`",
      "Summary Follow-up Result: fixed all of snake_case",
    ],
    ["**Added** `__init__.py` under `src/**/*.ts`", "Added __init__.py under src/**/*.ts"],
    ["Issue #12: 2 * 3 * 4 = 24 and a*b*c", "Issue #12: 2 * 3 * 4 = 24 and a*b*c"],
    [
      "Matched src/**/*.ts and test/**/*.ts, then *.ts,*.js",
      "Matched src/**/*.ts and test/**/*.ts, then *.ts,*.js",
    ],
  ])("shows the card text for %s", (detail, expected) => {
    expect(subagentCardDetail(detail)).toBe(expected);
  });
});
