import { RENAMED_MCP_TOOLS } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  T3_MCP_TOOL_NAMES,
  isT3McpToolName,
  resolveT3McpSummaryAction,
  resolveT3McpToolDefinition,
  resolveT3McpToolId,
  resolveT3McpToolPresentation,
} from "./t3McpToolPresentation.ts";

describe("resolveT3McpToolPresentation", () => {
  it("recognizes every T3 tool across provider prefixes and completion suffixes", () => {
    for (const tool of T3_MCP_TOOL_NAMES) {
      const presentation = resolveT3McpToolPresentation(tool);
      for (const prefix of [
        "mcp__t3-code__",
        "mcp__t3_code__",
        "mcp__t3code__",
        "T3-code.",
        "t3code.",
        "t3-code-direct.",
        "mcp__t3_code_direct__",
        "t3_code/",
        "t3code:",
        "mcp_t3-code_",
        "T3 Code ",
        "t3-code · ",
      ]) {
        expect(resolveT3McpToolPresentation(`${prefix}${tool} completed`), tool).toEqual(
          presentation,
        );
      }
      expect(resolveT3McpToolPresentation(`mcp__another-server__${tool}`), tool).toBeNull();
    }
  });

  it("matches OpenCode 2's per-thread server names, whose thread ids hold underscores", () => {
    expect(
      resolveT3McpToolPresentation("t3-code-thread_opencode2-adapter_delegate_task")?.displayName,
    ).toBe("Delegate a child task");
    expect(resolveT3McpToolPresentation("t3-code-thread_opencode2-adapter_not_a_tool")).toBeNull();
  });
});

describe("renamed tools", () => {
  it.each(RENAMED_MCP_TOOLS)("resolves %s from an old thread as %s", (before, now) => {
    for (const prefix of ["", "mcp__t3-code__", "t3-code.", "t3-code-thread_opencode2-adapter_"]) {
      expect(resolveT3McpToolId(`${prefix}${before}`)).toBe(now);
      expect(resolveT3McpToolId(`${prefix}${now}`)).toBe(now);
      expect(resolveT3McpToolDefinition(`${prefix}${before}`)).toBe(
        resolveT3McpToolDefinition(now),
      );
    }
    expect(resolveT3McpToolId(`mcp__github__${before}`)).toBeNull();
  });
});

describe("isT3McpToolName", () => {
  it.each([
    "mcp__t3-code__added_later",
    "@t3-code/added_later",
    "@mcp__t3-code__link_issue",
    "syy3_added_later",
  ])("knows %s by its server", (name) => {
    expect(isT3McpToolName(name)).toBe(true);
  });

  it.each(["@github/link_issue", "mcp__github__link_issue", "@t3", ""])(
    "leaves %j to its own server",
    (name) => {
      expect(isT3McpToolName(name)).toBe(false);
    },
  );
});

describe("resolveT3McpToolDefinition", () => {
  it("labels an action tool call as the action it ran", () => {
    expect(
      resolveT3McpToolDefinition("mcp__t3-code__preview_act", { action: "type" })?.labels,
    ).toEqual(resolveT3McpToolDefinition("preview_type")?.labels);
    expect(resolveT3McpToolDefinition("t3_thread_transfer", { action: "fork" })?.displayName).toBe(
      resolveT3McpToolDefinition("t3_thread_fork")?.displayName,
    );
    expect(
      resolveT3McpToolDefinition("t3_thread_configure", { threadId: "thread" })?.labels,
    ).toEqual(resolveT3McpToolDefinition("t3_thread_configuration")?.labels);
    expect(
      resolveT3McpToolDefinition("schedule_task", { args: { scheduledTaskId: "task-1" } })?.labels,
    ).toEqual(resolveT3McpToolDefinition("update_scheduled_task")?.labels);
    expect(resolveT3McpToolDefinition("preview_act", { action: "unknown" })?.labels[2]).toBe(
      "Used",
    );
  });
});

describe("resolveT3McpSummaryAction", () => {
  it("summarizes an action tool by the action each call ran", () => {
    expect(resolveT3McpSummaryAction("mcp__t3-code__t3_queue", { action: "list" })).toBe(
      "queue-list",
    );
    expect(resolveT3McpSummaryAction("t3_queue", { action: "edit" })).toBe("queue-edit");
    expect(resolveT3McpSummaryAction("t3_thread_transfer", { action: "status" })).toBe(
      "thread-transfers",
    );
    expect(resolveT3McpSummaryAction("t3_thread_configure", {})).toBe("thread-configuration");
    expect(
      resolveT3McpSummaryAction("t3_thread_configure", {
        toolName: "t3_thread_configure",
        args: { modelSelection: { provider: "codex", model: "gpt-5" } },
      }),
    ).toBe("thread-configure");
    expect(resolveT3McpSummaryAction("schedule_task", { scheduledTaskId: "task-1" })).toBe(
      "schedule-update",
    );
    expect(resolveT3McpSummaryAction("delegate_task", { task: "x" })).toBe("delegate");
  });
});
