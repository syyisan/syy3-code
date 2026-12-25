import {
  EnvironmentId,
  EventId,
  GuestShareId,
  OrchestrationV2DomainEvent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  ThreadId,
} from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { makeGuestProjection } from "./guestProjection.ts";

const SECRET = "elsewhere";
const own = ThreadId.make("thread:shared");
const now = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const guest = makeGuestProjection(GuestShareId.make("share:1"), own);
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
