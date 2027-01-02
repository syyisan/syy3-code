import { assert, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
  type ModelSelection,
  type OrchestrationV2ProviderThread,
  type ProviderReplayEntry,
} from "@t3tools/contracts";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { OPENCODE_2_STILL_STOPPING, OPENCODE_PROVIDER } from "@t3tools/provider-opencode/testing";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { makeProviderReplayGate } from "@t3tools/provider-testing/replayGate";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import { openCode2ReplayAdapter } from "./OpenCode2AdapterV2.testkit.ts";

const SESSION = "ses_f148ca2deffeJcwCnRQtb0YFNX";
const CHILD = "ses_f1485c529ffea4URrYruwEg0Ja";
const OTHER_CHILD = "ses_f1485c529ffea4URrYruwEg0Jb";
const WORK = "/work/opencode2";
const TITLE = "Prime check";
const PROMPT_ID = "msg_0eb735d41001NJee1EvVePJAK5";
const ASSISTANT = "msg_0eb735d5b001oAFVeY5jz3WD4Z";
const instanceId = ProviderInstanceId.make("opencode");
const threadId = ThreadId.make("thread:opencode2-adapter");
const providerSessionId = ProviderSessionId.make("provider-session:opencode2-adapter");
const STEER_MSG_ID = MessageId.make(`message:${threadId}:steer:1`);
const STEER_ID = `msg_t3_steer_${SESSION}:${STEER_MSG_ID}`;
const turnNativeId = (n: number, sentAt: DateTime.Utc) =>
  `msg_t3_turn_${SESSION}:attempt:${threadId}:${n}:${DateTime.toEpochMillis(sentAt)}`;
const bigPickle: ModelSelection = { instanceId, model: "opencode/big-pickle" };
const defaultModel = { id: "big-pickle", providerID: "opencode", variant: "default" };
const policy = (runtimeMode: "full-access" | "approval-required" = "full-access", cwd = WORK) => ({
  runtimeMode,
  interactionMode: "default" as const,
  cwd,
});
const rule = (action: string, resource: string, effect: "allow" | "ask" | "deny") => ({
  action,
  resource,
  effect,
});
const out = (type: string, input?: unknown): ProviderReplayEntry => ({
  type: "expect_outbound",
  frame: input === undefined ? { type } : { type, input },
});
const reply = (operation: string, data: unknown): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: { type: "sdk.response", operation, data },
});
const req = (op: string, input?: unknown, res: unknown = null) => [out(op, input), reply(op, res)];
const reqData = (op: string, input: unknown, data: unknown) => req(op, input, { data });
const ev = (
  type: string,
  data: Record<string, unknown>,
  label?: string,
  version = 1,
): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: {
    type: "sdk.event",
    event: {
      id: `evt_${type.replaceAll(".", "")}0000`,
      created: 1,
      type,
      ...(type.startsWith("rpc.") ? { location: { directory: WORK } } : {}),
      data,
      durable: { aggregateID: SESSION, seq: 1, version },
    },
  },
  ...(label === undefined ? {} : { label }),
});

const externalMcpRules = [
  rule("t3-code-*", "*", "deny"),
  rule("t3-code-c26f2f1fb6fbbcc2_*", "*", "allow"),
];
const automationRules = [
  rule("automation_create", "*", "deny"),
  rule("automation_update", "*", "deny"),
  rule("automation_pause", "*", "deny"),
  rule("automation_resume", "*", "deny"),
  rule("automation_delete", "*", "deny"),
];
// Only a server T3 started lacks the desktop window OpenCode's browser tools need.
const browserRule = rule("browser", "*", "deny");
const mcpRules = [...externalMcpRules, browserRule, ...automationRules];
const externalT3Rules = [rule("*", "*", "allow"), ...externalMcpRules];
const t3Rules = [rule("*", "*", "allow"), ...mcpRules];
const buildPaths = [
  rule("external_directory", "/home/.local/share/opencode/tool-output/*", "allow"),
];
const supervisedRules = [
  rule("shell", "*", "ask"),
  rule("edit", "*", "ask"),
  rule("external_directory", "*", "ask"),
  ...buildPaths,
  ...mcpRules,
];
const sessionInfo = (ov: Record<string, unknown> = {}) => ({
  id: SESSION,
  title: TITLE,
  permissions: t3Rules,
  projectID: "global",
  model: defaultModel,
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1790656601394, updated: 1790656601394 },
  location: { directory: WORK },
  ...ov,
});
const bigPickleEntry = {
  id: "big-pickle",
  modelID: "big-pickle",
  providerID: "opencode",
  family: "big-pickle",
  name: "Big Pickle",
  compatibility: { reasoningField: "reasoning_content" },
  package: "@opencode/ai/providers/openai-compatible",
  settings: { apiKey: "public", baseURL: "https://opencode.ai/zen/v1", provider: "opencode" },
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  variants: [],
  time: { released: 1760659200000 },
  cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
  status: "active",
  enabled: true,
  limit: { context: 200000, input: 160000, output: 32000 },
};
const modelCatalog = {
  location: { directory: WORK },
  data: [
    bigPickleEntry,
    {
      ...bigPickleEntry,
      id: "deepseek/deepseek-v4-flash",
      providerID: "openrouter",
      variants: [{ id: "high" }],
    },
  ],
};
const agentList = {
  location: { directory: WORK },
  data: [
    {
      id: "build",
      name: "Build",
      request: { settings: {}, headers: {}, body: {} },
      description: "Default.",
      mode: "primary",
      hidden: false,
      permissions: [rule("*", "*", "allow"), ...buildPaths],
    },
  ],
};
const userMsg = (id: string, text: string, created = 1) => ({
  id,
  time: { created },
  text,
  type: "user",
});
const idleMsg = (id: string, outcome: string, created = 2) => ({
  id,
  time: { created },
  type: "idle",
  outcome,
});
const msgList = (data: ReadonlyArray<unknown>, q: Record<string, unknown> = {}) =>
  req(
    "message.list",
    { sessionID: SESSION, order: "desc", limit: "1", ...q },
    { data, cursor: {} },
  );
const promptSeq = (text = "<any>", id?: string, sid = SESSION) =>
  reqData(
    "session.prompt",
    { sessionID: sid, ...(id ? { id } : {}), text },
    {
      id: id && id !== "<any>" ? id : PROMPT_ID,
      sessionID: sid,
      time: { created: 1790656601410 },
      type: "user",
      payload: { text: "hi" },
      delivery: "steer",
    },
  );
const steerSeq = (id: string, text: string, input: Record<string, unknown> | string = "<any>") =>
  reqData("session.prompt", input, {
    id,
    sessionID: SESSION,
    time: { created: 1790656601500 },
    type: "user",
    payload: { text },
    delivery: "steer",
  });
const execStart = (sid = SESSION) => ev("session.execution.started", { sessionID: sid });
const execOk = (sid = SESSION) => ev("session.execution.succeeded", { sessionID: sid });
const execInt = (sid = SESSION, extra: Record<string, unknown> = {}) =>
  ev("session.execution.interrupted", { sessionID: sid, ...extra });
const textEnded = (msg: string, text: string, sid = SESSION) =>
  ev("session.text.ended", { sessionID: sid, assistantMessageID: msg, ordinal: 0, text });
const delivered = (inboxID: string) =>
  ev("session.inbox.delivered", { sessionID: SESSION, inboxID });
const modelSel = (sid: string, id: string, variant?: string, label?: string) =>
  ev(
    "session.model.selected",
    { sessionID: sid, model: { providerID: "opencode", id, ...(variant ? { variant } : {}) } },
    label,
  );
const interruptSeq = (sid = SESSION, interrupted = true) =>
  req("session.interrupt", { sessionID: sid }, { interrupted });
const activeSeq = (data: Record<string, unknown> = {}) =>
  reqData("session.active", undefined, data);
const openRequests = (
  perms: ReadonlyArray<unknown> = [],
  forms: ReadonlyArray<unknown> = [],
  sid = SESSION,
) => [
  ...reqData("permission.list", { sessionID: sid }, perms),
  ...reqData("session.form.list", { sessionID: sid }, forms),
];
const dirResp = (data: unknown) => ({ location: { directory: WORK }, data });
const emptyShells = req("shell.list", "<any>", dirResp([]));
const shellOut = (output: string, cursor: number, size = cursor, q: unknown = "<any>") =>
  req("shell.output", q, dirResp({ output, cursor, size, truncated: false }));
const shellInfo = (id: string, ov: Record<string, unknown> = {}) => ({
  id,
  command: "sleep 600",
  status: "running",
  cwd: WORK,
  shell: "/bin/sh",
  file: "/remote/output",
  metadata: { sessionID: SESSION },
  time: { started: 1 },
  ...ov,
});
const opening = [out("event.subscribe"), ...req("model.list", "<any>", modelCatalog)];
const instructionsPut = (sessionID: string, value = "<any>") =>
  req("session.instructions.entry.put", { sessionID, key: "t3-code", value });
const withInstructions = (
  entries: ReadonlyArray<ProviderReplayEntry>,
): ReadonlyArray<ProviderReplayEntry> => {
  const first = entries.findIndex(
    (e) =>
      e.type === "expect_outbound" &&
      typeof e.frame === "object" &&
      e.frame !== null &&
      "type" in e.frame &&
      [
        "session.prompt",
        "session.command",
        "session.compact",
        "command.list",
        "skill.list",
        "rpc.call",
      ].includes(String(e.frame.type)),
  );
  const after = entries.findLastIndex(
    (e, i) =>
      i < first &&
      e.type === "emit_inbound" &&
      typeof e.frame === "object" &&
      e.frame !== null &&
      "operation" in e.frame &&
      String(e.frame.operation).startsWith("mcp."),
  );
  const at = after < 0 ? first : after + 1;
  return first < 0
    ? entries
    : [...entries.slice(0, at), ...instructionsPut(SESSION), ...entries.slice(at)];
};

const baseProviderThread = (
  now: DateTime.Utc,
  ov: Partial<OrchestrationV2ProviderThread> = {},
): OrchestrationV2ProviderThread => ({
  id: ProviderThreadId.make("provider-thread:opencode2-adapter"),
  driver: OPENCODE_PROVIDER,
  providerInstanceId: instanceId,
  providerSessionId,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: { driver: OPENCODE_PROVIDER, nativeId: SESSION, strength: "strong" },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  ...ov,
});
type ReplayOpts = Parameters<typeof openCode2ReplayAdapter>[1];
type ResumedOpts = ReplayOpts & {
  readonly version?: "2.2.1" | "2.2.5" | "2.2.6";
  readonly shellRecovery?: ReadonlyArray<ProviderReplayEntry>;
  readonly lastRunOrdinal?: number;
  readonly pendingBackgroundTasks?: OrchestrationV2ProviderThread["pendingBackgroundTasks"];
  readonly goal?: OrchestrationV2ProviderThread["goal"];
  readonly supervised?: boolean;
  readonly appThreadId?: ThreadId;
};

const openHarness = Effect.fn("openHarness")(function* (
  entries: ReadonlyArray<ProviderReplayEntry>,
  opts?: ReplayOpts,
) {
  const adapter = yield* openCode2ReplayAdapter(entries, opts);
  return yield* AdapterHarness.open(adapter, {
    threadId,
    providerSessionId,
    modelSelection: bigPickle,
    runtimePolicy: policy(),
  });
});

const openResumed = Effect.fn("openResumed")(function* (
  entries: ReadonlyArray<ProviderReplayEntry>,
  opts?: ResumedOpts,
) {
  const harness = yield* openHarness(
    [
      ...opening,
      ...reqData(
        "session.get",
        { sessionID: SESSION },
        sessionInfo({ permissions: opts?.external ? externalT3Rules : t3Rules }),
      ),
      ...openRequests(),
      ...(opts?.external ? [] : activeSeq()),
      ...(opts?.version === "2.2.5" || opts?.version === "2.2.6"
        ? req("rpc.call", "<any>", { output: null })
        : []),
      ...(opts?.shellRecovery ??
        (opts?.version === undefined
          ? []
          : opts.version === "2.2.6"
            ? req("job.list", { kind: "shell" }, { data: [] })
            : emptyShells)),
      ...withInstructions([
        ...(opts?.supervised
          ? [
              ...req("agent.list", "<any>", agentList),
              // T3's MCP rule holds a hash of the thread id.
              ...req(
                "session.update",
                opts.appThreadId === undefined
                  ? { sessionID: SESSION, permissions: supervisedRules }
                  : "<any>",
              ),
            ]
          : []),
        ...entries,
      ]),
    ],
    opts,
  );
  const existingProviderThread = baseProviderThread(yield* DateTime.now, {
    ...(opts?.lastRunOrdinal === undefined ? {} : { lastRunOrdinal: opts.lastRunOrdinal }),
    ...(opts?.goal === undefined ? {} : { goal: opts.goal }),
    ...(opts?.appThreadId === undefined ? {} : { appThreadId: opts.appThreadId }),
    ...(opts?.pendingBackgroundTasks === undefined
      ? {}
      : { pendingBackgroundTasks: opts.pendingBackgroundTasks }),
  });
  const thread = yield* harness.ensureThread({
    threadId,
    title: TITLE,
    modelSelection: bigPickle,
    runtimePolicy: policy(opts?.supervised ? "approval-required" : "full-access"),
    existingProviderThread,
  });
  return { harness, thread, session: harness.session };
});

const childCreated = (child: string, ov: Record<string, unknown> = {}) => ({
  sessionID: child,
  slug: "proud-canyon",
  version: "2.0.18",
  projectID: "global",
  parentID: SESSION,
  location: { directory: WORK },
  subpath: "",
  title: "Sleep",
  agent: "general",
  model: defaultModel,
  ...ov,
});
const toolOf = (sid: string, id: string, msg = "msg_assistant") => ({
  sessionID: sid,
  assistantMessageID: msg,
  id,
});
const toolOk = (
  id: string,
  name: string,
  input: Record<string, unknown>,
  content: ReadonlyArray<Record<string, unknown>>,
  metadata: Record<string, unknown> = {},
  executed = false,
  sid = SESSION,
) => {
  const t = toolOf(sid, id);
  return [
    ev("session.tool.input.started", { ...t, name }),
    ev("session.tool.called", { ...t, name, input, executed }),
    ev("session.tool.success", { ...t, content, metadata, executed }, undefined, 2),
  ];
};
const subagentStart = (sid: string, id: string, child: string, description: string, bg = true) => {
  const t = toolOf(sid, id);
  return [
    ev("session.tool.input.started", { ...t, name: "subagent" }),
    ev("session.tool.called", {
      ...t,
      name: "subagent",
      input: { description, prompt: "work", ...(bg ? { background: true } : {}) },
      executed: false,
    }),
    ev("session.created", childCreated(child, { parentID: sid, title: description })),
    ev("session.tool.progress", { ...t, metadata: { sessionID: child, status: "running" } }),
  ];
};
const bgLaunch = (child = CHILD) => [
  ...promptSeq(),
  execStart(),
  ...subagentStart(SESSION, "call-background", child, "Sleep"),
];
const arrives = (inboxID: string, label?: string) =>
  ev(
    "session.inbox.enqueued",
    {
      inboxID,
      sessionID: SESSION,
      item: { type: "user", payload: { text: "aborted", files: [] }, delivery: "steer" },
    },
    label,
  );
const returnedRunning = (id = "call-background", child = CHILD, sid = SESSION) =>
  ev(
    "session.tool.success",
    {
      ...toolOf(sid, id),
      content: [{ type: "text", text: "Working." }],
      metadata: { sessionID: child, status: "running" },
      executed: true,
    },
    undefined,
    2,
  );
const subagentReport = (
  inboxID: string,
  text: string,
  o: { child?: string; sid?: string; desc?: string; state?: string } = {},
) => {
  const [child, desc, state] = [o.child ?? CHILD, o.desc ?? "Sleep", o.state ?? "completed"];
  return ev("session.inbox.enqueued", {
    inboxID,
    sessionID: o.sid ?? SESSION,
    item: {
      type: "synthetic",
      payload: {
        text: `<subagent sessionID="${child}" state="${state}" description="${desc}">\n${text}\n</subagent>`,
        description: desc,
        metadata: { source: "subagent", childID: child, agent: "General", state },
      },
      delivery: "steer",
    },
  });
};
const bgWake = (inboxID: string, text: string, child = CHILD) => [
  execOk(child),
  subagentReport(inboxID, text, { child }),
  execStart(),
  delivered(inboxID),
];
const stoppedReport = subagentReport("msg_report", "Subagent cancelled", { state: "cancelled" });
// The turn this report starts is stopped at once.
const stoppedWake = [stoppedReport, execStart(), ...interruptSeq(), execInt()];
const reconnected = (
  active: Record<string, unknown>,
  ended?: "succeeded" | "failed",
  asst: Record<string, unknown> = {},
  steers: ReadonlyArray<string> = [],
  inventory: ReadonlyArray<ProviderReplayEntry> = [],
): ReadonlyArray<ProviderReplayEntry> => [
  { type: "runtime_exit", status: "success" },
  out("event.subscribe"),
  ...inventory,
  ...activeSeq(active),
  ...msgList(
    [
      ...(ended ? [{ ...idleMsg("msg_idle_gap", ended, 3), error: asst.error }] : []),
      {
        id: "msg_assistant_gap",
        time: { created: 2 },
        type: "assistant",
        agent: "build",
        model: defaultModel,
        content: [
          { type: "text", text: "Sent while down." },
          {
            type: "tool",
            id: "call_gap",
            name: "shell",
            executed: true,
            state: {
              status: "completed",
              input: { command: "echo GAP" },
              content: [{ type: "text", text: "GAP" }],
              metadata: {},
            },
            time: { created: 2, ran: 2, completed: 2 },
          },
        ],
        finish: "stop",
        ...asst,
      },
      ...steers.toReversed().map((id) => userMsg(id, "steered", 2)),
      userMsg(PROMPT_ID, "hi"),
    ],
    { limit: "50" },
  ),
];
const asstTexts = (h: AdapterHarness.AdapterHarness, tid?: ProviderTurnId) =>
  h
    .turnItems()
    .flatMap((i) =>
      i.type === "assistant_message" && (!tid || i.providerTurnId === tid) ? [i.text] : [],
    );
const offerLayer =
  (onOffer: (r: ProviderContinuationRequests.ProviderContinuationRequest) => Effect.Effect<void>) =>
  <A, E, R>(eff: Effect.Effect<A, E, R>) =>
    Effect.provideService(eff, ProviderContinuationRequests.ProviderContinuationRequests, {
      offer: onOffer,
      take: Effect.never,
    });
it.layer(AdapterHarness.testLayer())(
  "OpenCode2 adapter: turns that hang, end early or lose messages",
  (it) => {
    it.effect("keeps waiting on a command that a steer moved to the background", () =>
      Effect.gen(function* () {
        const shell = toolOk(
          "call-shell",
          "shell",
          { command: "sleep 90" },
          [{ type: "text", text: "Moved to the background" }],
          { shellID: "sh_1", status: "running" },
        );
        const { thread } = yield* openResumed([
          ...promptSeq(),
          execStart(),
          ...steerSeq(STEER_ID, "follow up"),
          ...shell.slice(0, 2),
          ev("session.tool.progress", {
            ...toolOf(SESSION, "call-shell"),
            metadata: { shellID: "sh_1" },
          }),
          ...req("session.background", { sessionID: SESSION }),
          ...shell.slice(2),
          ...shellOut("", 0),
          delivered(STEER_ID),
          execOk(),
        ]);
        const turn = yield* thread.startTurn("hi");
        yield* turn.steer("follow up");
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        assert.deepEqual(thread.currentProviderThread().pendingBackgroundTasks, [
          { taskId: "sh_1", kind: "command", description: "sleep 90", awaited: true },
        ]);
      }),
    );

    it.effect("keeps waiting on a command that a steer moved while the connection was lost", () =>
      Effect.gen(function* () {
        const { thread } = yield* openResumed(
          [
            ...promptSeq("<any>", PROMPT_ID),
            execStart(),
            ...steerSeq(STEER_ID, "follow up"),
            ev("session.tool.input.started", { ...toolOf(SESSION, "call-shell"), name: "shell" }),
            ev("session.tool.called", {
              ...toolOf(SESSION, "call-shell"),
              name: "shell",
              input: { command: "sleep 600" },
              executed: false,
            }),
            ev("session.tool.progress", {
              ...toolOf(SESSION, "call-shell"),
              metadata: { shellID: "sh_1" },
            }),
            ...req("session.background", { sessionID: SESSION }),
            // The connection drops before session.tool.success arrives.
            ...reconnected(
              { [SESSION]: { type: "running" } },
              undefined,
              {
                id: "msg_assistant",
                finish: undefined,
                content: [
                  {
                    type: "tool",
                    id: "call-shell",
                    name: "shell",
                    executed: false,
                    state: {
                      status: "completed",
                      input: { command: "sleep 600" },
                      content: [{ type: "text", text: "Moved to the background" }],
                      metadata: { shellID: "sh_1", status: "running" },
                    },
                    time: { created: 2, ran: 2, completed: 2 },
                  },
                ],
              },
              [],
              [
                ...req("shell.list", "<any>", dirResp([shellInfo("sh_1")])),
                ...req("shell.get", { id: "sh_1" }, dirResp(shellInfo("sh_1"))),
                ...shellOut("", 0),
              ],
            ),
            ...openRequests(),
            delivered(STEER_ID),
            execOk(),
          ],
          { version: "2.2.1" },
        );
        const turn = yield* thread.startTurn("hi");
        yield* turn.steer("follow up");
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        assert.deepEqual(thread.currentProviderThread().pendingBackgroundTasks, [
          { taskId: "sh_1", kind: "command", description: "sleep 600", awaited: true },
        ]);
      }),
    );

    it.effect.each([
      { answer: "refused", status: 400, tag: "InvalidRequestError" },
      { answer: "lost", status: 502, tag: "UnknownError" },
    ])("ends a turn whose first steer was $answer and second was read unseen", ({ status, tag }) =>
      Effect.gen(function* () {
        const lostMessage = MessageId.make("message:opencode2-adapter:lost-steer");
        const { harness, thread } = yield* openResumed([
          ...promptSeq("<any>", PROMPT_ID),
          execStart(),
          ...req("session.prompt", "<any>", { status, body: { _tag: tag, message: "failed" } }),
          ...steerSeq(STEER_ID, "steered"),
          execOk(),
          ...reqData("session.inbox.list", { sessionID: SESSION }, []),
          ...msgList(
            [
              {
                id: "msg_sessionexecutionsucceeded0000",
                time: { created: 4 },
                type: "idle",
                outcome: "succeeded",
              },
              { id: STEER_ID, time: { created: 2 }, type: "user", text: "steered" },
            ],
            { limit: "50" },
          ),
        ]);
        const turn = yield* thread.startTurn("hi");
        const lost = yield* turn.steer("lost", { messageId: lostMessage }).pipe(Effect.result);
        assert.deepInclude(lost, { _tag: "Failure" });
        yield* turn.steer("steered");
        yield* harness
          .awaitEventOf(
            "steer.updated",
            (event) => event.messageId === STEER_MSG_ID && event.status === "completed",
          )
          .pipe(Effect.timeout("5 seconds"), TestClock.withLive);
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
      }),
    );

    // regression: `66825`
    it.effect.each([
      {
        work: "subagent",
        called: [],
        launch: [
          ...subagentStart(SESSION, "call-background", CHILD, "Sleep"),
          returnedRunning(),
          execStart(CHILD),
        ],
        stop: interruptSeq(CHILD),
        after: [execInt(CHILD), ...stoppedWake],
      },
      {
        work: "subagent, called before Stop,",
        called: subagentStart(SESSION, "call-background", CHILD, "Sleep").slice(0, 2),
        launch: [
          ...subagentStart(SESSION, "call-background", CHILD, "Sleep").slice(2),
          returnedRunning(),
          execStart(CHILD),
        ],
        stop: interruptSeq(CHILD),
        after: [execInt(CHILD), ...stoppedWake],
      },
      {
        work: "subagent that already reported",
        called: [],
        launch: [
          ...subagentStart(SESSION, "call-background", CHILD, "Sleep"),
          returnedRunning(),
          execStart(CHILD),
          execOk(CHILD),
          subagentReport("msg_report", "CHILD_OK"),
        ],
        stop: [],
        after: [execStart(), ...interruptSeq(), execInt()],
      },
      {
        work: "pair of shells",
        called: [],
        launch: ["sh_one", "sh_two"].flatMap((id) => [
          ...toolOk(
            `call-${id}`,
            "shell",
            { command: "sleep 600", background: true },
            [{ type: "text", text: "Launched" }],
            { shellID: id },
          ),
          ...shellOut("", 0),
        ]),
        // Both removals go out before either is answered.
        stop: [
          out("shell.output", "<any>"),
          out("shell.output", "<any>"),
          reply("shell.output", dirResp({ output: "", cursor: 0, size: 0, truncated: false })),
          reply("shell.output", dirResp({ output: "", cursor: 0, size: 0, truncated: false })),
          out("shell.remove", { id: "sh_one", "location[directory]": WORK }),
          out("shell.remove", { id: "sh_two", "location[directory]": WORK }),
          reply("shell.remove", null),
          reply("shell.remove", null),
        ],
        after: [],
      },
    ])(
      "stops a background $work launched while Stop is in flight",
      ({ called, launch, stop, after }) =>
        Effect.gen(function* () {
          const offered: Array<string | null> = [];
          const gate = makeProviderReplayGate(["settled"]);
          const { harness, thread, session } = yield* openResumed(
            [
              ...promptSeq(),
              execStart(),
              ...called,
              out("session.interrupt", { sessionID: SESSION }),
              ...launch,
              reply("session.interrupt", { interrupted: true }),
              execInt(),
              ...stop,
              ...after,
              ev("session.usage.updated", { sessionID: SESSION }, "settled"),
              ...promptSeq(),
              execStart(),
              execOk(),
            ],
            { replayGate: gate },
          ).pipe(offerLayer((request) => Effect.sync(() => void offered.push(request.detail))));
          const turn = yield* thread.startTurn("hi");
          yield* turn.awaitStarted();
          if (called.length > 0)
            yield* harness.awaitEventOf("subagent.updated", (e) => e.subagent.title === "Sleep");
          yield* turn.interrupt({ requestRuntimeRestart: true });
          const terminal = yield* turn.awaitTerminal();
          assert.equal(terminal.status, "interrupted");
          const events = harness.events();
          const recordedEnd = events.findIndex(
            (e) =>
              e.type === "provider_turn.updated" &&
              e.providerTurn.runAttemptId !== null &&
              e.providerTurn.status === "interrupted",
          );
          assert.isAtLeast(recordedEnd, 0);
          // Slow cleanup must not extend the recorded turn.
          assert.isFalse(
            events
              .slice(0, recordedEnd)
              .some(
                (e) =>
                  (e.type === "subagent.updated" && e.subagent.status === "interrupted") ||
                  (e.type === "turn_item.updated" &&
                    e.turnItem.type === "command_execution" &&
                    e.turnItem.status === "interrupted"),
              ),
          );
          assert.isTrue(yield* Effect.promise(() => gate.waitForReached("settled")));
          assert.isFalse(yield* session.hasPendingBackgroundWork!);
          gate.release("settled");
          assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
          assert.deepEqual(offered, []);
        }),
    );

    // regression: `69280`
    it.effect("ends a turn on Stop when Stop cut off the sending of its prompt", () =>
      Effect.gen(function* () {
        const sending = yield* Deferred.make<void>();
        const { harness, thread } = yield* openResumed(
          [...promptSeq(), ...interruptSeq(SESSION, false)],
          {
            beforeResponse: (path) =>
              path.endsWith("/prompt")
                ? Deferred.succeed(sending, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.void,
          },
        );
        const starting = yield* thread.startTurn("hi").pipe(Effect.forkScoped);
        yield* Deferred.await(sending);
        const { providerTurn } = yield* harness.awaitEventOf("provider_turn.updated");
        yield* Fiber.interrupt(starting);
        yield* harness.session.interruptTurn({
          providerThread: thread.currentProviderThread(),
          providerTurnId: providerTurn.id,
        });
        assert.equal((yield* harness.awaitEventOf("turn.terminal")).status, "interrupted");
      }),
    );

    it.effect.each([
      {
        text: "/compact",
        path: "/compact",
        sends: reqData(
          "session.compact",
          { sessionID: SESSION },
          {
            id: PROMPT_ID,
            sessionID: SESSION,
            time: { created: 1790656601410 },
            type: "compaction",
            payload: {},
            delivery: "steer",
          },
        ),
      },
      {
        text: "/goal pause",
        path: "/command",
        sends: [
          ...req("command.list", "<any>", dirResp([{ name: "goal" }])),
          ...msgList([]),
          ...req("session.command", { sessionID: SESSION, name: "goal", text: "pause" }, null),
        ],
      },
    ])("ends a turn on Stop when Stop cut off the sending of $text", ({ text, path, sends }) =>
      Effect.gen(function* () {
        const sending = yield* Deferred.make<void>();
        const { harness, thread } = yield* openResumed(
          [...sends, ...interruptSeq(SESSION, false)],
          {
            // Native goals, whose controls start no execution.
            version: "2.2.5",
            beforeResponse: (requested) =>
              requested.startsWith(`/api/session/${SESSION}`) && requested.endsWith(path)
                ? Deferred.succeed(sending, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.void,
          },
        );
        const starting = yield* thread.startTurn(text).pipe(Effect.forkScoped);
        yield* Deferred.await(sending);
        const { providerTurn } = yield* harness.awaitEventOf("provider_turn.updated");
        yield* Fiber.interrupt(starting);
        yield* harness.session.interruptTurn({
          providerThread: thread.currentProviderThread(),
          providerTurnId: providerTurn.id,
        });
        assert.equal((yield* harness.awaitEventOf("turn.terminal")).status, "interrupted");
      }),
    );

    it.effect(
      "stops the run of a prompt that reached OpenCode after Stop cut off its sending",
      () =>
        Effect.gen(function* () {
          const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
          const sending = yield* Deferred.make<void>();
          const gate = makeProviderReplayGate(["arrived"]);
          const { harness, thread } = yield* openResumed(
            [
              ...promptSeq(),
              ...interruptSeq(SESSION, false),
              ev(
                "session.inbox.enqueued",
                {
                  inboxID: turnNativeId(1, yield* DateTime.now),
                  sessionID: SESSION,
                  item: { type: "user", payload: { text: "hi", files: [] }, delivery: "steer" },
                },
                "arrived",
              ),
              execStart(),
              ...interruptSeq(),
              execInt(),
              modelSel(SESSION, "after"),
            ],
            {
              replayGate: gate,
              beforeResponse: (path) =>
                path.endsWith("/prompt")
                  ? Deferred.succeed(sending, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.void,
            },
          ).pipe(offerLayer((r) => Effect.sync(() => void offers.push(r))));
          const starting = yield* thread.startTurn("hi").pipe(Effect.forkScoped);
          yield* Deferred.await(sending);
          const { providerTurn } = yield* harness.awaitEventOf("provider_turn.updated");
          yield* Fiber.interrupt(starting);
          yield* harness.session.interruptTurn({
            providerThread: thread.currentProviderThread(),
            providerTurnId: providerTurn.id,
          });
          assert.equal((yield* harness.awaitEventOf("turn.terminal")).status, "interrupted");
          gate.release("arrived");
          yield* harness.awaitEventOf(
            "provider_thread.updated",
            (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/after",
          );
          assert.lengthOf(offers, 0);
        }),
    );

    it.effect(
      "keeps a turn open on Stop when OpenCode queued its prompt before the send was cut off",
      () =>
        Effect.gen(function* () {
          const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
          const sending = yield* Deferred.make<void>();
          const gate = makeProviderReplayGate(["queued"]);
          const { harness, thread } = yield* openResumed(
            [
              ...promptSeq(),
              ev(
                "session.inbox.enqueued",
                {
                  inboxID: turnNativeId(1, yield* DateTime.now),
                  sessionID: SESSION,
                  item: { type: "user", payload: { text: "hi", files: [] }, delivery: "steer" },
                },
                "queued",
              ),
              modelSel(SESSION, "queued"),
              ...interruptSeq(SESSION, false),
              execStart(),
              ...interruptSeq(),
              execInt(),
            ],
            {
              replayGate: gate,
              beforeResponse: (path) =>
                path.endsWith("/prompt")
                  ? Deferred.succeed(sending, undefined).pipe(Effect.andThen(Effect.never))
                  : Effect.void,
            },
          ).pipe(offerLayer((r) => Effect.sync(() => void offers.push(r))));
          const starting = yield* thread.startTurn("hi").pipe(Effect.forkScoped);
          yield* Deferred.await(sending);
          const { providerTurn } = yield* harness.awaitEventOf("provider_turn.updated");
          gate.release("queued");
          yield* harness.awaitEventOf(
            "provider_thread.updated",
            (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/queued",
          );
          yield* Fiber.interrupt(starting);
          const stop = harness.session.interruptTurn({
            providerThread: thread.currentProviderThread(),
            providerTurnId: providerTurn.id,
          });
          assert.isTrue(Exit.isFailure(yield* Effect.exit(stop)));
          yield* stop;
          assert.equal((yield* harness.awaitEventOf("turn.terminal")).status, "interrupted");
          assert.lengthOf(offers, 0);
        }),
    );

    it.effect("stops waiting for a background script the agent cancelled itself", () =>
      Effect.gen(function* () {
        const jobID = "cm_script";
        const { thread, session } = yield* openResumed([
          ...promptSeq(),
          execStart(),
          ...toolOk(
            "call-script",
            "execute",
            { code: "work()" },
            [{ type: "text", text: "Running" }],
            { jobID },
          ),
          ...toolOk("call-cancel", "cancel", { ids: [jobID] }, [
            { type: "text", text: `Cancelled ${jobID}.` },
          ]),
          execOk(),
        ]);
        yield* thread.turn("hi");
        assert.deepEqual(thread.currentProviderThread().pendingBackgroundTasks ?? [], []);
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
      }),
    );

    it.effect("settles a command that ends while a steer moves it to the background", () =>
      Effect.gen(function* () {
        const cases = [
          { label: "exit, report, launch", exitAt: "before-report", report: {} },
          { label: "report with its exit, launch", exitAt: "never", report: { exit: 7 } },
          { label: "report, exit, launch", exitAt: "after-report", report: {} },
          { label: "report, launch, exit in the turn", exitAt: "after-launch", report: {} },
          { label: "report, launch, exit after the turn", exitAt: "after-turn", report: {} },
        ];
        for (const { label, exitAt, report } of cases) {
          const gate = makeProviderReplayGate(["late-exit"]);
          const shell = toolOk(
            "call-shell",
            "shell",
            { command: "touch a" },
            [{ type: "text", text: "Moved to the background" }],
            { shellID: "sh_1", status: "running" },
          );
          const exited = (at: string) =>
            exitAt === at
              ? [
                  ev(
                    "shell.exited",
                    { id: "sh_1", exit: 7, status: "exited" },
                    at === "after-turn" ? "late-exit" : undefined,
                  ),
                ]
              : [];
          const { harness, thread } = yield* openResumed(
            [
              ...promptSeq(),
              execStart(),
              ...steerSeq(STEER_ID, "follow up"),
              ...shell.slice(0, 2),
              ev("shell.created", {
                info: {
                  id: "sh_1",
                  status: "running",
                  command: "touch a",
                  cwd: WORK,
                  shell: "/bin/zsh",
                  file: "/tmp/sh_1.out",
                  metadata: { sessionID: SESSION, callID: "call-shell" },
                  time: { started: 1 },
                },
              }),
              ev("session.tool.progress", {
                ...toolOf(SESSION, "call-shell"),
                metadata: { shellID: "sh_1" },
              }),
              ...req("session.background", { sessionID: SESSION }),
              ...exited("before-report"),
              ev("session.inbox.enqueued", {
                inboxID: "msg_shell_report",
                sessionID: SESSION,
                item: {
                  type: "synthetic",
                  payload: {
                    text: "Exit code: 7",
                    description: "touch a",
                    metadata: { source: "shell", shellID: "sh_1", state: "completed", ...report },
                  },
                  delivery: "steer",
                },
              }),
              ...exited("after-report"),
              ...shell.slice(2),
              ...shellOut("", 0),
              ...exited("after-launch"),
              delivered(STEER_ID),
              delivered("msg_shell_report"),
              execOk(),
              ...exited("after-turn"),
            ],
            { replayGate: gate },
          );
          const turn = yield* thread.startTurn("hi");
          yield* turn.steer("follow up");
          assert.equal((yield* turn.awaitTerminal()).status, "completed", label);
          assert.deepEqual(thread.currentProviderThread().pendingBackgroundTasks ?? [], [], label);
          gate.release("late-exit");
          const failed = yield* harness.awaitEventOf(
            "turn_item.updated",
            ({ turnItem }) => turnItem.type === "command_execution" && turnItem.status === "failed",
          );
          assert.equal(
            failed.turnItem.type === "command_execution" ? failed.turnItem.exitCode : undefined,
            7,
            label,
          );
          // Only a finished run stops listening; a live one must see the correction in order.
          assert.equal(failed.sessionScoped === true, exitAt === "after-turn", label);
        }
      }),
    );

    it.effect("completes a turn whose prompt is still being sent during a reconnect", () =>
      Effect.gen(function* () {
        const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
        const recovered = yield* Deferred.make<void>();
        const gate = makeProviderReplayGate(["after-reconnect"]);
        const [sent, accepted] = promptSeq("<any>", PROMPT_ID);
        const { harness, thread } = yield* openResumed(
          [
            sent!,
            { type: "runtime_exit", status: "success" },
            out("event.subscribe"),
            ...activeSeq(),
            ...msgList([], { limit: "50" }),
            modelSel(SESSION, "recovered"),
            accepted!,
            ev("session.execution.started", { sessionID: SESSION }, "after-reconnect"),
            textEnded(ASSISTANT, "Hello"),
            execOk(),
            modelSel(SESSION, "after"),
          ],
          {
            replayGate: gate,
            beforeResponse: (path) =>
              path.endsWith("/prompt") ? Deferred.await(recovered) : Effect.void,
          },
        ).pipe(offerLayer((r) => Effect.sync(() => void offers.push(r))));
        const modelIs = (model: string) =>
          harness.awaitEventOf(
            "provider_thread.updated",
            (e) => e.providerThread.nativeMetadata?.modelSelection?.model === model,
          );
        const starting = yield* thread.startTurn("hi").pipe(Effect.forkScoped);
        yield* modelIs("opencode/recovered");
        yield* Deferred.succeed(recovered, undefined);
        const turn = yield* Fiber.join(starting);
        gate.release("after-reconnect");
        yield* modelIs("opencode/after");
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        assert.deepEqual(asstTexts(harness), ["Hello"]);
        assert.lengthOf(offers, 0);
      }),
    );

    it.effect("ends the turn when borrowing the server to reconnect dies", () =>
      Effect.gen(function* () {
        const reborrowed = yield* Deferred.make<void>();
        let borrows = 0;
        const { thread } = yield* openResumed(
          [...promptSeq(), execStart(), { type: "runtime_exit", status: "success" }],
          {
            processExit: Effect.never,
            beforeLend: Effect.suspend(() =>
              ++borrows === 1
                ? Effect.void
                : Deferred.succeed(reborrowed, undefined).pipe(
                    Effect.andThen(Effect.die(new Error("borrow died"))),
                  ),
            ),
          },
        );
        const turn = yield* thread.startTurn("hi");
        const terminal = yield* turn
          .awaitTerminal()
          .pipe(Effect.timeoutOption("2 minutes"), Effect.forkScoped);
        yield* Deferred.await(reborrowed);
        yield* TestClock.adjust("2 minutes");
        assert.equal(Option.getOrUndefined(yield* Fiber.join(terminal))?.status, "failed");
      }),
    );

    it.effect("keeps polling command output after one poll dies", () =>
      Effect.gen(function* () {
        const requests = yield* Queue.unbounded<number>();
        let count = 0;
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            ...toolOk(
              "call-shell",
              "shell",
              { command: "sleep 600", background: true },
              [{ type: "text", text: "Launched" }],
              { shellID: "sh_polled" },
            ),
            ...shellOut("", 0),
            ...shellOut("lost\n", 5),
            ...shellOut("later\n", 6),
          ],
          {
            beforeResponse: (path) =>
              path.endsWith("/output")
                ? Queue.offer(requests, ++count).pipe(
                    Effect.andThen(count === 2 ? Effect.die(new Error("poll died")) : Effect.void),
                  )
                : Effect.void,
          },
        );
        yield* thread.startTurn("hi");
        assert.equal(yield* Queue.take(requests), 1);
        yield* TestClock.adjust("2 seconds");
        assert.equal(yield* Queue.take(requests), 2);
        yield* TestClock.adjust("2 seconds");
        // Real time, so a poll that never comes fails here instead of hanging the test.
        const next = yield* TestClock.withLive(
          Queue.take(requests).pipe(Effect.timeoutOption("5 seconds")),
        );
        assert.equal(Option.getOrUndefined(next), 3);
        yield* harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "command_execution" && e.turnItem.output === "later\n",
        );
      }),
    );

    it.effect("gives up moving a command when OpenCode never answers", () =>
      Effect.gen(function* () {
        const asked = yield* Deferred.make<void>();
        const gaveUp = yield* Deferred.make<void>();
        const shell = toolOk("call-shell", "shell", { command: "sleep 90" }, [
          { type: "text", text: "Done" },
        ]);
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            ...steerSeq(STEER_ID, "follow up"),
            ...shell.slice(0, 2),
            ev("session.tool.progress", {
              ...toolOf(SESSION, "call-shell"),
              metadata: { shellID: "sh_1" },
            }),
            ...req("session.background", { sessionID: SESSION }),
            ...shell.slice(2),
            delivered(STEER_ID),
            execOk(),
          ],
          {
            beforeResponse: (path) =>
              path.endsWith("/background")
                ? Deferred.succeed(asked, undefined).pipe(
                    Effect.andThen(Effect.never),
                    Effect.onInterrupt(() => Deferred.succeed(gaveUp, undefined)),
                  )
                : Effect.void,
          },
        );
        const turn = yield* thread.startTurn("hi");
        yield* turn.steer("follow up");
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        yield* Deferred.await(asked);
        yield* harness.session.unloadThread!({ providerThread: thread.currentProviderThread() });
        // The replayed event stream has no heartbeats, so it reconnects after 45 seconds.
        yield* TestClock.adjust("40 seconds");
        assert.isTrue(yield* Deferred.isDone(gaveUp), "session.background is still open");
      }),
    );

    /** Records when the adapter says it lost the event stream, just before it waits to reconnect. */
    const watchLosses = Effect.gen(function* () {
      const losses = yield* Queue.unbounded<number>();
      const logger = Logger.make(({ message, date }) => {
        if (String(message).startsWith("Lost the OpenCode event stream"))
          Queue.offerUnsafe(losses, date.getTime());
      });
      return { losses, layer: Logger.layer([logger]) };
    });

    it.effect("waits longer before each reconnect while new event streams end at once", () =>
      Effect.gen(function* () {
        const { losses, layer } = yield* watchLosses;
        yield* Effect.gen(function* () {
          const { thread } = yield* openResumed([
            ...promptSeq(),
            ...Array.from({ length: 4 }, () => [
              ...reconnected({ [SESSION]: { type: "running" } }),
              ...openRequests(),
            ]).flat(),
            execOk(),
          ]);
          const start = DateTime.toEpochMillis(yield* DateTime.now);
          const turn = yield* thread.startTurn("hi");
          const seen = [yield* Queue.take(losses)];
          for (const seconds of [2, 4, 8]) {
            seen.push(yield* Queue.take(losses));
            yield* TestClock.adjust(Duration.seconds(seconds));
          }
          assert.equal((yield* turn.awaitTerminal()).status, "completed");
          assert.deepEqual(
            seen.map((at) => at - start),
            [0, 0, 2000, 6000],
          );
        }).pipe(Effect.provide(layer));
      }),
    );

    it.effect("reconnects at once for a message sent while it waits to reconnect", () =>
      Effect.gen(function* () {
        const { losses, layer } = yield* watchLosses;
        const { thread } = yield* openResumed(
          [
            ...Array.from({ length: 2 }, () => [
              { type: "runtime_exit" as const, status: "success" as const },
              out("event.subscribe"),
            ]).flat(),
            ...reqData(
              "session.get",
              { sessionID: SESSION },
              sessionInfo({ permissions: externalT3Rules }),
            ),
            ...promptSeq(),
            execOk(),
          ],
          { external: true },
        ).pipe(Effect.provide(layer));
        yield* Queue.take(losses);
        yield* Queue.take(losses);
        // The test clock stands still, so only the message can end the wait.
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      }),
    );

    it.effect("sends a message when the reopened event stream ends during its setup", () =>
      Effect.gen(function* () {
        const directoryRead = reqData(
          "session.get",
          { sessionID: SESSION },
          sessionInfo({ permissions: externalT3Rules }),
        );
        const ended = [
          { type: "runtime_exit" as const, status: "success" as const },
          out("event.subscribe"),
        ];
        const reopenedAgain = yield* Deferred.make<void>();
        let subscribes = 0;
        const { thread } = yield* openResumed(
          [...ended, ...directoryRead, ...ended, ...directoryRead, ...promptSeq(), execOk()],
          {
            external: true,
            beforeResponse: (path) => {
              if (path === "/api/event" && ++subscribes === 3)
                return Deferred.succeed(reopenedAgain, undefined).pipe(Effect.asVoid);
              return path.endsWith(SESSION) && subscribes > 1
                ? Deferred.await(reopenedAgain)
                : Effect.void;
            },
          },
        );
        // The test clock stands still, so a pause before the second reconnect would never end.
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      }),
    );

    it.effect("sends a message whose skill lookup outlasts a background report's run", () =>
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        const prompts: Array<unknown> = [];
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            execOk(),
            ...req(
              "skill.list",
              "<any>",
              dirResp([{ id: "greet", name: "greet", path: "/greet/SKILL.md", content: "Hi." }]),
            ),
            ev("session.inbox.enqueued", {
              inboxID: "msg_report",
              sessionID: SESSION,
              item: {
                type: "synthetic",
                payload: {
                  text: '<shell id="sh_1" state="completed">\npassed\n</shell>',
                  metadata: { source: "shell", shellID: "sh_1", state: "completed" },
                },
                delivery: "steer",
              },
            }),
            execStart(),
            delivered("msg_report"),
            textEnded("msg_report_reply", "They passed."),
            execOk(),
            modelSel(SESSION, "after"),
            ...promptSeq(),
            execStart(),
            textEnded("msg_reply", "Hello"),
            execOk(),
          ],
          {
            onPrompt: (input) => prompts.push(input),
            beforeResponse: (path) =>
              path === "/api/skill" ? Deferred.await(release) : Effect.void,
          },
        );
        yield* thread.turn("hi");
        const next = yield* thread.turn("$greet next").pipe(Effect.forkChild);
        // Comes after the end of the report's run.
        yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/after",
        );
        yield* Deferred.succeed(release, undefined);
        assert.equal((yield* Fiber.join(next)).terminal.status, "completed");
        assert.lengthOf(prompts, 2);
        assert.include(asstTexts(harness), "Hello");
      }),
    );

    it.effect.each([
      { child: "also let go", listed: {} },
      { child: "still running", listed: { [CHILD]: { type: "running" } } },
    ])(
      "starts the next turn once OpenCode has let go of a stopped one without an event, its subagent $child",
      ({ listed }) =>
        Effect.gen(function* () {
          const { harness, thread, session } = yield* openResumed([
            ...promptSeq(),
            execStart(),
            ...subagentStart(SESSION, "call-child", CHILD, "Sleep", false),
            execStart(CHILD),
            modelSel(CHILD, "started"),
            ...interruptSeq(),
            ...activeSeq({ [SESSION]: { type: "running" } }),
            ...activeSeq(listed),
            ...activeSeq(listed),
            ...promptSeq(),
            // The missing end can still arrive, and belongs to the stopped turn.
            execInt(),
            execStart(),
            execOk(),
          ]);
          const turn = yield* thread.startTurn("hi");
          yield* harness.awaitEventOf(
            "provider_thread.updated",
            (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/started",
          );
          yield* turn.interrupt();
          assert.isTrue(Exit.isFailure(yield* thread.startTurn("hi").pipe(Effect.exit)));
          const next = yield* thread.turn("hi");
          assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
          assert.equal(next.terminal.status, "completed");
          assert.equal(
            yield* session.hasPendingBackgroundWorkForThread!(thread.currentProviderThread()),
            CHILD in listed,
          );
        }),
    );

    it.effect.each([
      {
        when: "the interrupt fails",
        stop: req(
          "session.interrupt",
          { sessionID: SESSION },
          { status: 502, body: { _tag: "UnknownError", message: "bad gateway" } },
        ),
      },
      {
        when: "the last check fails",
        stop: [
          ...interruptSeq(),
          ...req("session.active", undefined, {
            status: 502,
            body: { _tag: "UnknownError", message: "bad gateway" },
          }),
        ],
      },
      {
        when: "the last check stalls",
        stop: [...interruptSeq(), ...req("session.active", undefined, "<hang>")],
      },
      {
        when: "the run outlasts the wait",
        stop: [...interruptSeq(), ...activeSeq({ [SESSION]: { type: "running" } })],
      },
    ])("marks the prompt dropped when OpenCode is still stopping and $when", ({ stop }) =>
      Effect.gen(function* () {
        const { harness, thread } = yield* openResumed([
          ...req(
            "session.prompt",
            { sessionID: SESSION, text: "<any>" },
            { status: 502, body: { _tag: "UnknownError", message: "bad gateway" } },
          ),
          ...activeSeq({ [SESSION]: { type: "running" } }),
          ...stop,
        ]);
        yield* thread.startTurn("hi").pipe(Effect.ignore);
        yield* harness.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 1);
        const next = yield* thread.turn("hi").pipe(Effect.forkScoped);
        yield* TestClock.adjust("5 seconds");
        const { terminal } = yield* Fiber.join(next);
        assert.equal(terminal.failure?.message, OPENCODE_2_STILL_STOPPING);
        assert.isTrue(terminal.promptDropped);
      }),
    );

    it.effect("sends the next prompt once OpenCode has stopped the run it still had", () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["ended"]);
        const { harness, thread } = yield* openResumed(
          [
            ...req(
              "session.prompt",
              { sessionID: SESSION, text: "<any>" },
              { status: 502, body: { _tag: "UnknownError", message: "bad gateway" } },
            ),
            ...activeSeq({ [SESSION]: { type: "running" } }),
            ...interruptSeq(),
            ev("session.execution.interrupted", { sessionID: SESSION }, "ended"),
            modelSel(SESSION, "ended"),
            ...req("session.switchModel"),
            ...promptSeq(),
            execStart(),
            execOk(),
          ],
          { replayGate: gate },
        );
        yield* thread.startTurn("hi").pipe(Effect.ignore);
        const next = yield* thread.turn("hi").pipe(Effect.forkScoped);
        yield* TestClock.adjust("1 second");
        gate.release("ended");
        yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/ended",
        );
        yield* TestClock.adjust("50 millis");
        assert.equal((yield* Fiber.join(next)).terminal.status, "completed");
      }),
    );

    it.effect("keeps the answer when a background run ends before the prompt arrives", () =>
      Effect.gen(function* () {
        const offered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let prompts = 0;
        const { harness, thread } = yield* openResumed(
          [
            ...bgLaunch(CHILD),
            execOk(),
            ...bgWake("msg_report", "CHILD_OK"),
            ...promptSeq("next", PROMPT_ID),
            textEnded("msg_report_reply", "They passed."),
            execOk(),
            ev("session.inbox.enqueued", {
              inboxID: PROMPT_ID,
              sessionID: SESSION,
              item: { type: "user", payload: { text: "next", files: [] }, delivery: "steer" },
            }),
            execStart(),
            delivered(PROMPT_ID),
            textEnded("msg_reply", "Hello"),
            execOk(),
            modelSel(SESSION, "after"),
          ],
          {
            beforeResponse: (path) =>
              path.endsWith("/prompt") && ++prompts === 2 ? Deferred.await(release) : Effect.void,
          },
        ).pipe(offerLayer(() => Deferred.succeed(offered, undefined).pipe(Effect.asVoid)));
        yield* thread.turn("hi");
        yield* Deferred.await(offered);
        const next = yield* thread.turn("next").pipe(Effect.forkChild);
        // Both runs finish on the event stream before the second POST returns.
        yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/after",
        );
        yield* Deferred.succeed(release, undefined);
        const { terminal } = yield* Fiber.join(next);
        assert.equal(terminal.status, "completed");
        assert.deepEqual(asstTexts(harness, terminal.providerTurnId), ["They passed.", "Hello"]);
      }),
    );

    it.effect.each([
      { listed: "running", active: { [SESSION]: { type: "running" } }, requests: openRequests() },
      { listed: "idle", active: {}, requests: [] },
    ])(
      "asks for no run when a stopped prompt's start arrives after a reconnect that found it $listed",
      ({ active, requests }) =>
        Effect.gen(function* () {
          const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
          let subscriptions = 0;
          const [reading, resume] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
          const { harness, thread } = yield* openResumed(
            [
              ...promptSeq(),
              { type: "runtime_exit", status: "success" },
              out("event.subscribe"),
              ...activeSeq(active),
              ...interruptSeq(),
              ...requests,
              execStart(),
              execInt(),
              modelSel(SESSION, "after"),
            ],
            {
              beforeResponse: (path) => {
                if (path.endsWith("/event")) subscriptions += 1;
                return subscriptions === 2 && path.endsWith("/session/active")
                  ? Deferred.succeed(reading, undefined).pipe(
                      Effect.andThen(Deferred.await(resume)),
                    )
                  : Effect.void;
              },
            },
          ).pipe(offerLayer((r) => Effect.sync(() => void offers.push(r))));
          const turn = yield* thread.startTurn("hi");
          yield* Deferred.await(reading);
          yield* turn.interrupt();
          assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
          yield* Deferred.succeed(resume, undefined);
          yield* harness.awaitEventOf(
            "provider_thread.updated",
            (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/after",
          );
          assert.lengthOf(offers, 0);
        }),
    );

    it.effect(
      "offers a new run when the stopped prompt's events were lost before the reconnect",
      () =>
        Effect.gen(function* () {
          const offered = yield* Deferred.make<void>();
          let subscriptions = 0;
          const [opening, resume] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
          const { thread } = yield* openResumed(
            [
              ...promptSeq(),
              { type: "runtime_exit", status: "success" },
              out("event.subscribe"),
              ...interruptSeq(),
              ...activeSeq(),
              execStart(),
            ],
            {
              beforeResponse: (path) => {
                if (!path.endsWith("/event")) return Effect.void;
                subscriptions += 1;
                return subscriptions === 2
                  ? Deferred.succeed(opening, undefined).pipe(
                      Effect.andThen(Deferred.await(resume)),
                    )
                  : Effect.void;
              },
            },
          ).pipe(offerLayer(() => Deferred.succeed(offered, undefined).pipe(Effect.asVoid)));
          const turn = yield* thread.startTurn("hi");
          yield* Deferred.await(opening);
          yield* turn.interrupt();
          assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
          yield* Deferred.succeed(resume, undefined);
          yield* Deferred.await(offered);
        }),
    );

    // regression: `70865`
    it.effect.each(["an autonomous run", "the stopped run's late start"] as const)(
      "finishes a turn that meets %s while preparing after Stop",
      (met) =>
        Effect.gen(function* () {
          const reconciling = yield* Deferred.make<void>();
          const releaseReconcile = yield* Deferred.make<void>();
          const wakeOffered = yield* Deferred.make<void>();
          const late = met === "the stopped run's late start";
          let activeCalls = 0;
          const { harness, thread } = yield* openResumed(
            [
              ...promptSeq(),
              ...(late ? [] : [execStart()]),
              { type: "runtime_exit", status: "success" },
              out("event.subscribe"),
              ...activeSeq(),
              ...interruptSeq(),
              ...activeSeq(),
              ...(late
                ? []
                : [
                    execInt(),
                    ev("session.inbox.enqueued", {
                      inboxID: "msg_report",
                      sessionID: SESSION,
                      item: {
                        type: "synthetic",
                        payload: {
                          text: '<shell id="sh_1" state="completed">\npassed\n</shell>',
                          metadata: { source: "shell", shellID: "sh_1", state: "completed" },
                        },
                        delivery: "steer",
                      },
                    }),
                    execStart(),
                    delivered("msg_report"),
                  ]),
              ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
              ...(late ? [execStart()] : []),
              ...promptSeq(),
              ...(late ? [execInt(), execStart()] : []),
              textEnded("msg_reply", "To this one."),
              execOk(),
            ],
            {
              external: true,
              beforeResponse: (path) => {
                if (path === "/api/session/active") {
                  const call = ++activeCalls;
                  // Call 1 is reconnect's reconcile; call 2 is Turn 2's unsettled check.
                  if (call === 1) {
                    return Deferred.succeed(reconciling, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseReconcile)),
                    );
                  }
                  // The late start is read only after OpenCode has answered that it is idle.
                  if (call === 2 && !late) return Deferred.await(wakeOffered);
                }
                if (late && activeCalls === 2 && path.endsWith(SESSION))
                  return Deferred.await(wakeOffered);
                return Effect.void;
              },
            },
          ).pipe(offerLayer(() => Deferred.succeed(wakeOffered, undefined).pipe(Effect.asVoid)));
          const first = yield* thread.startTurn("hi");
          yield* Deferred.await(reconciling);
          yield* first.interrupt({ requestRuntimeRestart: true });
          assert.equal((yield* first.awaitTerminal()).status, "interrupted");
          yield* Deferred.succeed(releaseReconcile, undefined);
          const second = yield* thread.turn("next");
          assert.equal(second.terminal.status, "completed");
          assert.include(asstTexts(harness), "To this one.");
        }),
    );

    it.effect.each([
      {
        when: "the run it joined ends",
        end: [ev("session.execution.succeeded", { sessionID: SESSION }, "ending")],
      },
      {
        when: "a reconnect finds the session idle",
        end: [
          modelSel(SESSION, "before", undefined, "ending"),
          { type: "runtime_exit", status: "success" } as const,
          out("event.subscribe"),
          ...activeSeq(),
          ...msgList([], { limit: "50" }),
        ],
      },
    ])("ends a turn whose sending was cut off and whose Stop failed once $when", ({ end }) =>
      Effect.gen(function* () {
        const offered = yield* Deferred.make<void>();
        const sending = yield* Deferred.make<void>();
        const gate = makeProviderReplayGate(["ending"]);
        let prompts = 0;
        const { harness, thread } = yield* openResumed(
          [
            ...bgLaunch(CHILD),
            execOk(),
            ...bgWake("msg_report", "CHILD_OK"),
            ...promptSeq("next", "<any>"),
            ...req(
              "session.interrupt",
              { sessionID: SESSION },
              { status: 502, body: { _tag: "UnknownError", message: "bad gateway" } },
            ),
            ...end,
          ],
          {
            replayGate: gate,
            beforeResponse: (path) =>
              path.endsWith("/prompt") && ++prompts === 2
                ? Deferred.succeed(sending, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.void,
          },
        ).pipe(offerLayer(() => Deferred.succeed(offered, undefined).pipe(Effect.asVoid)));
        yield* thread.turn("hi");
        yield* Deferred.await(offered);
        const starting = yield* thread.startTurn("next").pipe(Effect.forkScoped);
        yield* Deferred.await(sending);
        const { providerTurn } = yield* harness.awaitEventOf(
          "provider_turn.updated",
          (e) => e.providerTurn.ordinal === 2 && e.providerTurn.completedAt === null,
        );
        yield* Fiber.interrupt(starting);
        const stop = yield* harness.session
          .interruptTurn({
            providerThread: thread.currentProviderThread(),
            providerTurnId: providerTurn.id,
          })
          .pipe(Effect.exit);
        assert.isTrue(Exit.isFailure(stop));
        gate.release("ending");
        const terminal = yield* harness.awaitEventOf(
          "turn.terminal",
          (e) => e.providerTurnId === providerTurn.id,
        );
        assert.equal(terminal.status, "interrupted");
        assert.isTrue(terminal.promptDropped);
      }),
    );

    it.effect("ends a turn on Stop when nothing runs and OpenCode cannot answer", () =>
      Effect.gen(function* () {
        const sending = yield* Deferred.make<void>();
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq(),
            ...req(
              "session.interrupt",
              { sessionID: SESSION },
              { status: 502, body: { _tag: "UnknownError", message: "bad gateway" } },
            ),
          ],
          {
            beforeResponse: (path) =>
              path.endsWith("/prompt")
                ? Deferred.succeed(sending, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.void,
          },
        );
        const starting = yield* thread.startTurn("hi").pipe(Effect.forkScoped);
        yield* Deferred.await(sending);
        const { providerTurn } = yield* harness.awaitEventOf("provider_turn.updated");
        yield* Fiber.interrupt(starting);
        yield* harness.session
          .interruptTurn({
            providerThread: thread.currentProviderThread(),
            providerTurnId: providerTurn.id,
          })
          .pipe(Effect.ignore);
        assert.equal((yield* harness.awaitEventOf("turn.terminal")).status, "interrupted");
      }),
    );

    it.effect.each([
      { lost: "admission", events: (id: string) => [delivered(id)], history: () => [] },
      {
        lost: "admission and delivery",
        events: () => [],
        history: (id: string) =>
          msgList([idleMsg("msg_idle", "succeeded", 3), userMsg(id, "next", 2)], { limit: "50" }),
      },
    ])("ends a turn whose prompt's $lost could not be read", ({ events, history }) =>
      Effect.gen(function* () {
        const offered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let prompts = 0;
        const promptId = turnNativeId(2, yield* DateTime.now);
        const { harness, thread } = yield* openResumed(
          [
            ...bgLaunch(CHILD),
            execOk(),
            ...bgWake("msg_report", "CHILD_OK"),
            ...promptSeq("next", "<any>"),
            textEnded("msg_report_reply", "They passed."),
            execOk(),
            execStart(),
            ...events(promptId),
            textEnded("msg_reply", "Hello"),
            execOk(),
            modelSel(SESSION, "after"),
            ...history(promptId),
          ],
          {
            beforeResponse: (path) =>
              path.endsWith("/prompt") && ++prompts === 2 ? Deferred.await(release) : Effect.void,
          },
        ).pipe(offerLayer(() => Deferred.succeed(offered, undefined).pipe(Effect.asVoid)));
        yield* thread.turn("hi");
        yield* Deferred.await(offered);
        const next = yield* thread.turn("next").pipe(Effect.forkChild);
        yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/after",
        );
        yield* Deferred.succeed(release, undefined);
        const { terminal } = yield* Fiber.join(next);
        assert.equal(terminal.status, "completed");
        assert.deepEqual(asstTexts(harness, terminal.providerTurnId), ["They passed.", "Hello"]);
      }),
    );

    it.effect.each([
      {
        arrives: "during a background report's run",
        events: (id: string) => [
          execOk(CHILD),
          subagentReport("msg_report", "CHILD_OK"),
          execStart(),
          delivered("msg_report"),
          arrives(id, "joined"),
          ...req("session.inbox.cancel", { sessionID: SESSION, inboxID: id }),
          delivered(id),
          execOk(),
          execOk(OTHER_CHILD),
          subagentReport("msg_other_report", "OTHER_OK", { child: OTHER_CHILD, desc: "Other" }),
          execStart(),
        ],
        offered: ["CHILD_OK", "OTHER_OK"],
      },
      {
        arrives: "ahead of a background report",
        events: (id: string) => [
          arrives(id),
          execOk(CHILD),
          subagentReport("msg_report", "CHILD_OK"),
          execStart(),
          ...req("session.inbox.cancel", { sessionID: SESSION, inboxID: id }),
          ev("session.execution.succeeded", { sessionID: SESSION }, "joined"),
        ],
        offered: ["CHILD_OK"],
      },
    ])("keeps the reports when a prompt Stop cut off arrives $arrives", ({ events, offered }) =>
      Effect.gen(function* () {
        const offers =
          yield* Queue.unbounded<ProviderContinuationRequests.ProviderContinuationRequest>();
        const sending = yield* Deferred.make<void>();
        const gate = makeProviderReplayGate(["stopped", "joined"]);
        let prompts = 0;
        const { harness, thread } = yield* openResumed(
          [
            ...bgLaunch(CHILD),
            returnedRunning(),
            ...subagentStart(SESSION, "call-other", OTHER_CHILD, "Other"),
            returnedRunning("call-other", OTHER_CHILD),
            execOk(),
            // Each child still running takes the new turn's rules.
            ...req("session.update", "<any>"),
            ...req("session.update", "<any>"),
            ...promptSeq("aborted", "<any>"),
            ...interruptSeq(SESSION, false),
            modelSel(SESSION, "stopped", undefined, "stopped"),
            ...events(turnNativeId(2, yield* DateTime.now)),
          ],
          {
            replayGate: gate,
            beforeResponse: (path) =>
              path.endsWith("/prompt") && ++prompts === 2
                ? Deferred.succeed(sending, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.void,
          },
        ).pipe(offerLayer((r) => Queue.offer(offers, r).pipe(Effect.asVoid)));
        yield* thread.turn("hi");
        const starting = yield* thread.startTurn("aborted").pipe(Effect.forkScoped);
        yield* Deferred.await(sending);
        const { providerTurn } = yield* harness.awaitEventOf(
          "provider_turn.updated",
          (e) => e.providerTurn.ordinal === 2 && e.providerTurn.completedAt === null,
        );
        yield* Fiber.interrupt(starting);
        yield* harness.session.interruptTurn({
          providerThread: thread.currentProviderThread(),
          providerTurnId: providerTurn.id,
        });
        gate.release("stopped");
        const first = yield* Queue.take(offers);
        yield* harness.session.startTurn({
          threadId,
          runId: RunId.make("run:wake"),
          attemptId: RunAttemptId.make("attempt:wake"),
          runOrdinal: 3,
          providerTurnOrdinal: 3,
          rootNodeId: NodeId.make("node:wake"),
          appThread: thread.appThread,
          providerThread: thread.currentProviderThread(),
          modelSelection: bigPickle,
          runtimePolicy: policy(),
          inlineContextLength: 0,
          message: {
            messageId: first.messageId!,
            text: "",
            attachments: [],
            createdBy: "agent",
            creationSource: "provider",
          },
        });
        gate.release("joined");
        const ended = yield* harness.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 3);
        assert.equal(ended.status, "completed");
        const rest = yield* Effect.forEach(offered.slice(1), () => Queue.take(offers));
        for (const [index, text] of offered.entries()) {
          assert.include([first, ...rest][index]?.detail, text);
        }
      }),
    );

    it.effect.each(["answers", "loses its connection for good"] as const)(
      "reads other events while it stops late work, and ends the turn once OpenCode %s",
      (how) =>
        Effect.gen(function* () {
          const answers = how === "answers";
          const release = yield* Deferred.make<void>();
          let [reads, lends] = [0, 0];
          const { harness, thread } = yield* openResumed(
            [
              ...promptSeq(),
              execStart(),
              out("session.interrupt", { sessionID: SESSION }),
              ...toolOk(
                "call-late",
                "shell",
                { command: "sleep 600", background: true },
                [{ type: "text", text: "Launched" }],
                { shellID: "sh_late" },
              ),
              ...shellOut("", 0),
              reply("session.interrupt", { interrupted: true }),
              execInt(),
              ...shellOut("", 0),
              modelSel(SESSION, "during"),
              ...(answers
                ? req("shell.remove", { id: "sh_late", "location[directory]": WORK })
                : [{ type: "runtime_exit", status: "success" } as const]),
            ],
            {
              beforeResponse: (path) =>
                path.endsWith("/sh_late/output") && ++reads === 2
                  ? Deferred.await(release)
                  : Effect.void,
              beforeLend: Effect.suspend(() =>
                ++lends > 1 ? Effect.die(new Error("no server")) : Effect.void,
              ),
            },
          );
          const turn = yield* thread.startTurn("hi");
          yield* turn.awaitStarted();
          yield* turn.interrupt({ requestRuntimeRestart: true });
          yield* harness.awaitEventOf(
            "provider_thread.updated",
            (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/during",
          );
          if (answers) {
            assert.isFalse(harness.events().some((e) => e.type === "turn.terminal"));
            yield* Deferred.succeed(release, undefined);
          }
          const ending = yield* turn.awaitTerminal().pipe(Effect.forkScoped);
          if (!answers) yield* TestClock.adjust("2 minutes");
          assert.equal((yield* Fiber.join(ending)).status, "interrupted");
          assert.lengthOf(
            harness.events().filter((e) => e.type === "turn.terminal"),
            1,
          );
        }),
    );
  },
);
