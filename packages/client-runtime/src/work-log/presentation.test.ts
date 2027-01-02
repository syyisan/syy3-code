import { describe, expect, it, vi } from "vite-plus/test";

import { ThreadId, TurnItemId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { mFallback } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import { compactT3McpToolOutput } from "@t3tools/shared/toolOutput";

import {
  resolveViewedImageAsset,
  contextCompactionTokenCounts,
  summarizeToolGroup,
  workEntryCommandDescription,
  workEntryFileLabel,
  resolveWorkEntryToolPresentation,
  toolGroupSummaryKind,
  toolItemForDisplay,
  type WorkLogPresentationEntry,
  liveThoughtLine,
  workEntryIndicatesToolFailure,
  workEntryDisplayIndicatesToolFailure,
} from "./presentation.js";

describe("contextCompactionTokenCounts", () => {
  it("formats both counts in the given locale", () => {
    expect(
      contextCompactionTokenCounts(
        { status: "completed", beforeTokenCount: 45_600, afterTokenCount: 12_500 },
        "de",
      ),
    ).toEqual({ before: "45,6K", after: "12,5K" });
  });
});

describe("liveThoughtLine", () => {
  it.each(["The area is 3 * 4 * 5 cubic units.", "Matching glob * and the * literal."])(
    "preserves literal markers in %s",
    (thought) => {
      expect(liveThoughtLine(thought)).toBe(thought);
    },
  );

  it("strips bold between code spans and keeps the asterisks inside each one", () => {
    expect(liveThoughtLine("`a` **b** `c**d` and `e` `**f**` **g** `h`")).toBe(
      "a b c**d and e **f** g h",
    );
  });

  it("strips emphasis without removing spaced underscores", () => {
    expect(liveThoughtLine("*em* and _a b_ leave _ these _ alone.")).toBe(
      "em and a b leave _ these _ alone.",
    );
  });

  it.each([
    [
      "Use **bold**, ***both***, 这是**重点**内容 and **Read**/**Write**.",
      "Use bold, both, 这是重点内容 and Read/Write.",
    ],
    ["Use foo**bar**baz now.", "Use foobarbaz now."],
    [
      "Use **API**s, (**a note**) and **npm test**(ci) now.",
      "Use APIs, (a note) and npm test(ci) now.",
    ],
    ["Check **/usr/bin/** now.", "Check /usr/bin/ now."],
    ["Check **/usr/bin** now.", "Check /usr/bin now."],
    [
      "Check **/path with spaces/** now, then **/my dir/**.",
      "Check /path with spaces/ now, then /my dir/.",
    ],
    ["**Exploring apps/web/**\n\nI need to look at the rows.", "Exploring apps/web/"],
    ["Use **multiple\nlines** now.", "Use multiple lines now."],
    ["**Inspecting the repo\n\nCheck packages/**", "Inspecting the repo Check packages/**"],
    [
      "Compare **/*.ts, packages/**/src/**/*.ts, and dist/**.",
      "Compare **/*.ts, packages/**/src/**/*.ts, and dist/**.",
    ],
    [
      "Compare **/*.ts, **/foo/**, and dist/**, then verify **bold**/path and (a+b)**2 = 4.",
      "Compare **/*.ts, **/foo/**, and dist/**, then verify bold/path and (a+b)**2 = 4.",
    ],
    ["Ignore **\\node_modules and build\\** here.", "Ignore **\\node_modules and build\\** here."],
    [
      "Compute 2**3 = 8, (a+b)**(n-1), arr[i]**2, and 2 ** 3.",
      "Compute 2**3 = 8, (a+b)**(n-1), arr[i]**2, and 2 ** 3.",
    ],
    [
      "Square (a+b)**2 and (c)**(d), then f(**opts).",
      "Square (a+b)**2 and (c)**(d), then f(**opts).",
    ],
    ["Redacted ****1234 here.", "Redacted ****1234 here."],
    ["Search `**/foo/**` and `2**3` next.", "Search **/foo/** and 2**3 next."],
    ["Check **the `**/*.ts` glob** in dist/** now.", "Check the **/*.ts glob in dist/** now."],
  ])("strips bold markers and keeps literal double asterisks in %j", (thought, expected) => {
    expect(liveThoughtLine(thought)).toBe(expected);
  });

  it.each([
    ["**First**\n\nBody.\n\n**Second**\n\nMore.\n\n**Third**\n", "Third"],
    ["**First**\r\n\r\nBody.\r\n\r\n**Second**\r\n", "Second"],
    ["**First**\n\n**Note:**", "First"],
    ["**First**\n\n```md\n**Not a heading**\n```\n", "First"],
    ["**First**\n\n````\n```\n**Still code**\n````\n\n**Second**\n", "Second"],
    ["**First**\n\n```inline```\n\n**Second**\n", "Second"],
  ])("follows the latest completed heading outside fenced code in %j", (thought, expected) => {
    expect(liveThoughtLine(thought)).toBe(expected);
  });

  it("tracks completed headings across streamed fences and corrections to earlier lines", () => {
    const start = "**First**\n" + "Still working.\n".repeat(700);
    const fenced = start + "```md\n**Example**\n";
    expect(liveThoughtLine(fenced)).toBe("First");
    expect(liveThoughtLine(fenced + "```\n**Next**")).toBe("First");
    expect(liveThoughtLine(fenced + "```\n**Next**\n")).toBe("Next");
    expect(liveThoughtLine(start + "Intro\n**Example**\n```\n**Next**\nMore")).toBe("Example");
  });

  it("extends a long unfinished sentence and drops it when an earlier line is rewritten", () => {
    const lines = "still working\n".repeat(700);
    const text = "still working ".repeat(700);
    expect(liveThoughtLine(lines + "on it")).toBe(text + "on it");
    expect(liveThoughtLine(lines + "on it\n- now. Later")).toBe(text + "on it now.");
    expect(liveThoughtLine("Now " + lines + "on it")).toBe("Now " + text + "on it");
  });

  it.each([
    ["an early one with an identifier", "I checked user_id.\n"],
    ["a late one", "still working\n".repeat(200) + "I checked user_id.\n"],
  ])("does not rescan a growing thought after its first sentence: %s", (_name, start) => {
    const thought = start + "Checking [field] references\n".repeat(2000);
    const expected = start.trim().replaceAll("\n", " ");
    using replace = vi.spyOn(String.prototype, "replace");
    for (let end = 200; end < thought.length; end += 200) {
      const line = liveThoughtLine(thought.slice(0, end));
      if (end >= start.length) expect(line).toBe(expected);
    }
    const scanned = replace.mock.contexts.map((text) => String(text).length);
    expect(Math.max(...scanned)).toBeLessThanOrEqual(4096);
  });

  it.each([
    ["See [Foo](https://en.wikipedia.org/wiki/Foo_(bar)) now.", "See Foo now."],
    ["See [Foo](https://example.com/a\\)b) now.", "See Foo now."],
    ["See ![diagram](img_(1).png) and [docs](https://x.dev).", "See diagram and docs."],
  ])("keeps only the label of a markdown link in %j", (thought, expected) => {
    expect(liveThoughtLine(thought)).toBe(expected);
  });
});

function commandItem(
  fields: Partial<Extract<OrchestrationV2TurnItem, { type: "command_execution" }>> = {},
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make("command"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-09-08T00:00:00.000Z"),
    type: "command_execution",
    input: 'rg "command not found"',
    ...fields,
  };
}

describe("workEntryIndicatesToolFailure", () => {
  const base = {
    id: "w1",
    createdAt: "2026-01-01T00:00:00.000Z",
    label: "Read",
  };

  it.each([
    [{ exitCode: 2 }, true],
    [{ output: "sh: missing-command: command not found" }, true],
    [{ output: `${"x".repeat(32_768)} command not found` }, false],
    [{ output: "sh: missing-command: command not found", outputIndicatesFailure: false }, false],
  ] as const)(
    "preserves command failure state after removing displayed output: %j",
    (fields, failed) => {
      const structuredPayload = commandItem(fields);
      const entry: WorkLogPresentationEntry = {
        ...base,
        tone: "tool",
        itemType: "command_execution",
        toolLifecycleStatus: "completed",
        structuredPayload,
      };
      expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(failed);
      expect(JSON.stringify(toolItemForDisplay(structuredPayload))).not.toContain('"output":');
    },
  );

  it.each([
    "logs/app.log:12: Error: ENOENT: no such file or directory",
    "fixtures/ci.txt:3: Process exited with exit code 2",
  ])("trusts a zero exit code over failure text in the output and command: %s", (output) => {
    const entry: WorkLogPresentationEntry = {
      ...base,
      tone: "tool",
      itemType: "command_execution",
      toolLifecycleStatus: "completed",
      command: 'rg -n "ENOENT|exit code" logs fixtures',
      structuredPayload: commandItem({ output, exitCode: 0, outputIndicatesFailure: true }),
    };
    expect(workEntryIndicatesToolFailure(entry)).toBe(false);
    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(false);
  });

  it("ignores failure phrases in reasoning text", () => {
    const entry: WorkLogPresentationEntry = {
      ...base,
      label: "Thinking",
      tone: "thinking",
      itemType: "reasoning",
      toolLifecycleStatus: "completed",
      detail: "That exit code 2 is just from listing the deleted directory, which is expected.",
    };
    expect(workEntryIndicatesToolFailure(entry)).toBe(false);
    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(false);
  });

  it("does not treat error text in a command as rendered failure", () => {
    const entry = {
      ...base,
      label: "Ran command",
      tone: "tool",
      toolLifecycleStatus: "completed",
      command: 'rg "file not found"',
      detail: "Found 3 matches",
    } satisfies WorkLogPresentationEntry;

    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(false);

    expect(workEntryIndicatesToolFailure(entry)).toBe(true);
    expect(workEntryDisplayIndicatesToolFailure({ ...entry, detail: "File not found" })).toBe(true);
  });
});

describe("resolveWorkEntryToolPresentation", () => {
  it("shows returned MCP errors as failures even in the live activity row", () => {
    const entry: WorkLogPresentationEntry = {
      id: "clone",
      createdAt: "2026-09-19T00:00:00.000Z",
      tone: "tool",
      label: "T3-code.t3_project_clone",
      toolLifecycleStatus: "inProgress",
      itemType: "dynamic_tool",
      toolData: { output: { isError: true } },
    };
    expect(resolveWorkEntryToolPresentation(entry)?.displayName).toBe(
      "Failed to clone a repository",
    );
    expect(workEntryDisplayIndicatesToolFailure(entry)).toBe(true);
    const childFailure = {
      ...entry,
      label: "T3-code.task_status",
      toolLifecycleStatus: "completed" as const,
      toolData: { output: { taskId: "child", status: "failed", summary: "command not found" } },
    };
    expect(workEntryDisplayIndicatesToolFailure(childFailure)).toBe(false);
  });
  it.each([
    "mcp__t3-code__preview_click",
    "mcp__t3_code__preview_click",
    "mcp__t3code__preview_click",
    "T3-code.preview_click",
    "t3-code · preview_click completed",
    "t3_code/preview_click",
    "preview_click",
  ])("recognizes browser tool names across providers: %s", (label) => {
    expect(resolveWorkEntryToolPresentation({ label })).toEqual({
      displayName: "Clicking in the preview browser",
      icon: "browser",
    });
  });

  it("uses structured MCP identity when the provider supplies a custom title", () => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "Tool call complete",
        toolTitle: "Inspect the current page",
        toolData: { server: "t3-code", tool: "preview_snapshot", result: { title: "Example" } },
      }),
    ).toEqual({ displayName: "Taking a snapshot of the preview page", icon: "browser" });
  });

  it("names the reported outcome when it contradicts the row's verb", () => {
    const row = (tool: string, output: unknown) =>
      resolveWorkEntryToolPresentation({
        label: `T3-code.${tool}`,
        toolLifecycleStatus: "completed",
        toolData: { output: compactT3McpToolOutput(`t3-code.${tool}`, output) },
      })?.displayName;
    expect(row("pull_request_create", { number: 470, created: false })).toBe(
      "Found 1 open pull request",
    );
    expect(row("pull_request_create", { number: 470, created: true })).toBe(
      "Opened a pull request",
    );
    expect(row("ci_rerun", { number: 883, checks: [] })).toBe("Found no failed checks to re-run");
    expect(row("ci_rerun", { number: 883, checks: [{ name: "ci", rerun: true }] })).toBe(
      "Re-ran CI",
    );
    expect(row("pull_request_merge", { number: 1, state: "open" })).toBe(
      "Queued 1 pull request to merge",
    );
  });

  it("uses the summary's state only when the provider omitted a lifecycle status", () => {
    const entry = { label: "T3-code.preview_click" };
    expect(resolveWorkEntryToolPresentation(entry, "inProgress")?.displayName).toBe(
      "Clicking in the preview browser",
    );
    expect(resolveWorkEntryToolPresentation(entry, "completed")?.displayName).toBe(
      "Clicked in the preview browser",
    );
    expect(
      resolveWorkEntryToolPresentation({ ...entry, toolLifecycleStatus: "completed" }, "inProgress")
        ?.displayName,
    ).toBe("Clicked in the preview browser");
    expect(
      resolveWorkEntryToolPresentation({ ...entry, toolLifecycleStatus: "failed" }, "completed")
        ?.displayName,
    ).toBe("Failed to click in the preview browser");
  });

  it.each([
    ["https://github.com/acme/web/pull/7", "PR #7"],
    ["https://gitlab.com/acme/web/-/merge_requests/7", "MR #7"],
  ])("names a linked change request with its host's term (%s)", (url, target) => {
    expect(
      resolveWorkEntryToolPresentation({
        label: "T3-code.link_pull_request",
        toolLifecycleStatus: "completed",
        toolData: { arguments: { url } },
      })?.displayName,
    ).toMatch(new RegExp(` ${target}$`));
  });

  it("does not brand unknown tools or another server's matching tool name", () => {
    for (const label of [
      "mcp__github__preview_click",
      "t3-code.unknown_tool",
      "t3-code.toString",
      "Search files",
    ]) {
      expect(resolveWorkEntryToolPresentation({ label })).toBeNull();
    }
    expect(
      resolveWorkEntryToolPresentation({
        label: "preview_click",
        toolData: { server: "another-server", tool: "preview_click" },
      }),
    ).toBeNull();
  });
});

describe("resolveViewedImageAsset", () => {
  it("requests the file the agent read when its name holds %, # or ?", () => {
    const path = "/Users/me/.grok/sessions/%2FUsers%2Fme%2Fproject/shot #1?/1.jpg";
    expect(
      resolveViewedImageAsset(path, { threadId: ThreadId.make("thread"), workspaceRoot: "/repo" }),
    ).toEqual({
      resource: { _tag: "media-file", threadId: ThreadId.make("thread"), path },
      alt: "1.jpg",
      srcFragment: "",
    });
  });

  it("still decodes a file URL", () => {
    expect(
      resolveViewedImageAsset("file:///repo/my%20shot.png", { threadId: ThreadId.make("thread") })
        ?.resource.path,
    ).toBe("/repo/my shot.png");
  });
});

describe("summarizeToolGroup steps that did not happen", () => {
  type Status = NonNullable<WorkLogPresentationEntry["toolLifecycleStatus"]>;
  const step = (
    itemType: "file_change" | "command_execution",
    toolLifecycleStatus: Status | undefined,
    extra: Partial<WorkLogPresentationEntry> = {},
  ): WorkLogPresentationEntry => ({
    id: "step",
    createdAt: "2026-12-24T00:00:00.000Z",
    label: "Step",
    tone: "tool",
    itemType,
    ...(toolLifecycleStatus && { toolLifecycleStatus }),
    ...extra,
  });
  const edit = (file: string, status?: Status) =>
    step("file_change", status, { changedFiles: [file] });
  const command = (status: Status, fields: Parameters<typeof commandItem>[0] = {}) =>
    step("command_execution", status, { structuredPayload: commandItem(fields) });

  it.each<[string, ReadonlyArray<WorkLogPresentationEntry>]>([
    ["Tried to change 2 files", [edit("a", "failed"), edit("b", "declined"), edit("a", "failed")]],
    ["Changed 1 file", [edit("a", "failed"), edit("b", "failed"), edit("a", "completed")]],
    ["Changed 3 files", [edit("a", "inProgress"), edit("b", "stopped"), edit("c")]],
    ["Tried to run 1 command", [command("failed", { toolNonExecutionKind: "user-rejected" })]],
    ["Ran 1 command", [command("failed", { exitCode: 1 }), command("declined")]],
  ])("says %s", (summary, entries) => {
    expect(summarizeToolGroup(entries).summary).toBe(summary);
  });
});

describe("summarizeToolGroup follow-on clauses", () => {
  const entry = (id: string, itemType: "command_execution" | "file_search", title: string) =>
    ({
      id,
      createdAt: "2026-11-27T00:00:00.000Z",
      label: title,
      tone: "tool",
      itemType,
      toolTitle: title,
      toolLifecycleStatus: "completed",
    }) satisfies WorkLogPresentationEntry;
  const german: Record<string, string> = {
    "Ran 1 command": "1 Befehl ausgeführt",
    "Searched code 1 time": "Code 1-mal durchsucht",
  };
  const resolve: MFunctionType = (message, options) => {
    const english = mFallback(message, options);
    return (german[String(english)] ?? english) as typeof english;
  };
  const entries = [
    entry("cmd", "command_execution", "ls"),
    entry("find", "file_search", "Searched files"),
  ];

  it("keeps German nouns capitalized after the first clause", () => {
    expect(summarizeToolGroup(entries, resolve, "de-DE").summary).toBe(
      "1 Befehl ausgeführt and Code 1-mal durchsucht",
    );
    expect(summarizeToolGroup(entries, resolve).summary).toBe(
      "1 Befehl ausgeführt and code 1-mal durchsucht",
    );
  });

  it("joins three or more labels with the locale's list punctuation", () => {
    const edited = {
      ...entry("web", "command_execution", "Searched the web"),
      itemType: "web_search" as const,
    };
    const summary = (locale?: string) =>
      summarizeToolGroup([...entries, edited], mFallback, locale).summary;
    expect(summary("ja").match(/、/g)).toHaveLength(2);
    expect(summary()).toMatch(/^[^,]+, [^,]+, and [^,]+$/);
  });
});

describe("provider-reported activity labels", () => {
  const entry = (
    payload: Record<string, unknown>,
    toolLifecycleStatus: WorkLogPresentationEntry["toolLifecycleStatus"],
  ): WorkLogPresentationEntry => ({
    id: "entry",
    createdAt: "2026-12-17T00:00:00.000Z",
    label: "Tool",
    tone: "tool",
    ...(toolLifecycleStatus === undefined ? {} : { toolLifecycleStatus }),
    structuredPayload: payload as unknown as OrchestrationV2TurnItem,
  });

  it("names a file the turn created apart from one it edited", () => {
    const label = (
      payload: Record<string, unknown>,
      status: WorkLogPresentationEntry["toolLifecycleStatus"],
    ) => workEntryFileLabel(entry({ type: "file_change", ...payload }, status), mFallback, "a.ts");
    expect(label({ operation: "create" }, "completed")).toBe("Created a.ts");
    expect(label({ operation: "edit" }, "inProgress")).toBe("Editing a.ts");
    expect(label({ operation: "create" }, "failed")).toBe("Failed to create a.ts");
    expect(label({ changes: [{ operation: "add", path: "a.ts" }] }, "completed")).toBe(
      "Created a.ts",
    );
    expect(label({ operation: "delete" }, "completed")).toBeUndefined();
    expect(label({}, "completed")).toBeUndefined();
  });

  it("shows the provider's description of a command with its status", () => {
    const label = (
      description: string | undefined,
      status: WorkLogPresentationEntry["toolLifecycleStatus"],
    ) =>
      workEntryCommandDescription(
        entry({ type: "command_execution", input: "pwd", description }, status),
        mFallback,
      );
    expect(label("Show the folder", "completed")).toBe("Show the folder");
    expect(label("Show the folder", "inProgress")).toBe("Running · Show the folder");
    expect(label(undefined, "completed")).toBeUndefined();
  });
});

describe("summarizeToolGroup approvals", () => {
  const command: WorkLogPresentationEntry = {
    id: "command",
    createdAt: "2026-11-27T00:00:00.000Z",
    label: "pwd",
    tone: "tool",
    itemType: "command_execution",
    command: "pwd",
    toolLifecycleStatus: "completed",
  };
  const approval: WorkLogPresentationEntry = {
    id: "approval",
    createdAt: "2026-11-27T00:00:00.000Z",
    label: "Approval requested",
    tone: "tool",
    itemType: "approval_request",
    requestKind: "command",
    toolLifecycleStatus: "completed",
  };

  it("does not count the approval for a step as a tool of its own", () => {
    expect(summarizeToolGroup([command, approval]).summary).toBe("Ran 1 command");
    expect(toolGroupSummaryKind([command, approval])).toBe("command");
  });

  it("still summarizes a group that only holds an approval", () => {
    expect(summarizeToolGroup([approval]).summary).toBe("Used 1 tool");
  });
});
