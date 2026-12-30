import {
  EnvironmentId,
  EventId,
  OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  RENAMED_MCP_TOOLS,
  ThreadId,
} from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { callsT3FromShell, makeGuestProjection } from "./guestProjection.ts";

const SECRET = "elsewhere";
const own = ThreadId.make("thread:shared");
const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const guest = makeGuestProjection("key", own);
const other = {
  environmentId: EnvironmentId.make(SECRET),
  threadId: ThreadId.make(SECRET),
  title: SECRET,
};
const response = { senderThreadId: SECRET, linkedSender: { ...other, title: "Release lead" } };
const mention = {
  version: 1,
  kind: "thread",
  contextId: `context-${SECRET}`,
  label: SECRET,
  ...other,
};
const text = `See ${formatComposerContextReference(mention as never)} first`;

const base = {
  id: "item:1",
  threadId: own,
  runId: "run:own",
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "completed",
  title: null,
  startedAt: now,
  completedAt: now,
  updatedAt: now,
};
const item = (fields: object) => ({ ...base, ...fields }) as unknown as OrchestrationV2TurnItem;
const tool = (toolName: string, input: unknown, output: unknown) =>
  item({ type: "dynamic_tool", toolName: `mcp__t3-code__${toolName}`, input, output });

const isEvent = Schema.is(OrchestrationV2DomainEvent);
const sent = (payload: OrchestrationV2TurnItem) => {
  const event = guest.event({
    id: EventId.make("event:1"),
    type: "turn-item.updated",
    threadId: own,
    occurredAt: now,
    payload,
  } as OrchestrationV2DomainEvent);
  expect(isEvent(event)).toBe(true);
  return JSON.stringify(event);
};

describe("makeGuestProjection", () => {
  it.each([
    [
      "message",
      {
        type: "user_message",
        ...response,
        text,
        context: { version: 1, records: [mention] },
        messageId: "message:own",
        createdBy: "agent",
        creationSource: "mcp",
        inputIntent: "turn_start",
        attachments: [],
      },
    ],
    [
      "delegation notice",
      {
        type: "notification",
        source: { kind: "delegated_task", taskIds: [SECRET], childThreadId: SECRET },
        outcome: "completed",
        summary: "Done",
      },
    ],
    [
      "subagent notice",
      {
        type: "notification",
        source: { kind: "subagent", childThreadId: SECRET },
        outcome: "completed",
        summary: "Done",
        threads: [other],
      },
    ],
    [
      "launch notice",
      {
        type: "notification",
        source: { kind: "system", launchedThreadId: SECRET },
        outcome: "completed",
        summary: "Done",
      },
    ],
    [
      "fork",
      {
        type: "fork",
        providerThreadId: "provider:own",
        source: { type: "run", threadId: SECRET, runId: SECRET },
        targetThreadId: SECRET,
      },
    ],
    [
      "created thread",
      {
        type: "thread_created",
        title: SECRET,
        targetThreadId: SECRET,
        targetRunId: SECRET,
        targetProviderInstanceId: "codex",
        targetModel: "gpt-5",
      },
    ],
    [
      "subagent",
      {
        type: "subagent",
        subagentId: "node:own",
        origin: "app_owned",
        driver: "codex",
        providerInstanceId: "codex",
        childThreadId: SECRET,
        prompt: "Look",
        result: null,
      },
    ],
  ])("sends a %s item without the thread it names", (_kind, fields) => {
    expect(sent(item(fields))).not.toContain(SECRET);
  });

  it("keeps a linked sender's name and the words around a mention", () => {
    const shown = guest.turnItem(
      item({ type: "user_message", ...response, text, messageId: "message:own" }),
    );
    expect(shown).toMatchObject({ linkedSender: { title: "Release lead" } });
    expect(shown.type === "user_message" && shown.text).toMatch(/^See \[thread\]\(.+\) first$/);
  });

  it("parses a reply's links once it is complete, not for each chunk", () => {
    const reply = (streaming: boolean) =>
      sent(
        item({
          type: "assistant_message",
          messageId: "message:1",
          text: `[Release [draft]](https://app.t3.codes/threads/env/${SECRET})`,
          streaming,
        }),
      );
    expect(reply(true)).toContain('"text":"[Release [draft]](thread)"');
    expect(reply(false)).toContain('"text":"Release [draft]"');
  });

  it("shows that a tool acted elsewhere, but not on what", () => {
    const output = {
      content: [{ type: "text", text: JSON.stringify({ taskId: "node:own", ...other }) }],
    };
    const args = { action: "archive", ...other };
    expect(sent(tool("t3_thread_organize", args, output))).not.toContain(SECRET);
    expect(guest.turnItem(tool("t3_thread_organize", args, output))).toMatchObject({
      input: { action: "archive" },
    });
    expect(guest.turnItem(tool("delegate_task", args, output))).toMatchObject({
      output: { taskId: "node:own" },
    });
    const linked = tool("link_issue", { url: "https://t3.test/1", threadId: SECRET }, output);
    expect(guest.turnItem(linked)).toMatchObject({ input: { url: "https://t3.test/1" } });
    expect(sent(linked)).not.toContain(`"threadId":"${SECRET}"`);
  });

  it.each(["t3_thread_group", ...RENAMED_MCP_TOOLS.flat(), "added_later"])(
    "shows nothing of a call to %s, which acts beyond this thread",
    (name) => {
      const args = { action: "add", note: SECRET };
      for (const prefix of ["mcp__t3-code__", "t3-code_", "t3-code: "]) {
        const call = item({
          type: "dynamic_tool",
          toolName: `${prefix}${name}`,
          title: SECRET,
          input: args,
          output: JSON.stringify(args),
        });
        expect(sent(call)).not.toContain(SECRET);
        expect(guest.turnItem(call)).toMatchObject({ input: { action: "add" } });
      }
      const foreign = item({ type: "dynamic_tool", toolName: `mcp__github__${name}`, input: args });
      expect(guest.turnItem(foreign)).toMatchObject({ input: args });
    },
  );

  it.each(["execute", "codemode"])("shows what a script run by %s made for the reader", (name) => {
    const htmlRender = { attachmentId: "render:own", title: "Chart", height: 200 };
    const result = {
      threads: [{ title: SECRET }],
      threadId: SECRET,
      htmlRender,
      sentMessage: "Look at this",
    };
    const call = (output: unknown) =>
      item({
        type: "dynamic_tool",
        toolName: name,
        title: SECRET,
        input: { code: `tools.t3_thread_read("${SECRET}")` },
        output,
      });
    for (const output of [
      result,
      JSON.stringify(result),
      SECRET,
      { isError: true, content: SECRET },
    ])
      expect(sent(call(output))).not.toContain(SECRET);
    const shown = guest.turnItem(call(JSON.stringify(result)));
    expect(shown).toMatchObject({
      toolName: name,
      output: { htmlRender, sentMessage: "Look at this" },
    });
    expect(guest.turnItem(call({ isError: true }))).toMatchObject({ output: { isError: true } });
  });

  const shellCalls = [
    `"$T3_ACP_MCP_NODE" "$T3_ACP_MCP_ENTRYPOINT" acp-mcp-call t3_thread_read '{}'`,
    "acp-mcp-call syy3_usage_read '{}' | head -c 4000",
    "cd /work && acp-mcp-call t3_thread_read - < in.json > out; cat out",
    "'{}' | & $env:T3_ACP_MCP_CALL t3_thread_read -",
    "'{}' | & ${env:t3_acp_mcp_call} t3_thread_read -",
    "echo {} | %T3_ACP_MCP_CALL% t3_thread_read -",
    "& ([Environment]::GetEnvironmentVariable('T3_ACP_' + 'MCP_CALL')) t3_thread_read -",
    `& "C:\\state\\acp\\acp-mcp-call.cmd" t3_thread_read -`,
    `acp-"mcp"-ca\\ll t3_thread_read '{}'`,
    "acp-mcp-c^all t3_thread_read -",
    "set up\n\n[Command truncated]",
  ];

  it.each(shellCalls)("shows that a command calls a T3 tool, but not on what: %s", (input) => {
    const fields = { type: "command_execution", exitCode: 0 };
    const command = item({
      ...fields,
      input: `${input} # ${SECRET}`.replace(/( # \w+)$/, input.includes("truncated") ? "" : "$1"),
      title: `Run ${SECRET}`,
      description: SECRET,
      output: SECRET,
    });
    expect(callsT3FromShell(command as never)).toBe(true);
    expect(sent(command)).not.toContain(SECRET);
    expect(guest.turnItem(command)).toMatchObject({ ...fields, input: "acp-mcp-call" });
  });

  it("reads a T3 call from wherever an agent writes its command", () => {
    const [call] = shellCalls;
    const secret = `${call} ${SECRET}`;
    for (const fields of [
      { type: "command_execution", input: "node", title: secret, output: SECRET },
      { type: "dynamic_tool", toolName: secret, input: {}, output: SECRET },
      { type: "dynamic_tool", toolName: "shell", title: secret, input: {}, output: SECRET },
      { type: "dynamic_tool", toolName: "shell", input: { argv: ["-c", secret] }, output: SECRET },
      {
        type: "approval_request",
        requestId: "request:own",
        requestKind: "command",
        prompt: secret,
      },
      {
        type: "approval_request",
        requestId: "request:own",
        requestKind: "command",
        reason: secret,
      },
    ])
      expect(sent(item(fields))).not.toContain(SECRET);
  });

  it("keeps other commands, and a T3 tool's own words about the command", () => {
    for (const input of ["ls /work", "grep -r mcp-call src", "echo $T3CODE_THREAD_ID"]) {
      const command = item({ type: "command_execution", input, output: "a.ts" });
      expect(guest.turnItem(command)).toMatchObject({ input, output: "a.ts" });
    }
    const args = { body: "Explains acp-mcp-call" };
    expect(guest.turnItem(tool("pull_request_create", args, {}))).toMatchObject({ input: args });
  });

  it("names the T3 tool an approval is for, without its input", () => {
    const approval = (prompt: string) =>
      item({ type: "approval_request", requestId: "request:own", requestKind: "command", prompt });
    for (const name of ["mcp__t3-code__t3_thread_send", "@t3-code/added_later", "t3-code: added"]) {
      for (const rest of [`: {"message":"${SECRET}"}`, ` ${SECRET}`, `(${SECRET})`])
        expect(guest.turnItem(approval(`${name}${rest}`))).toMatchObject({ prompt: name });
    }
    for (const prompt of ["Bash: ls /work", 'mcp__github__get: {"id":1}', "t3 code: run"])
      expect(guest.turnItem(approval(prompt))).toMatchObject({ prompt });
  });

  it("names no other thread in what a request says", () => {
    const link = `[Plan](t3-thread://v2/${SECRET}/${SECRET})`;
    const event = guest.event({
      id: EventId.make("event:1"),
      type: "runtime-request.updated",
      threadId: own,
      occurredAt: now,
      payload: {
        id: "request:own",
        nodeId: "node:own",
        providerTurnId: null,
        nativeRequestRef: null,
        kind: "user_input",
        status: "resolved",
        responseCapability: { type: "not_resumable", reason: `See ${link}` },
        createdAt: now,
        resolvedAt: now,
        feedback: `As in ${link}`,
        answers: { plan: link },
      },
    } as never);
    expect(event).toMatchObject({
      payload: {
        responseCapability: { reason: "See Plan" },
        feedback: "As in Plan",
        answers: { plan: "Plan" },
      },
    });
  });

  it("keeps a pull request's review threads", () => {
    const feedback = { threads: [{ path: "a.ts", body: "Rename this" }], threadId: SECRET };
    const shown = guest.turnItem(tool("pull_request_read", { thread: 2 }, feedback));
    expect(shown).toMatchObject({
      input: { thread: 2 },
      output: { threads: [{ path: "a.ts", body: "Rename this" }] },
    });
    expect(JSON.stringify(shown)).not.toContain(SECRET);
  });

  it("says a notice's summary in place of what it tells the agent", () => {
    const message = (fields: object) =>
      guest.event({
        id: EventId.make("event:1"),
        type: "message.updated",
        threadId: own,
        occurredAt: now,
        payload: { id: "message:own", threadId: own, text: `in child thread ${SECRET}`, ...fields },
      } as never);
    const source = { kind: "delegated_task", taskIds: [], childThreadId: SECRET };
    expect(message({ notification: { source, summary: "Task done" } })).toMatchObject({
      payload: { text: "Task done" },
    });
    const older = message({ delegatedCompletion: { taskIds: [SECRET] } });
    expect(JSON.stringify(older)).not.toContain(SECRET);
  });

  it("replaces ids in a way a guest cannot repeat", () => {
    expect(makeGuestProjection("key", own).hide(SECRET)).toBe(guest.hide(SECRET));
    expect(makeGuestProjection("other key", own).hide(SECRET)).not.toBe(guest.hide(SECRET));
  });

  it("sends only listed fields of a message's context and a notice's source", () => {
    const record = { version: 1, contextId: "context-1", label: "Shown", addedLater: SECRET };
    const elementFields = {
      tagName: "div",
      source: { functionName: "App", addedLater: SECRET },
      addedLater: SECRET,
    };
    const records = [
      { ...record, kind: "file", name: "a.txt" },
      { ...record, kind: "image", source: { appName: "Editor", addedLater: SECRET } },
      { ...record, kind: "element", ...elementFields },
      {
        ...record,
        kind: "preview-annotation",
        elements: [elementFields],
        styleChangeDetails: [{ property: "color", addedLater: SECRET }],
      },
      { ...record, kind: "review-comment", pullRequest: { number: 1, addedLater: SECRET } },
      {
        ...record,
        kind: "response",
        itemId: SECRET,
        citation: { version: 1, ...other, messageId: SECRET, text: "Quoted", start: 0, end: 6 },
        subagents: [other],
      },
    ];
    const shown = guest.turnItem(
      item({ type: "user_message", text: "Hi", context: { version: 1, records } }),
    );
    const json = JSON.stringify(shown);
    expect(json).not.toContain(SECRET);
    for (const kept of ["a.txt", "Editor", "App", "color", '"number":1', "Quoted"]) {
      expect(json).toContain(kept);
    }
    for (const source of [
      { kind: "monitor", pullRequest: { repository: SECRET } },
      { kind: "command", commandCount: 2, addedLater: SECRET },
      { kind: "added-later", threadId: SECRET },
    ]) {
      const notice = item({ type: "notification", source, outcome: "completed", summary: "Done" });
      expect(sent(notice)).not.toContain(SECRET);
    }
  });

  it("keeps an unknown field, and every record of another thread, with the owner", () => {
    const thread = {
      id: own,
      projectId: SECRET,
      title: "Shared",
      branch: SECRET,
      worktreePath: SECRET,
      lineage: {
        parentThreadId: SECRET,
        relationshipToParent: "fork",
        rootThreadId: SECRET,
        sideChatContextThreadId: SECRET,
      },
      forkedFrom: { type: "run", threadId: SECRET, runId: SECRET },
      linkOrigin: { sessionId: SECRET, label: SECRET },
      addedLater: SECRET,
    };
    const providerThread = (appThreadId: string) => ({
      id: `provider:${appThreadId}`,
      appThreadId,
      providerSessionId: SECRET,
      ownerNodeId: SECRET,
      nativeThreadRef: { nativeId: SECRET },
      nativeConversationHeadRef: null,
      handoffIds: [SECRET],
      forkedFrom: { providerThreadId: SECRET },
      pendingBackgroundTasks: [{ kind: "subagent", taskId: SECRET, childThreadId: SECRET }],
    });
    const inherited = {
      ...item({ type: "assistant_message", text: "Hi", messageId: SECRET }),
      threadId: SECRET,
      runId: SECRET,
    };
    const shown = guest.projection({
      thread,
      runs: [{ id: "run:own", delegatedBy: SECRET }],
      attempts: [],
      nodes: [],
      providerSessions: [
        { id: SECRET, cwd: SECRET, startupPhase: "starting", startupPhaseThreadId: SECRET },
      ],
      providerThreads: [providerThread(own), providerThread(SECRET)],
      providerTurns: [],
      runtimeRequests: [],
      messages: [{ id: "message:own", threadId: own, text, ...response }],
      plans: [],
      turnItems: [],
      visibleTurnItems: [
        {
          position: 0,
          visibility: "inherited",
          sourceThreadId: SECRET,
          sourceItemId: "item:1",
          item: inherited,
        },
      ],
      subagents: [{ childThreadId: SECRET }],
      checkpointScopes: [{ cwd: SECRET }],
      checkpoints: [{ threadId: SECRET }],
      contextHandoffs: [{ threadId: SECRET }],
      contextTransfers: [{ sourceThreadId: SECRET }],
      updatedAt: now,
    } as unknown as OrchestrationV2ThreadProjection);
    expect(JSON.stringify(shown)).not.toContain(SECRET);
    expect(shown.providerThreads).toHaveLength(1);
    expect(shown.messages[0]).toMatchObject({ linkedSender: { title: "Release lead" } });
    // The page tells an inherited row from the thread's own by these.
    const [row] = shown.visibleTurnItems;
    expect(row?.sourceThreadId).toBe(row?.item.threadId);
    expect(row?.sourceThreadId).not.toBe(own);
  });

  it("sends no event about records the guest does not get", () => {
    const event = (type: string, payload: object) =>
      guest.event({ id: "event:1", type, threadId: own, occurredAt: now, payload } as never);
    expect(event("context-transfer.created", { sourceThreadId: SECRET })).toBeNull();
    expect(event("subagent.updated", { childThreadId: SECRET })).toBeNull();
    expect(event("provider-thread.updated", { appThreadId: SECRET })).toBeNull();
  });
});
