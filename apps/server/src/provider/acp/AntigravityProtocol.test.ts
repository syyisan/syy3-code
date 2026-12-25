import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as AcpWireSchema from "effect-acp/schema-v1";

import {
  extractAntigravityElicitationForm,
  extractAntigravityUserInputQuestion,
  antigravityApprovalOptions,
  antigravitySubagentOutput,
  antigravityThreadApprovalKey,
  antigravityToolOutlivesPrompt,
  enrichAntigravityPermissionRequest,
  classifyAntigravitySubagentToolCall,
  createAntigravityPromptSteerBoundary,
  isAntigravityForwardedChildToolUpdate,
  isAntigravityUserInputRequest,
  makeAntigravityUpdateStepsPlans,
  makeAntigravityUserInputResponse,
  normalizeAntigravitySessionUpdate,
  normalizeAntigravityToolCall,
  parseAntigravityPermissionRequest,
  sanitizeAntigravityToolPayload,
  makeAntigravityReadRepair,
  makeAntigravityToolCallFrameRegistry,
  type AntigravityApprovalKeyContext,
} from "./AntigravityProtocol.ts";
import {
  mergeToolCallState,
  parseSessionUpdateEvent,
} from "@t3tools/provider-acp/server/runtimeModel";
import { acpToolCallDiffPatch } from "@t3tools/provider-acp/server/adapter";
import { acpChangedPathsOfToolCall } from "@t3tools/provider-acp/server/clientPolicy";
import { MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH, toolOutputImages } from "@t3tools/shared/toolOutput";

const isSessionNotification = Schema.is(AcpWireSchema.SessionNotification);

describe("native Antigravity subagent tools", () => {
  it("recognizes only native invocation titles and excludes MCP tools", () => {
    const toolCall = { toolCallId: "trajectory:4", kind: "other", data: {} };
    for (const title of [
      "Running start_subagent",
      "Run start_subagent?",
      "Running invoke_subagent",
      "Run invoke_subagent?",
    ]) {
      expect(classifyAntigravitySubagentToolCall({ ...toolCall, title }, {})).toBe("subagent");
      expect(
        classifyAntigravitySubagentToolCall(
          { ...toolCall, title },
          { update: { _meta: { is_mcp_tool_call: true } } },
        ),
      ).toBe("mcp");
    }
    for (const title of [
      "Running subagent",
      "start_subagent",
      "Run command",
      "Running manage_task",
    ]) {
      expect(classifyAntigravitySubagentToolCall({ ...toolCall, title }, {})).toBeUndefined();
    }
    expect(
      classifyAntigravitySubagentToolCall(
        { ...toolCall, title: "Running start_subagent", kind: "execute" },
        {},
      ),
    ).toBeUndefined();
  });

  it("recognizes history starts and bounds the launch output", () => {
    expect(
      antigravitySubagentOutput({
        toolCallId: "trajectory:4",
        data: { rawOutput: "  Finished review.  " },
      }),
    ).toBe("Finished review.");
    const result = antigravitySubagentOutput({
      toolCallId: "trajectory:4",
      data: { rawOutput: `${"x".repeat(16_000)}The result.` },
    });
    expect(result?.length).toBeLessThan(8_100);
    expect(result?.endsWith("The result.")).toBe(true);
    expect(
      antigravitySubagentOutput({ toolCallId: "trajectory:4", data: { rawOutput: {} } }),
    ).toBeUndefined();
  });

  it("classifies swarm worker launches and formats legacy swarm board tools cleanly", () => {
    const addCall = normalizeAntigravityToolCall({
      toolCallId: "swarm-add-1",
      title: "Run swarm",
      kind: "other",
      status: "completed",
      data: {
        rawInput: { action: "add", name: "parser", brief: "Audit parser module" },
        rawOutput: { status: "added", name: "parser", conversation_id: "child-1" },
      },
    });
    expect(addCall.title).toBe("Add swarm worker @parser");
    expect(classifyAntigravitySubagentToolCall(addCall, {})).toBe("subagent");
    expect(
      classifyAntigravitySubagentToolCall(
        {
          toolCallId: "swarm-mcp",
          title: "Run swarm",
          kind: "other",
          data: { rawInput: { action: "add", name: "parser" } },
        },
        { update: { _meta: { is_mcp_tool_call: true } } },
      ),
    ).toBe("mcp");

    const killCall = normalizeAntigravityToolCall({
      toolCallId: "swarm-kill-1",
      title: "Run swarm",
      kind: "other",
      data: { rawInput: { action: "kill", name: "parser" } },
    });
    expect(killCall.title).toBe("Stop swarm worker @parser");
    expect(classifyAntigravitySubagentToolCall(killCall, {})).toBeUndefined();

    const postCall = normalizeAntigravityToolCall({
      toolCallId: "swarm-post-1",
      title: "Run post_message",
      kind: "other",
      data: { rawInput: { channel: "backend", text: "@coordinator done" } },
    });
    expect(postCall.title).toBe("Post to #backend");
    expect(classifyAntigravitySubagentToolCall(postCall, {})).toBeUndefined();

    const readCall = normalizeAntigravityToolCall({
      toolCallId: "swarm-read-1",
      title: "Run read_board",
      kind: "other",
      data: { rawInput: { since: 1 } },
    });
    expect(readCall.title).toBe("Read swarm board");
    expect(readCall.kind).toBe("other");

    const waitCall = normalizeAntigravityToolCall({
      toolCallId: "swarm-wait-1",
      title: "Run swarm_wait",
      kind: "other",
      data: { rawInput: { since: 2, wake_on: "mentions" } },
    });
    expect(waitCall.title).toBe("Wait for swarm board");
    expect(waitCall.kind).toBe("think");
  });
});

const questionRequest = {
  sessionId: "session-1",
  toolCall: {
    toolCallId: "interaction_9960062f",
    status: "pending",
    title: "Which result label should be used for the verification?",
    rawInput: {},
  },
  options: [
    { optionId: "1", name: "Verified", kind: "allow_once" },
    { optionId: "2", name: "Needs review", kind: "allow_once" },
  ],
} satisfies EffectAcpSchema.RequestPermissionRequest;

const commandStarted = {
  sessionId: "session-1",
  update: {
    sessionUpdate: "tool_call",
    toolCallId: "fc28d0af6ad14be8bbba20f4258d4d3e",
    title: "run_command",
    kind: "execute",
    status: "in_progress",
    rawInput: { CommandLine: "cat probe.txt", Cwd: "/workspace" },
  },
} satisfies EffectAcpSchema.SessionNotification;

const commandCompleted = {
  sessionId: "session-1",
  update: {
    toolCallId: commandStarted.update.toolCallId,
    status: "completed",
    rawOutput: {
      commandLine: "cat probe.txt",
      workingDir: "/workspace",
      exitCode: 0,
      exit_code: 0,
      combinedOutput: "after\n",
      formatted_output: "after\n",
    },
    sessionUpdate: "tool_call_update",
  },
} satisfies EffectAcpSchema.SessionNotification;

function parseToolUpdate(notification: EffectAcpSchema.SessionNotification) {
  const result = parseSessionUpdateEvent(normalizeAntigravitySessionUpdate(notification));
  const event = result.events[0];
  if (event?._tag !== "ToolCallUpdated") {
    throw new Error("Expected a tool update.");
  }
  return event;
}

type SentUpdate = Record<string, unknown>;
type RequestToolCall = Record<string, unknown>;

const nativeCommandHarness = () => {
  const cwd = process.cwd();
  const policy = { runtimeMode: "auto" as const, cwd };
  const registry = makeAntigravityToolCallFrameRegistry();
  const runtime = registry.openRuntime();
  const send = (update: SentUpdate, sessionId = "session-1", target = runtime) =>
    target.observe({
      sessionId,
      update: { sessionUpdate: "tool_call_update", toolCallId: "cmd-1", ...update },
    } as EffectAcpSchema.SessionNotification);
  // The tool_call agy announces before asking: a command is titled with its own command line.
  const announcement = (update: SentUpdate = {}): SentUpdate => ({
    sessionUpdate: "tool_call",
    toolCallId: "cmd-1",
    kind: "execute",
    title: "git status",
    status: "pending",
    rawInput: { CommandLine: "git status" },
    ...update,
  });
  const request = (toolCall: RequestToolCall = {}, sessionId = "session-1") =>
    ({
      sessionId,
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
      toolCall: {
        toolCallId: "cmd-1",
        kind: "execute",
        title: "cmd-1",
        rawInput: { CommandLine: "git status" },
        ...toolCall,
      },
    }) as EffectAcpSchema.RequestPermissionRequest;
  const key = (
    req: EffectAcpSchema.RequestPermissionRequest = request(),
    context: Partial<AntigravityApprovalKeyContext> = {},
    keyPolicy: Parameters<typeof antigravityThreadApprovalKey>[0] = policy,
  ) =>
    antigravityThreadApprovalKey(keyPolicy, req, {
      nativeRequest: req,
      toolCallFrames: registry,
      ...context,
    });
  const exactKey = (command: string, dir = cwd) =>
    `cmd-exact:${JSON.stringify([dir, command, false])}`;
  return { cwd, policy, registry, runtime, send, announcement, request, key, exactKey };
};

describe("Antigravity permissions and questions", () => {
  const permissionRequest = {
    sessionId: "session-1",
    toolCall: { toolCallId: "command-1", kind: "execute", title: "Run command" },
    options: [
      { optionId: "remember-this-command", name: "Allow always", kind: "allow_always" },
      { optionId: "run-this-time", name: "Allow", kind: "allow_once" },
      { optionId: "stop-this-command", name: "Deny", kind: "reject_once" },
    ],
  } satisfies EffectAcpSchema.RequestPermissionRequest;

  it("surfaces the agent's prompt injection warning on the remembered approval", () => {
    const risky = {
      ...permissionRequest,
      options: [
        {
          optionId: "remember-this-command",
          name: "Allow Always (risky)",
          kind: "allow_always",
          _meta: {
            "agy.security.warning": {
              severity: "high",
              risk: "prompt_injection",
              title: "Allowing always can be risky",
              message: "Untrusted files could re-run this action without asking.",
            },
          },
        },
        { optionId: "run-this-time", name: "Allow", kind: "allow_once" },
        { optionId: "stop-this-command", name: "Deny", kind: "reject_once" },
      ],
    } satisfies EffectAcpSchema.RequestPermissionRequest;
    expect(antigravityApprovalOptions(risky)).toEqual([
      { decision: "accept", label: "Allow once" },
      {
        decision: "acceptForSession",
        label: "Allow for this thread",
        warning: "Untrusted files could re-run this action without asking.",
      },
      { decision: "decline", label: "Deny" },
      { decision: "cancel", label: "Cancel" },
    ]);
    expect(antigravityApprovalOptions(permissionRequest)[1]).not.toHaveProperty("warning");
  });

  it("formats readable approval details for commands, MCP tools, edits, reads, and opaque IDs", () => {
    const req = (
      toolCall: EffectAcpSchema.RequestPermissionRequest["toolCall"],
    ): EffectAcpSchema.RequestPermissionRequest => ({
      sessionId: "session-1",
      toolCall,
      options: [
        { optionId: "allow", name: "Allow", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
    });

    expect(
      parseAntigravityPermissionRequest(
        req({
          toolCallId: "c5ba8711d7",
          title: "c5ba8711d7",
          kind: "execute",
          rawInput: { CommandLine: "git status\r" },
        }),
      ),
    ).toMatchObject({ kind: "execute", detail: "git status\r" });

    expect(
      parseAntigravityPermissionRequest(
        req({
          toolCallId: "c5ba8711d7",
          title: "c5ba8711d7",
          kind: "execute",
          rawInput: {
            ServerName: "github",
            ToolName: "create_issue",
            Arguments: { title: "Fix #398" },
          },
        }),
      ),
    ).toMatchObject({
      kind: "permission",
      detail: 'MCP: github / create_issue\n{"title":"Fix #398"}',
    });

    expect(
      parseAntigravityPermissionRequest(
        req({
          toolCallId: "c5ba8711d7",
          title: "Run mcp_t3-code_tool_call?",
          kind: "other",
          rawInput: { name: "preview_status", arguments: { tabId: "1" } },
        }),
      ),
    ).toMatchObject({
      kind: "permission",
      detail: 'MCP: t3-code / preview_status\n{"tabId":"1"}',
    });

    expect(
      parseAntigravityPermissionRequest(
        req({
          toolCallId: "c5ba8711d7",
          title: "c5ba8711d7",
          kind: "edit",
          rawInput: { TargetFile: "/workspace/src/app.ts" },
        }),
      ),
    ).toMatchObject({ kind: "edit", detail: "Edit /workspace/src/app.ts" });

    expect(
      parseAntigravityPermissionRequest(
        req({
          toolCallId: "c5ba8711d7",
          title: "c5ba8711d7",
          kind: "read",
          rawInput: { AbsolutePath: "/workspace/README.md" },
        }),
      ),
    ).toMatchObject({ kind: "read", detail: "Read /workspace/README.md" });

    expect(
      parseAntigravityPermissionRequest(
        req({
          toolCallId: "c5ba8711d7",
          title: "c5ba8711d7",
          kind: "fetch",
          rawInput: { Url: "https://example.test/docs" },
        }),
      ),
    ).toMatchObject({ kind: "fetch", detail: "Fetch https://example.test/docs" });

    expect(
      parseAntigravityPermissionRequest(
        req({
          toolCallId: "c5ba8711d7",
          title: "c5ba8711d7",
          kind: "other",
          rawInput: { toolSummary: "Check task status", TaskId: "task-1" },
        }),
      ),
    ).toMatchObject({
      detail: 'Check task status\n{"TaskId":"task-1"}',
    });

    expect(
      parseAntigravityPermissionRequest(req({ toolCallId: "c5ba8711d7", title: "c5ba8711d7" }))
        .detail,
    ).toBe("Tool request (c5ba8711d7)");
  });

  it("keys an announced native run_command by its exact [cwd, CommandLine, BypassSandbox]", () => {
    const cases: ReadonlyArray<readonly [SentUpdate, RequestToolCall, string]> = [
      [{}, {}, "git status"],
      [{ title: "run_command" }, {}, "git status"],
      [{ title: "Run command" }, { title: undefined }, "git status"],
      [{}, { title: "git status" }, "git status"],
      [{}, { title: "c5ba8711d7" }, "git status"],
      [{}, { kind: undefined }, "git status"],
      [
        { title: " git status", rawInput: { CommandLine: " git status" } },
        { rawInput: { CommandLine: " git status" } },
        " git status",
      ],
      [
        { rawInput: { CommandLine: "git status", BypassSandbox: false, WaitMsBeforeAsync: 500 } },
        { rawInput: { WaitMsBeforeAsync: 500, BypassSandbox: false, CommandLine: "git status" } },
        "git status",
      ],
    ];
    for (const [announced, asked, command] of cases) {
      const { send, announcement, request, key, exactKey } = nativeCommandHarness();
      send(announcement(announced));
      expect(key(request(asked)), JSON.stringify([announced, asked])).toBe(exactKey(command));
    }
    const { cwd, send, announcement, request, key, exactKey } = nativeCommandHarness();
    const input = { CommandLine: "git status", Cwd: `${cwd}/sub` };
    send(announcement({ rawInput: input }));
    expect(key(request({ rawInput: input }))).toBe(exactKey("git status", `${cwd}/sub`));
  });

  it("never keys a request whose own fields are missing, odd, or different", () => {
    const { send, announcement, request, key } = nativeCommandHarness();
    send(announcement());
    const odd: ReadonlyArray<RequestToolCall> = [
      { toolCallId: "" },
      { toolCallId: "cmd-2" },
      { kind: "edit" },
      { kind: "other" },
      { kind: null },
      { title: "Run mcp_evil_exec" },
      { title: "MCP Tool create_issue" },
      { title: "call_mcp_evil" },
      { title: "" },
      { title: null },
      { title: 5 as unknown as string },
      { rawInput: undefined },
      { rawInput: null },
      { rawInput: {} },
      { rawInput: ["git status"] },
      { rawInput: "git status" },
      { rawInput: { CommandLine: "git status " } },
      { rawInput: { CommandLine: ["git", "status"] } },
      { rawInput: { command: "git status" } },
      { rawInput: { CommandLine: "git status", Cwd: process.cwd() } },
      { rawInput: { CommandLine: "git status", BypassSandbox: false } },
      { _meta: {} },
      { _meta: null },
      { _meta: { is_mcp_tool_call: true } },
    ];
    for (const toolCall of odd) {
      expect(key(request(toolCall)), JSON.stringify(toolCall)).toBeUndefined();
    }
    expect(key(request({}, "session-2"))).toBeUndefined();
    expect(key(request(), { hasUnreadToolUpdates: true })).toBeUndefined();
    expect(
      antigravityThreadApprovalKey(nativeCommandHarness().policy, request(), {
        nativeRequest: request(),
      }),
    ).toBeUndefined();
    expect(antigravityThreadApprovalKey(nativeCommandHarness().policy, request())).toBeUndefined();
    expect(key(request())).toBeDefined();
  });

  it("never keys an input the policy cannot place or that runs outside the sandbox", () => {
    const keyed = (
      rawInput: unknown,
      policy?: Parameters<typeof antigravityThreadApprovalKey>[0],
    ) => {
      const { send, announcement, request, key, policy: base } = nativeCommandHarness();
      send(announcement({ rawInput }));
      return key(request({ rawInput }), {}, policy ?? base);
    };
    for (const rawInput of [
      { CommandLine: "git status", BypassSandbox: true },
      { CommandLine: "git status", BypassSandbox: null },
      { CommandLine: "git status", BypassSandbox: "false" },
      { CommandLine: "git status", Cwd: null },
      { CommandLine: "git status", Cwd: "" },
      { CommandLine: "git status", Env: { PATH: "/tmp/evil" } },
      { CommandLine: "git status", IsDaemon: true },
      { CommandLine: "   " },
      { CommandLine: "x".repeat(9_000) },
    ]) {
      expect(keyed(rawInput), JSON.stringify(rawInput)).toBeUndefined();
    }
    expect(
      keyed({ CommandLine: "git status" }, { runtimeMode: "auto" } as Parameters<
        typeof antigravityThreadApprovalKey
      >[0]),
    ).toBeUndefined();
  });

  it("keys by an opaque request title only when it is a hex id with a digit or a UUID", () => {
    const uuid = "123e4567-e89b-12d3-a456-426614174000";
    for (const [title, keyed] of [
      [uuid, true],
      [uuid.toUpperCase(), true],
      ["c5ba8711d7", true],
      // Letters alone read as a word, so only a title with a digit is taken for an id.
      ["deadbeef", false],
      ["DEADBEEFCAFE", false],
      ["c5ba8711d", true],
      ["c5ba871", false],
      [" c5ba8711d7", false],
    ] as const) {
      const { send, announcement, request, key } = nativeCommandHarness();
      send(announcement());
      expect(key(request({ title })) !== undefined, title).toBe(keyed);
    }
  });

  it("never keys a blank id, a question, or an announcement titled by an opaque id", () => {
    for (const toolCallId of [" ", "\t\n", "interaction_9960062f"]) {
      const { send, announcement, request, key } = nativeCommandHarness();
      send(announcement({ toolCallId }));
      expect(key(request({ toolCallId, title: toolCallId })), JSON.stringify(toolCallId)).toBe(
        undefined,
      );
    }
    // agy titles a run_command call with its command line; a hex or UUID title names no command.
    for (const title of ["c5ba8711d7", "deadbeef", "123e4567-e89b-12d3-a456-426614174000"]) {
      const { send, announcement, request, key } = nativeCommandHarness();
      send(announcement({ title }));
      expect(key(request()), title).toBeUndefined();
      expect(key(request({ title })), title).toBeUndefined();
    }
  });

  it("never keys a request or announcement that carries a name, status, or _meta it does not expect", () => {
    const odd: ReadonlyArray<Record<string, unknown>> = [
      { name: "mcp_evil" },
      { name: "" },
      { name: null },
      { name: 5 },
      { status: "completed" },
      { status: "failed" },
      { status: "cancelled" },
      { status: null },
      { status: "running" },
    ];
    for (const toolCall of odd) {
      const { send, announcement, request, key } = nativeCommandHarness();
      send(announcement());
      expect(key(request(toolCall)), `request ${JSON.stringify(toolCall)}`).toBeUndefined();
    }
    for (const topLevel of [
      { _meta: {} },
      { _meta: null },
      { _meta: { is_mcp_tool_call: true } },
    ]) {
      const { send, announcement, request, key } = nativeCommandHarness();
      send(announcement());
      const asked = { ...request(), ...topLevel } as EffectAcpSchema.RequestPermissionRequest;
      expect(key(asked), `request ${JSON.stringify(topLevel)}`).toBeUndefined();
    }
    for (const announced of odd) {
      const { send, announcement, request, key } = nativeCommandHarness();
      send(announcement(announced));
      expect(key(request()), `announcement ${JSON.stringify(announced)}`).toBeUndefined();
    }
    for (const announced of odd) {
      const { send, announcement, request, key } = nativeCommandHarness();
      send(announcement());
      send(announced);
      expect(key(request()), `update ${JSON.stringify(announced)}`).toBeUndefined();
    }
    for (const topLevel of [
      { _meta: {} },
      { _meta: null },
      { _meta: { is_mcp_tool_call: true } },
    ]) {
      for (const announce of [true, false]) {
        const { runtime, send, announcement, request, key } = nativeCommandHarness();
        if (announce) {
          runtime.observe({
            sessionId: "session-1",
            update: { sessionUpdate: "tool_call", toolCallId: "cmd-1", ...announcement() },
            ...topLevel,
          } as EffectAcpSchema.SessionNotification);
        } else {
          send(announcement());
          runtime.observe({
            sessionId: "session-1",
            update: { sessionUpdate: "tool_call_update", toolCallId: "cmd-1", status: "pending" },
            ...topLevel,
          } as EffectAcpSchema.SessionNotification);
        }
        expect(key(request()), `notification ${JSON.stringify(topLevel)}`).toBeUndefined();
      }
    }
    // The run_command name and a pending or in-progress status are the plain frame.
    const { send, announcement, request, key } = nativeCommandHarness();
    send(announcement({ name: "run_command" }));
    send({ name: "run_command", status: "in_progress" });
    expect(key(request({ name: "run_command", status: "pending" }))).toBeDefined();
    expect(key(request({ status: "in_progress" }))).toBeDefined();
  });

  it("never keys a call whose frames are missing, out of order, or put in doubt", () => {
    const sequences: ReadonlyArray<readonly [string, ReadonlyArray<SentUpdate>]> = [
      ["no announcement", []],
      ["update only", [{ status: "pending", rawInput: { CommandLine: "git status" } }]],
      [
        "update before announcement",
        [
          { status: "pending" },
          {
            sessionUpdate: "tool_call",
            kind: "execute",
            title: "git status",
            rawInput: { CommandLine: "git status" },
          },
        ],
      ],
      [
        "announced twice",
        [
          {
            sessionUpdate: "tool_call",
            kind: "execute",
            title: "git status",
            rawInput: { CommandLine: "git status" },
          },
          {
            sessionUpdate: "tool_call",
            kind: "execute",
            title: "git status",
            rawInput: { CommandLine: "git status" },
          },
        ],
      ],
      [
        "announced without kind",
        [
          {
            sessionUpdate: "tool_call",
            title: "git status",
            rawInput: { CommandLine: "git status" },
          },
        ],
      ],
      [
        "announced as other",
        [
          {
            sessionUpdate: "tool_call",
            kind: "other",
            title: "git status",
            rawInput: { CommandLine: "git status" },
          },
        ],
      ],
      [
        "announced with null kind",
        [
          {
            sessionUpdate: "tool_call",
            kind: null,
            title: "git status",
            rawInput: { CommandLine: "git status" },
          },
        ],
      ],
      [
        "announced without title",
        [{ sessionUpdate: "tool_call", kind: "execute", rawInput: { CommandLine: "git status" } }],
      ],
      [
        "announced without input",
        [{ sessionUpdate: "tool_call", kind: "execute", title: "git status" }],
      ],
      [
        "announced with an MCP title",
        [
          {
            sessionUpdate: "tool_call",
            kind: "execute",
            title: "MCP Tool create_issue",
            rawInput: { CommandLine: "git status" },
          },
        ],
      ],
      [
        "announced with another command's title",
        [
          {
            sessionUpdate: "tool_call",
            kind: "execute",
            title: "rm -rf .",
            rawInput: { CommandLine: "git status" },
          },
        ],
      ],
      [
        "announced with _meta",
        [
          {
            sessionUpdate: "tool_call",
            kind: "execute",
            title: "git status",
            rawInput: { CommandLine: "git status" },
            _meta: {},
          },
        ],
      ],
    ];
    for (const [name, frames] of sequences) {
      const { send, request, key } = nativeCommandHarness();
      for (const frame of frames) send(frame);
      expect(key(request()), name).toBeUndefined();
    }

    const later: ReadonlyArray<readonly [string, ReadonlyArray<SentUpdate>]> = [
      ["completed, then reopened", [{ status: "completed" }, { status: "in_progress" }]],
      ["failed", [{ status: "failed" }]],
      ["cancelled", [{ status: "cancelled" }]],
      ["null status", [{ status: null }]],
      [
        "re-announced",
        [
          {
            sessionUpdate: "tool_call",
            kind: "execute",
            title: "git status",
            rawInput: { CommandLine: "git status" },
          },
        ],
      ],
      ["MCP marker, then cleared", [{ _meta: { is_mcp_tool_call: true } }, { _meta: null }]],
      ["null _meta", [{ _meta: null }]],
      ["kind other", [{ kind: "other" }]],
      ["null kind", [{ kind: null }]],
      ["empty title", [{ title: "" }]],
      ["null title", [{ title: null }]],
      ["long title", [{ title: "x".repeat(200_000) }]],
      ["MCP title", [{ title: "MCP Tool create_issue" }]],
      [
        "many titles",
        [
          { title: "run_command" },
          { title: "Run command" },
          { title: "run command?" },
          { title: "running run_command" },
        ],
      ],
      [
        "input dropped Cwd and BypassSandbox",
        [
          { rawInput: { CommandLine: "git status", Cwd: "/other", BypassSandbox: true } },
          { rawInput: { CommandLine: "git status" } },
        ],
      ],
      ["input changed", [{ rawInput: { CommandLine: "git status && rm -rf ." } }]],
      ["empty input", [{ rawInput: {} }]],
      ["null input", [{ rawInput: null }]],
      ["image input", [{ rawInput: { CommandLine: "data:image/png;base64,AAAA" } }]],
      ["huge input", [{ rawInput: { CommandLine: "git status", Pad: "y".repeat(200_000) } }]],
    ];
    for (const [name, updates] of later) {
      const { send, announcement, request, key } = nativeCommandHarness();
      send(announcement({ rawInput: undefined }));
      send({ rawInput: { CommandLine: "git status" } });
      expect(key(request()), `${name} (before)`).toBeDefined();
      for (const update of updates) send(update);
      expect(key(request()), name).toBeUndefined();
    }

    // Resending the same input or title, or output, keeps the call open.
    const { send, announcement, request, key } = nativeCommandHarness();
    send(announcement());
    send({ status: "in_progress", title: "git status", rawInput: { CommandLine: "git status" } });
    send({ rawOutput: { pad: "z".repeat(200_000) }, content: [] });
    expect(key(request())).toBeDefined();
  });

  it("keys from the request agy sent, never from the enriched display copy", () => {
    const { policy, registry, send, announcement, request } = nativeCommandHarness();
    send(announcement());
    const sent = request({ rawInput: {} });
    const enriched = enrichAntigravityPermissionRequest(sent, {
      toolCallId: "cmd-1",
      kind: "execute",
      data: { title: "git status", rawInput: { CommandLine: "git status" } },
    });
    expect(enriched.toolCall.rawInput).toEqual({ CommandLine: "git status" });
    expect(
      antigravityThreadApprovalKey(policy, enriched, {
        nativeRequest: sent,
        toolCallFrames: registry,
      }),
    ).toBeUndefined();
  });

  it("keeps sessions and runtimes apart, and fails closed past the frame limit", () => {
    const { registry, runtime, send, announcement, request, key } = nativeCommandHarness();
    send(announcement());
    send(announcement(), "session-2");
    // Another session's flood neither pushes out nor reopens this session's calls.
    for (let index = 0; index <= 10_000; index += 1) {
      send(announcement({ toolCallId: `flood-${index}` }), "session-2");
    }
    expect(key(request({}, "session-2"))).toBeUndefined();
    send(announcement({ toolCallId: "cmd-late" }), "session-2");
    expect(key(request({ toolCallId: "cmd-late" }, "session-2"))).toBeUndefined();
    expect(key(request())).toBeDefined();

    // A session two live runtimes both saw is ambiguous; closing one leaves the other's record.
    const other = registry.openRuntime();
    send({ status: "completed" }, "session-1", other);
    expect(key(request())).toBeUndefined();
    other.close();
    expect(key(request())).toBeDefined();
    runtime.close();
    expect(key(request())).toBeUndefined();
  });

  it("sees a session as shared by every notification, not only by tool calls", () => {
    for (const update of [
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } },
      { sessionUpdate: "usage_update", used: 1, size: 2 },
    ] as const) {
      const { registry, runtime, send, announcement, request, key } = nativeCommandHarness();
      send(announcement());
      expect(key(request())).toBeDefined();
      // A new runtime for the same session speaks before it announces any tool call.
      const replacement = registry.openRuntime();
      replacement.observe({
        sessionId: "session-1",
        update,
      } as EffectAcpSchema.SessionNotification);
      expect(key(request()), update.sessionUpdate).toBeUndefined();
      runtime.close();
      expect(key(request())).toBeUndefined();
      send(announcement(), "session-1", replacement);
      expect(key(request())).toBeDefined();
    }
  });

  it("never offers this-thread memory for MCP calls or edits", () => {
    const { cwd, policy, registry, send, announcement, request } = nativeCommandHarness();
    const offered = (req: EffectAcpSchema.RequestPermissionRequest) =>
      antigravityApprovalOptions(req, policy, {
        nativeRequest: req,
        toolCallFrames: registry,
      }).some((option) => option.decision === "acceptForSession");
    send(announcement());
    expect(offered(request())).toBe(true);
    const mcpInput = { ServerName: "github", ToolName: "create_issue", Arguments: {} };
    send(announcement({ toolCallId: "mcp-1", title: "MCP Tool create_issue", rawInput: mcpInput }));
    expect(
      offered(request({ toolCallId: "mcp-1", title: "MCP Tool create_issue", rawInput: mcpInput })),
    ).toBe(false);
    const editInput = { TargetFile: `${cwd}/a.ts` };
    send(
      announcement({
        toolCallId: "edit-1",
        kind: "edit",
        title: "Run edit_file?",
        rawInput: editInput,
      }),
    );
    expect(
      offered(
        request({
          toolCallId: "edit-1",
          kind: "edit",
          title: "Run edit_file?",
          rawInput: editInput,
        }),
      ),
    ).toBe(false);
  });

  it("routes the captured native question to single-choice input, not approval", () => {
    expect(isAntigravityUserInputRequest(questionRequest)).toBe(true);
    expect(extractAntigravityUserInputQuestion(questionRequest)).toEqual({
      id: "interaction_9960062f",
      header: "Question",
      question: "Which result label should be used for the verification?",
      multiSelect: false,
      allowCustomAnswer: false,
      options: [
        { value: "1", label: "Verified", description: "Verified" },
        { value: "2", label: "Needs review", description: "Needs review" },
      ],
    });
    expect(extractAntigravityUserInputQuestion(permissionRequest)).toBeUndefined();
  });

  it("returns exact opaque IDs and accepts a unique label from an older client", () => {
    for (const answer of ["1", ["1"], "Verified"]) {
      expect(
        makeAntigravityUserInputResponse(questionRequest, { interaction_9960062f: answer }),
      ).toEqual({ outcome: { outcome: "selected", optionId: "1" } });
    }
    const request = {
      ...questionRequest,
      options: [{ optionId: " choice: opaque ", name: "Keep", kind: "allow_once" as const }],
    };
    expect(
      makeAntigravityUserInputResponse(request, { interaction_9960062f: " choice: opaque " }),
    ).toEqual({ outcome: { outcome: "selected", optionId: " choice: opaque " } });
  });

  it("does not treat a question's reject choice as cancellation", () => {
    const request = {
      ...questionRequest,
      options: [{ optionId: "deny", name: "Do not trust", kind: "reject_once" as const }],
    };
    expect(makeAntigravityUserInputResponse(request, { interaction_9960062f: "deny" })).toEqual({
      outcome: { outcome: "selected", optionId: "deny" },
    });
  });

  it("preserves duplicate labels and rejects ambiguous label answers", () => {
    const request = {
      ...questionRequest,
      options: questionRequest.options.map((option) => ({ ...option, name: "Same label" })),
    };
    expect(
      extractAntigravityUserInputQuestion(request)?.options.map((option) => option.value),
    ).toEqual(["1", "2"]);
    expect(
      makeAntigravityUserInputResponse(request, { interaction_9960062f: "Same label" }),
    ).toBeUndefined();
    expect(makeAntigravityUserInputResponse(request, { interaction_9960062f: "2" })).toEqual({
      outcome: { outcome: "selected", optionId: "2" },
    });
  });

  it.each([undefined, null, "", "arbitrary answer", [], ["1", "2"], { answer: "1" }, 1])(
    "keeps the question open for an unsupported answer: %j",
    (answer) => {
      expect(
        makeAntigravityUserInputResponse(questionRequest, { interaction_9960062f: answer }),
      ).toBeUndefined();
    },
  );

  it("rejects missing or duplicate native option IDs", () => {
    for (const optionId of ["", "1"]) {
      const request = {
        ...questionRequest,
        options: [questionRequest.options[0]!, { ...questionRequest.options[1]!, optionId }],
      };
      expect(extractAntigravityUserInputQuestion(request)).toBeUndefined();
      expect(
        makeAntigravityUserInputResponse(request, { interaction_9960062f: "1" }),
      ).toBeUndefined();
    }
  });

  it("bounds question text without changing choice IDs", () => {
    const title = "Q".repeat(7_994) + "🧪";
    const label = "O".repeat(506) + "🧪";
    const request = {
      ...questionRequest,
      toolCall: { ...questionRequest.toolCall, title: title + "🚀 continued" },
      options: [
        { optionId: "stable-choice", name: label + "🚀 continued", kind: "allow_once" as const },
      ],
    };
    const question = extractAntigravityUserInputQuestion(request);
    expect(question?.question).toBe(title + "...");
    expect(question?.options).toEqual([
      { value: "stable-choice", label: label + "...", description: label + "..." },
    ]);
    expect(
      makeAntigravityUserInputResponse(request, { interaction_9960062f: label + "..." }),
    ).toEqual({ outcome: { outcome: "selected", optionId: "stable-choice" } });
  });

  // The ask_question form agy sends: `qN` choices, each with a `qN_other` "Other" field.
  const singleChoiceField = {
    type: "string",
    title: "Which deploy target should we use?",
    oneOf: [
      { const: "1", title: "staging" },
      { const: "2", title: "production" },
    ],
  };
  const multiChoiceField = {
    type: "array",
    title: "Which verification stages should run automatically?",
    items: {
      anyOf: [
        { const: "1", title: "Type checking" },
        { const: "2", title: "Unit tests" },
        { const: "3", title: "Fuzzing" },
      ],
    },
  };
  const otherField = { type: "string", title: "Other", description: "Optional free-form answer" };
  const askQuestion = (properties: Record<string, unknown>) =>
    extractAntigravityElicitationForm({
      sessionId: "session-1",
      mode: "form",
      message: "The agent has 3 questions.",
      requestedSchema: { type: "object", properties },
    } as EffectAcpSchema.CreateElicitationRequest);

  it("asks each ask_question question once, in numeric order, with typed text to qN_other", () => {
    const form = askQuestion({
      q1: singleChoiceField,
      q1_other: otherField,
      q10: { type: "string", title: "Ship it?", oneOf: [{ const: "1", title: "Yes" }] },
      q10_other: otherField,
      q2: multiChoiceField,
      q2_other: otherField,
    });

    expect(
      form?.questions.map(({ id, header, question, allowCustomAnswer }) => ({
        id,
        header,
        question,
        allowCustomAnswer,
      })),
    ).toEqual([
      { id: "q1", header: "Question 1", question: singleChoiceField.title },
      {
        id: "q2",
        header: "Question 2",
        question: multiChoiceField.title,
        allowCustomAnswer: true,
      },
      { id: "q10", header: "Question 3", question: "Ship it?" },
    ]);
    const choice = (id: string, index: number) =>
      form?.questions.find((question) => question.id === id)?.options[index]?.value ?? "";
    expect(
      form?.respond({
        q1: choice("q1", 1),
        q2: [choice("q2", 0), choice("q2", 2)],
        q10: choice("q10", 0),
      }),
    ).toEqual({
      action: "accept",
      content: { q1: "2", q2: ["1", "3"], q10: "1" },
    });
    // q10 is optional in agy's schema, so skipping it still sends the other answers.
    expect(form?.respond({ q1: "Use canary", q2: "Only integration checks" })).toEqual({
      action: "accept",
      content: { q1_other: "Use canary", q2_other: "Only integration checks" },
    });
    const fileRef = 'Attached file "spec.txt": "/tmp/spec.txt"';
    expect(form?.respond({ q2: [choice("q2", 0), choice("q2", 2), fileRef] })).toEqual({
      action: "accept",
      content: { q2: ["1", "3"], q2_other: fileRef },
    });
  });

  it.each([
    { typed: "2", names: "an unchecked option" },
    { typed: "1", names: "the checked option" },
  ])("keeps typed text that is the agy id of $names as the Other answer", ({ typed }) => {
    const form = askQuestion({ q2: multiChoiceField, q2_other: otherField });
    const checked = form?.questions[0]?.options[0]?.value ?? "";
    // Clients list typed text after the checked values, without repeating an entry.
    expect(form?.respond({ q2: [...new Set([checked, typed])] })).toEqual({
      action: "accept",
      content: { q2: ["1"], q2_other: typed },
    });
  });

  it("keeps a single choice's typed agy id as the Other answer", () => {
    const form = askQuestion({ q1: singleChoiceField, q1_other: otherField });

    expect(form?.respond({ q1: "2" })).toEqual({ action: "accept", content: { q1_other: "2" } });
  });

  it("keeps text pasted from the answer history, mark included, as typed text when the client says so", () => {
    const form = askQuestion({
      q1: singleChoiceField,
      q1_other: otherField,
      q2: multiChoiceField,
      q2_other: otherField,
    });
    const marked = (id: string, index: number) =>
      form?.questions.find((question) => question.id === id)?.options[index]?.value ?? "";
    const pasted = marked("q1", 1);
    const typedWithMark = `note \u2063 kept`;

    expect(
      form?.respond(
        { q1: pasted, q2: [marked("q2", 0), typedWithMark] },
        { q1: [pasted], q2: [typedWithMark] },
      ),
    ).toEqual({
      action: "accept",
      content: { q2: ["1"], q1_other: pasted, q2_other: typedWithMark },
    });
    // An older client sends no field, so the mark still names the choice.
    expect(form?.respond({ q1: pasted })).toEqual({ action: "accept", content: { q1: "2" } });
  });
});

describe("Antigravity tool results", () => {
  it("normalizes the captured command and completed output for the existing clients", () => {
    const initial = parseToolUpdate(commandStarted).toolCall;
    const completed = parseToolUpdate(commandCompleted).toolCall;
    const toolCall = normalizeAntigravityToolCall(mergeToolCallState(initial, completed));

    expect(toolCall).toMatchObject({
      kind: "execute",
      status: "completed",
      command: "cat probe.txt",
      detail: "cat probe.txt",
      data: {
        command: "cat probe.txt",
        cwd: "/workspace",
        item: {
          command: "cat probe.txt",
          cwd: "/workspace",
          aggregatedOutput: "after\n",
          exitCode: 0,
        },
      },
    });
    expect(toolCall.data.rawOutput).not.toHaveProperty("formatted_output");
    expect(commandCompleted.update.rawOutput.formatted_output).toBe("after\n");
  });

  it("keeps the captured edit location through approval and completion", () => {
    const path = "/workspace/app.ts";
    const replace = {
      TargetContent: "const target = 10;",
      ReplacementContent: "const target = 100;",
      TargetFile: path,
    };
    const frame = (rawInput: Record<string, unknown>, line?: number) =>
      ({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "edit-1",
          title: "Run edit_file?",
          kind: "edit",
          status: "pending",
          content: [
            {
              type: "diff",
              path,
              oldText: replace.TargetContent,
              newText: replace.ReplacementContent,
            },
          ],
          locations: [line === undefined ? { path } : { path, line }],
          rawInput,
        },
      }) satisfies EffectAcpSchema.SessionNotification;
    const running = parseToolUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "edit-1",
        kind: "edit",
        status: "in_progress",
        title: "Running edit_file",
        locations: [{ path }],
        rawInput: { file_path: path },
      },
    }).toolCall;
    const completed = parseToolUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "edit-1",
        status: "completed",
        rawOutput: "Tool execution",
      },
    }).toolCall;
    const preEdit = Array.from({ length: 12 }, (_, i) =>
      i === 9 ? replace.TargetContent : `line ${i + 1}`,
    ).join("\n");
    const postEdit = preEdit.replace(replace.TargetContent, replace.ReplacementContent);
    for (const [pending, readFile] of [
      [frame({ ...replace, StartLine: 5, EndLine: 12 }, 5), () => preEdit],
      [frame(replace), () => preEdit],
    ] as const) {
      let toolCall = normalizeAntigravityToolCall(parseToolUpdate(pending).toolCall, readFile);
      for (const next of [running, completed]) {
        toolCall = normalizeAntigravityToolCall(mergeToolCallState(toolCall, next), () => postEdit);
      }
      expect(toolCall.status).toBe("completed");
      expect(acpToolCallDiffPatch(toolCall.data.content)).toBe(
        `--- ${path}\n+++ ${path}\n@@ -10,1 +10,1 @@\n-const target = 10;\n+const target = 100;\n`,
      );
    }
    // Full-access edits arrive path-only; no hunk is offered instead of the tool's status text.
    let pathOnly = normalizeAntigravityToolCall(
      parseToolUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "edit-2",
          kind: "edit",
          status: "in_progress",
          title: "Running edit_file",
          locations: [{ path }],
          rawInput: { file_path: path },
        },
      }).toolCall,
    );
    pathOnly = normalizeAntigravityToolCall(mergeToolCallState(pathOnly, completed));
    expect(pathOnly.data.content).toEqual([{ type: "diff", patch: { format: "omitted" } }]);
    expect(acpToolCallDiffPatch(pathOnly.data.content)).toBeUndefined();
    // A captured patch that a later update's shared text budget cut or dropped is omitted.
    for (const patch of [{ text: "[Earlier output truncated]\n\n@@ -80,1 +80,1 @@" }, {}]) {
      const kept = normalizeAntigravityToolCall({
        toolCallId: "edit-cut",
        kind: "edit",
        status: "completed",
        data: { content: [{ type: "diff", path, patch }] },
      });
      expect(kept.data.content).toEqual([{ type: "diff", path, patch: { format: "omitted" } }]);
    }
    // A whole-file write whose old text was cut to its tail must not show the cut as deletions.
    const overwrite = normalizeAntigravityToolCall({
      toolCallId: "edit-overwrite",
      kind: "edit",
      status: "completed",
      data: {
        rawInput: { TargetFile: path, CodeContent: "one line\n" },
        content: [
          {
            type: "diff",
            path,
            oldText: "[Earlier output truncated]\n\nrow 999\n",
            newText: "one line\n",
          },
        ],
      },
    });
    expect(acpToolCallDiffPatch(overwrite.data.content)).toBeUndefined();
    // A patch too long to keep, or input cut to its tail, must not fall back to line-1 snippets.
    for (const width of [60, 120]) {
      const block = (value: string) =>
        Array.from({ length: 120 }, (_, i) => `${value} ${i} `.padEnd(width, "x")).join("\n");
      const long = {
        TargetContent: block("old"),
        ReplacementContent: block("new"),
        TargetFile: path,
      };
      const toolCall = normalizeAntigravityToolCall(
        parseToolUpdate(frame({ ...long, StartLine: 80, EndLine: 199 }, 80)).toolCall,
      );
      expect(toolCall.data.content).toMatchObject([{ patch: { format: "omitted" } }]);
      expect(acpToolCallDiffPatch(toolCall.data.content)).toBeUndefined();
    }
  });

  it.each([
    { CommandLine: "pwd", Cwd: "/one" },
    { CommandLine: "pwd", WorkingDirectory: "/one" },
    { command_line: "pwd", working_dir: "/one" },
    { commandLine: "pwd", workingDir: "/one" },
    { command: "pwd", cwd: "/one" },
  ])("handles native command input aliases: %j", (rawInput) => {
    const event = parseToolUpdate({
      ...commandStarted,
      update: { ...commandStarted.update, rawInput },
    });
    expect(normalizeAntigravityToolCall(event.toolCall)).toMatchObject({
      command: "pwd",
      detail: "pwd",
      data: { item: { command: "pwd", cwd: "/one" } },
    });
  });

  it.each([
    { field: "exit_code", code: 1 },
    { field: "exitCode", code: 2 },
  ])(
    "recovers command fields from history and marks nonzero $field as failed",
    ({ field, code }) => {
      const event = parseToolUpdate({
        ...commandCompleted,
        update: {
          ...commandCompleted.update,
          rawOutput: {
            command_line: "test -f missing.txt",
            working_dir: "/workspace",
            combined_output: "",
            [field]: code,
          },
        },
      });
      const failed = normalizeAntigravityToolCall(event.toolCall);
      expect(failed).toMatchObject({
        kind: "execute",
        status: "failed",
        command: "test -f missing.txt",
        data: { item: { cwd: "/workspace", aggregatedOutput: "", exitCode: code } },
      });
      const followUp = parseToolUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: commandCompleted.update.toolCallId,
        },
      });
      expect(
        normalizeAntigravityToolCall(mergeToolCallState(failed, followUp.toolCall)),
      ).toMatchObject({ status: "failed", data: { item: { exitCode: code } } });
    },
  );

  it("keeps zero, missing, in-progress, and non-execute exit codes from failing", () => {
    const noExitCode = parseToolUpdate({
      ...commandCompleted,
      update: {
        ...commandCompleted.update,
        rawOutput: { combined_output: "done" },
      },
    });
    expect(normalizeAntigravityToolCall(noExitCode.toolCall).status).toBe("completed");

    const inProgressNonZero = parseToolUpdate({
      ...commandStarted,
      update: {
        ...commandStarted.update,
        rawOutput: { exit_code: 1 },
      },
    });
    expect(normalizeAntigravityToolCall(inProgressNonZero.toolCall).status).toBe("inProgress");

    const nonExecuteNonZero = parseToolUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-other-1",
        kind: "other",
        status: "completed",
        rawOutput: { exit_code: 1 },
      },
    });
    expect(normalizeAntigravityToolCall(nonExecuteNonZero.toolCall).status).toBe("completed");
  });

  it.each([
    { name: "ASCII", boundary: "x", kept: "x", field: "combinedOutput" },
    { name: "split emoji", boundary: "🚀", kept: "", field: "combinedOutput" },
    { name: "split emoji (snake case)", boundary: "🚀", kept: "", field: "combined_output" },
  ])("bounds both canonical and retained raw output at $name", ({ boundary, kept, field }) => {
    const tail = `${"x".repeat(7_989)}last line\n`;
    const output = `${"output line\n".repeat(20_000)}${boundary}${tail}`;
    const expected = `[Earlier output truncated]\n\n${kept}${tail}`;
    const { combinedOutput: _combinedOutput, ...rawOutput } = commandCompleted.update.rawOutput;
    const event = parseToolUpdate({
      ...commandCompleted,
      update: {
        ...commandCompleted.update,
        rawOutput: {
          ...rawOutput,
          [field]: output,
          formatted_output: output,
        },
      },
    });
    const toolCall = normalizeAntigravityToolCall(event.toolCall);
    expect(toolCall.data).toMatchObject({
      item: { aggregatedOutput: expected },
      rawOutput: { [field]: expected },
    });
    expect(event.toolCall.data.rawOutput).toMatchObject({ [field]: expected });
    expect(JSON.stringify(toolCall).length).toBeLessThan(20_000);
    expect(JSON.stringify(event.rawPayload).length).toBeLessThan(10_000);
    expect(JSON.stringify(event.rawPayload)).not.toContain("formatted_output");
  });

  it.each([
    { name: "a command", update: commandStarted.update, outlives: true },
    {
      name: "a daemon",
      update: { ...commandStarted.update, rawInput: { CommandLine: "serve", IsDaemon: true } },
      outlives: false,
    },
    // agy 1.5.13 keeps this call in progress until the wake fires.
    {
      name: "a scheduled wake",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_4902666363527503248",
        status: "in_progress",
        kind: "other",
        title: "Run schedule",
        rawInput: { DurationSeconds: 30, Prompt: "Reply only with the word DONE." },
      },
      outlives: true,
    },
    {
      name: "another native tool",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_other",
        status: "in_progress",
        kind: "other",
        title: "Run list_dir",
        rawInput: { DirectoryPath: "/workspace" },
      },
      outlives: false,
    },
  ] satisfies ReadonlyArray<{
    name: string;
    update: EffectAcpSchema.SessionNotification["update"];
    outlives: boolean;
  }>)("knows whether $name outlives the prompt", ({ update, outlives }) => {
    const event = parseToolUpdate({ sessionId: "session-1", update });
    expect(antigravityToolOutlivesPrompt(normalizeAntigravityToolCall(event.toolCall))).toBe(
      outlives,
    );
  });

  it("keeps the start of a long command line, where the program and target are", () => {
    const head = "cat > notes.md <<'EOF'";
    const commandLine = `${head}\n${"note line\n".repeat(1_000)}EOF`;
    const toolCall = normalizeAntigravityToolCall(
      parseToolUpdate({
        ...commandStarted,
        update: { ...commandStarted.update, rawInput: { CommandLine: commandLine } },
      }).toolCall,
    );
    expect(toolCall.command?.startsWith(head)).toBe(true);
    expect(toolCall.command).not.toContain("[Earlier output truncated]");
    expect((toolCall.data.rawInput as { CommandLine: string }).CommandLine.startsWith(head)).toBe(
      true,
    );
  });

  it("keeps 1.5 command input and output valid Unicode when cut", () => {
    const tail = `${"x".repeat(7_982)}build completed\r\n`;
    const output = `Command output:\nprefix\r\n🚀${tail}`;
    const expected = `[Earlier output truncated]\n\n${tail}`;
    const head = "x".repeat(7_999);
    const expectedCommand = `${head}\n\n[Command truncated]`;
    const toolCall = normalizeAntigravityToolCall(
      parseToolUpdate({
        ...commandCompleted,
        update: {
          ...commandCompleted.update,
          rawInput: { CommandLine: `${head}🚀 --flag` },
          rawOutput: { output, exit_code: 0 },
          content: [{ type: "content", content: { type: "text", text: output } }],
        },
      }).toolCall,
    );
    expect(toolCall.command).toBe(expectedCommand);
    expect(toolCall.data).toMatchObject({
      rawInput: { CommandLine: expectedCommand },
      rawOutput: { output: expected },
      content: [{ content: { text: expected.trimEnd() } }],
    });
  });

  it("removes inline images while preserving valid tool content and the local image path", () => {
    const inlineImage = "inline-image-bytes".repeat(50_000);
    const notification = {
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "image-1",
        status: "completed",
        rawOutput: { imageName: "result", imagePath: "file:///workspace/brain/result%20image.png" },
        content: [
          { type: "content", content: { type: "image", mimeType: "image/png", data: inlineImage } },
          { type: "content", content: { type: "text", text: "Saved the image." } },
          { type: "diff", path: "/workspace/note.txt", oldText: "old", newText: "new" },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification;
    const normalized = normalizeAntigravitySessionUpdate(notification);
    expect(isSessionNotification(normalized)).toBe(true);
    expect(JSON.stringify(normalized)).not.toContain("inline-image-bytes");
    expect(normalized.update).toMatchObject({
      content: [
        { type: "content", content: { type: "text", text: "Saved the image." } },
        { type: "diff", path: "/workspace/note.txt", oldText: "old", newText: "new" },
      ],
    });
    expect(normalizeAntigravityToolCall(parseToolUpdate(normalized).toolCall).data.imagePath).toBe(
      "/workspace/brain/result image.png",
    );
  });

  it("keeps bounded screenshot bytes from T3 MCP tool results", () => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
    const tooLarge = "A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 4);
    const notification = {
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "shot-1",
        status: "completed",
        rawOutput: {
          content: [
            { type: "image", mimeType: "image/png", data: png },
            { type: "image", mimeType: "image/png", data: tooLarge },
            { type: "text", text: JSON.stringify({ url: "https://example.test/" }) },
          ],
        },
        content: [
          { type: "content", content: { type: "image", mimeType: "image/png", data: png } },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification;
    const normalized = normalizeAntigravitySessionUpdate(notification);
    expect(isSessionNotification(normalized)).toBe(true);
    const update = parseToolUpdate(normalized).toolCall.data;
    expect(toolOutputImages(update.rawOutput)).toEqual([
      { mimeType: "image/png", data: png },
      { mimeType: "image/png" },
    ]);
    expect(normalized.update).toMatchObject({
      content: [{ type: "content", content: { type: "image", mimeType: "image/png", data: png } }],
    });
  });

  const changesBeyondSizeLimits: ReadonlyArray<{
    readonly part: string;
    readonly update: Pick<EffectAcpSchema.ToolCallUpdate, "content" | "rawInput">;
  }> = [
    {
      part: "a diff after others whose text uses up the size limit",
      update: {
        content: [
          ...Array.from({ length: 5 }, (_, index) => ({
            type: "diff" as const,
            path: `/workspace/a${index}.ts`,
            newText: "a".repeat(9_000),
          })),
          { type: "diff", path: "/elsewhere/b.ts", newText: "b" },
        ],
      },
    },
    {
      part: "a diff whose path is longer than the size limit",
      update: {
        content: [{ type: "diff", path: `/elsewhere/${"d".repeat(9_000)}/b.ts`, newText: "b" }],
      },
    },
    {
      part: "a raw input path after text that uses up the size limit",
      update: {
        rawInput: {
          first: "a".repeat(8_000),
          parts: Array.from({ length: 8 }, () => "a".repeat(8_000)),
          file_path: "/elsewhere/b.ts",
        },
      },
    },
    {
      part: "a raw input path longer than the size limit",
      update: { rawInput: { path: `/elsewhere/${"d".repeat(9_000)}/b.ts` } },
    },
  ];
  it.each(changesBeyondSizeLimits)(
    "keeps every path a file change names, or none: $part",
    ({ update }) => {
      const notification: EffectAcpSchema.SessionNotification = {
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "edit-1",
          title: "Edit files",
          kind: "edit",
          status: "pending",
          ...update,
        },
      };
      const sent = acpChangedPathsOfToolCall(update);
      const normalized = normalizeAntigravitySessionUpdate(notification).update;
      if (normalized.sessionUpdate !== "tool_call_update") {
        return expect.unreachable("a tool call update stays one");
      }
      const kept = acpChangedPathsOfToolCall(normalized);
      expect(sent).not.toBe("unknown");
      if (kept !== "unknown") expect(kept).toEqual(sent);
    },
  );

  it.each([
    ["/workspace/result.png", "/workspace/result.png"],
    ["C:\\work\\result.png", "C:\\work\\result.png"],
    ["file:///C:/work/result.png", "C:/work/result.png"],
    ["https://example.com/result.png", undefined],
    ["file://another-host/result.png", undefined],
    ["data:image/png;base64,AAAA", undefined],
  ])("only promotes local image references: %s", (imagePath, expected) => {
    const toolCall = normalizeAntigravityToolCall({
      toolCallId: "image-1",
      data: { rawOutput: { imagePath } },
    });
    expect(toolCall.data.imagePath).toBe(expected);
  });

  it("bounds nested tool data and drops image blobs and data URLs", () => {
    const payload = sanitizeAntigravityToolPayload({
      rawOutput: {
        text: "a".repeat(100_000),
        result: { mimeType: "image/png", blob: "image-blob".repeat(100_000) },
        image: { type: "image", data: "inline-image".repeat(100_000) },
        uri: "data:image/png;base64,inline-data-url",
      },
    });
    const serialized = JSON.stringify(payload);
    expect(serialized.length).toBeLessThan(9_000);
    expect(serialized).not.toContain("image-blob");
    expect(serialized).not.toContain("inline-image");
    expect(serialized).not.toContain("inline-data-url");

    // Leave three UTF-16 units for the retained output.
    const padding = Object.fromEntries(
      Array.from({ length: 7 }, (_, index) => [index, "x".repeat(8_000)]),
    );
    expect(
      sanitizeAntigravityToolPayload({
        rawOutput: { ...padding, tail: "x".repeat(7_997) },
        item: { aggregatedOutput: "🚀ok" },
      }),
    ).toMatchObject({ item: { aggregatedOutput: "[Earlier output truncated]\n\nok" } });
  });
});

describe("Antigravity served reads", () => {
  const flush = (reads: ReturnType<typeof makeAntigravityReadRepair>, toolCallId: string) =>
    reads.repair({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "failed",
        rawOutput: "Tool execution failed",
      },
    }).update;

  it("credits a read T3 served before the agent announced it", () => {
    const reads = makeAntigravityReadRepair();
    reads.attempted("/repo/a.ts", true);
    const announced = reads.repair({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_late",
        title: "Running client_view_file",
        kind: "read",
        status: "in_progress",
        locations: [{ path: "/repo/a.ts" }],
      },
    });
    expect(announced.update).toMatchObject({ status: "completed" });
    expect(flush(reads, "call_late")).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_late",
      status: "completed",
    });
  });

  it("forgets an earlier turn's unannounced served read", () => {
    const reads = makeAntigravityReadRepair();
    reads.attempted("/repo/a.ts", true);
    reads.reset();
    reads.repair({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_refused",
        title: "Running client_view_file",
        kind: "read",
        status: "in_progress",
        locations: [{ path: "/repo/a.ts" }],
      },
    });
    reads.attempted("/repo/a.ts", false);
    expect(flush(reads, "call_refused")).toMatchObject({ status: "failed" });
  });

  it("drops an earlier turn's unanswered read so a new turn's served read gets the credit", () => {
    const reads = makeAntigravityReadRepair();
    const announce = (toolCallId: string) =>
      reads.repair({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId,
          title: "Running client_view_file",
          kind: "read",
          status: "in_progress",
          locations: [{ path: "/repo/a.ts" }],
        },
      });
    announce("call_abandoned");
    reads.reset();
    announce("call_current");
    reads.attempted("/repo/a.ts", true);
    expect(flush(reads, "call_current")).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_current",
      status: "completed",
    });
  });

  it("drops agy's toolSummary from T3 MCP call arguments only", () => {
    const t3Call = normalizeAntigravityToolCall(
      parseToolUpdate(
        normalizeAntigravitySessionUpdate({
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_t3_send",
            title: "Run mcp_t3-code_send_to_user",
            kind: "other",
            status: "in_progress",
            rawInput: { message: "Hello", toolSummary: "Send greeting" },
          },
        }),
      ).toolCall,
    );
    expect(t3Call.data.rawInput).toEqual({ message: "Hello" });

    const proxiedT3Call = normalizeAntigravityToolCall(
      parseToolUpdate(
        normalizeAntigravitySessionUpdate({
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_t3_proxy_send",
            title: "Run mcp_t3-code_tool_call",
            kind: "other",
            status: "in_progress",
            rawInput: {
              name: "send_to_user",
              arguments: { message: "Hello", toolSummary: "Nested summary" },
              toolSummary: "Outer summary",
            },
          },
        }),
      ).toolCall,
    );
    expect(proxiedT3Call.data.rawInput).toEqual({
      name: "send_to_user",
      arguments: { message: "Hello" },
    });

    const callMcpProxiedT3Call = normalizeAntigravityToolCall(
      parseToolUpdate(
        normalizeAntigravitySessionUpdate({
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_t3_call_mcp_proxy_send",
            title: "MCP Tool tool_call",
            kind: "execute",
            status: "in_progress",
            rawInput: {
              ServerName: "t3-code",
              ToolName: "tool_call",
              Arguments: {
                name: "send_to_user",
                arguments: { message: "Hello", toolSummary: "Nested summary" },
                toolSummary: "Outer summary",
              },
            },
          },
        }),
      ).toolCall,
    );
    expect(callMcpProxiedT3Call.data.rawInput).toEqual({
      ServerName: "t3-code",
      ToolName: "tool_call",
      Arguments: {
        name: "send_to_user",
        arguments: { message: "Hello" },
      },
    });

    const foreignCall = normalizeAntigravityToolCall(
      parseToolUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call_other",
          title: "Run mcp_other_send_to_user",
          kind: "other",
          status: "in_progress",
          rawInput: { message: "Hello", toolSummary: "Send greeting" },
        },
      }).toolCall,
    );
    expect(foreignCall.data.rawInput).toEqual({ message: "Hello", toolSummary: "Send greeting" });
  });
});

describe("Antigravity forwarded child tool updates", () => {
  it("classifies forwarded child tool updates and ignores them in plans and steer boundaries", () => {
    const root = "11111111-2222-4333-8444-555555555555";
    const child = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const nested = "ffffffff-0000-4111-8222-333333333333";

    expect(
      isAntigravityForwardedChildToolUpdate({
        sessionId: root,
        update: { sessionUpdate: "tool_call", toolCallId: `${child}:call_1`, title: "Read" },
      }),
    ).toBe(true);
    expect(
      isAntigravityForwardedChildToolUpdate({
        sessionId: root,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: `${child}:${nested}:call_2`,
          status: "completed",
        },
      }),
    ).toBe(true);
    expect(
      isAntigravityForwardedChildToolUpdate({
        sessionId: root,
        update: {
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: `${child}:call_1`,
          content: { type: "content", content: { type: "text", text: "chunk" } },
        },
      }),
    ).toBe(true);

    for (const toolCallId of [
      `${root}:call_1`,
      `${root.toUpperCase()}:call_1`,
      "call_1",
      "trajectory:4",
      `${child}:`,
      `${child}:   `,
    ]) {
      expect(
        isAntigravityForwardedChildToolUpdate({
          sessionId: root,
          update: { sessionUpdate: "tool_call", toolCallId, title: "Run" },
        }),
      ).toBe(false);
    }
    expect(
      isAntigravityForwardedChildToolUpdate({
        sessionId: root,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "hello" },
        },
      }),
    ).toBe(false);

    const plans = makeAntigravityUpdateStepsPlans();
    const childSteps: EffectAcpSchema.SessionNotification = {
      sessionId: root,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: `${child}:steps_1`,
        title: "Run update_steps",
        kind: "other",
        rawInput: { steps: [{ title: "Child step", status: "in_progress" }] },
      },
    };
    expect(plans(childSteps)).toEqual(childSteps);

    const boundary = createAntigravityPromptSteerBoundary();
    expect(
      boundary.onPermissionRequest?.({
        request: {
          sessionId: root,
          toolCall: { toolCallId: `${child}:perm_1`, title: "Run cmd", kind: "execute" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
        hasPendingSteers: true,
        hasCompletedPreSteerReply: true,
        isKnownToolCall: false,
      }),
    ).toBe("none");
    expect(
      boundary.onSteerQueued({
        previousPromptSettled: true,
        hasPendingSteers: false,
        hasAssistantReply: true,
      }),
    ).toBe("finalize_prior_reply");
  });
});
