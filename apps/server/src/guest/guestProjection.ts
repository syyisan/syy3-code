// @effect-diagnostics nodeBuiltinImport:off - ids are replaced while a record is built, synchronously, and Mac is asynchronous.
import * as NodeCrypto from "node:crypto";

import {
  ComposerContextId,
  type ComposerContextRecord,
  EnvironmentId,
  type ElementContextDetails,
  MessageId,
  type OrchestrationMessageContext,
  type OrchestrationV2AppThread,
  type OrchestrationV2ConversationMessage,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2ExecutionNode,
  type OrchestrationV2LinkedSender,
  type OrchestrationV2NotificationSource,
  type OrchestrationV2PlanArtifact,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Run,
  type OrchestrationV2RunAttempt,
  type OrchestrationV2RuntimeRequest,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
  ProjectId,
  ProviderSessionId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import {
  formatComposerContextReference,
  replaceComposerContextReferences,
} from "@t3tools/shared/composerContextReferences";
import { isT3McpToolName, resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import {
  compactDynamicToolOutput,
  OPENCODE_CODE_MODE_TOOL_NAME,
  withoutToolValueKeys,
} from "@t3tools/shared/toolOutput";
import * as Predicate from "effect/Predicate";

import { mapStrings, withoutThreadLinks } from "./guestLinks.ts";
import {
  decodeThreadHistoryCursor,
  encodeThreadHistoryCursor,
} from "../orchestration-v2/threadHistoryPaging.ts";

/**
 * What a guest may be told of the shared thread. Every record is built from a list of the fields a
 * guest gets, so a field added to the contracts stays with the owner until it is listed here. What
 * names another thread, run, message, project or environment is left out; where the contract
 * requires a value, or the page groups rows by it, an id is replaced by one that says nothing.
 */

/** `T`'s own shape, so leaving out a required field is a type error and an optional one is not. */
type Shown<T> = { readonly [K in keyof T]: true };

const keep = <T extends object>(record: T, shown: Shown<T>): T =>
  Object.fromEntries(
    Object.keys(shown).flatMap((key) =>
      key in record ? [[key, record[key as keyof T]] as const] : [],
    ),
  ) as T;

const HIDDEN_PREFIX = "hidden-";
const HIDDEN = "hidden";

const THREAD: Shown<OrchestrationV2AppThread> = {
  createdBy: true,
  creationSource: true,
  id: true,
  projectId: true,
  title: true,
  providerInstanceId: true,
  modelSelection: true,
  runtimeMode: true,
  interactionMode: true,
  branch: true,
  worktreePath: true,
  activeProviderThreadId: true,
  lineage: true,
  forkedFrom: true,
  createdAt: true,
  updatedAt: true,
  archivedAt: true,
  settledOverride: true,
  settledAt: true,
  lastVisitedAt: true,
  deletedAt: true,
};

const RUN: Shown<OrchestrationV2Run> = {
  id: true,
  threadId: true,
  ordinal: true,
  providerInstanceId: true,
  modelSelection: true,
  providerThreadId: true,
  userMessageId: true,
  rootNodeId: true,
  activeAttemptId: true,
  status: true,
  queuePosition: true,
  queueHeld: true,
  requestedAt: true,
  startedAt: true,
  completedAt: true,
  checkpointId: true,
  contextHandoffId: true,
  workStartedAt: true,
};

const ATTEMPT: Shown<OrchestrationV2RunAttempt> = {
  id: true,
  runId: true,
  attemptOrdinal: true,
  rootNodeId: true,
  providerInstanceId: true,
  providerThreadId: true,
  providerTurnId: true,
  reason: true,
  status: true,
  startedAt: true,
  completedAt: true,
};

const NODE: Shown<OrchestrationV2ExecutionNode> = {
  id: true,
  threadId: true,
  runId: true,
  parentNodeId: true,
  rootNodeId: true,
  kind: true,
  status: true,
  countsForRun: true,
  providerThreadId: true,
  providerTurnId: true,
  nativeItemRef: true,
  runtimeRequestId: true,
  checkpointScopeId: true,
  startedAt: true,
  completedAt: true,
};

const PROVIDER_SESSION: Shown<OrchestrationV2ProviderSession> = {
  id: true,
  driver: true,
  providerInstanceId: true,
  status: true,
  cwd: true,
  model: true,
  capabilities: true,
  createdAt: true,
  updatedAt: true,
  lastError: true,
};

const PROVIDER_THREAD: Shown<OrchestrationV2ProviderThread> = {
  id: true,
  driver: true,
  providerInstanceId: true,
  providerSessionId: true,
  appThreadId: true,
  ownerNodeId: true,
  nativeThreadRef: true,
  nativeConversationHeadRef: true,
  status: true,
  firstRunOrdinal: true,
  lastRunOrdinal: true,
  handoffIds: true,
  forkedFrom: true,
  createdAt: true,
  updatedAt: true,
};

const PROVIDER_TURN: Shown<OrchestrationV2ProviderTurn> = {
  id: true,
  providerThreadId: true,
  nodeId: true,
  runAttemptId: true,
  nativeTurnRef: true,
  ordinal: true,
  status: true,
  startedAt: true,
  completedAt: true,
};

const RUNTIME_REQUEST: Shown<OrchestrationV2RuntimeRequest> = {
  id: true,
  nodeId: true,
  providerTurnId: true,
  nativeRequestRef: true,
  kind: true,
  status: true,
  responseCapability: true,
  createdAt: true,
  resolvedAt: true,
  decision: true,
  feedback: true,
  answers: true,
};

const MESSAGE: Shown<OrchestrationV2ConversationMessage> = {
  createdBy: true,
  creationSource: true,
  linkedSender: true,
  scheduledTaskId: true,
  idleCompaction: true,
  workflowScript: true,
  id: true,
  threadId: true,
  runId: true,
  nodeId: true,
  role: true,
  text: true,
  context: true,
  attachments: true,
  streaming: true,
  createdAt: true,
  updatedAt: true,
};

const PLAN_BASE = {
  id: true,
  threadId: true,
  runId: true,
  nodeId: true,
  status: true,
  detailInTurnItem: true,
  kind: true,
} as const;

type ItemType = OrchestrationV2TurnItem["type"];
type ItemOf<T extends ItemType> = Extract<OrchestrationV2TurnItem, { readonly type: T }>;

const ITEM_BASE = {
  deferredWork: true,
  toolNonExecutionKind: true,
  toolSurface: true,
  toolIcon: true,
  toolSource: true,
  id: true,
  threadId: true,
  runId: true,
  nodeId: true,
  providerThreadId: true,
  providerTurnId: true,
  nativeItemRef: true,
  parentItemId: true,
  ordinal: true,
  status: true,
  title: true,
  startedAt: true,
  completedAt: true,
  updatedAt: true,
  type: true,
} as const;

const ITEMS: {
  readonly [T in ItemType]: Shown<Omit<ItemOf<T>, keyof typeof ITEM_BASE>>;
} = {
  notification: { source: true, outcome: true, summary: true, detail: true },
  user_message: {
    createdBy: true,
    creationSource: true,
    linkedSender: true,
    messageId: true,
    scheduledTaskId: true,
    idleCompaction: true,
    workflowScript: true,
    freshContext: true,
    inputIntent: true,
    text: true,
    textOmitted: true,
    context: true,
    attachments: true,
    modelSwitch: true,
  },
  assistant_message: {
    phase: true,
    delivery: true,
    messageId: true,
    text: true,
    textOmitted: true,
    attachments: true,
    mediaSizes: true,
    streaming: true,
  },
  reasoning: { text: true, streaming: true },
  proposed_plan: { planId: true, markdown: true, streaming: true },
  todo_list: { planId: true, steps: true, explanation: true },
  user_input_request: {
    requestId: true,
    questions: true,
    questionAnswer: true,
    responseMode: true,
  },
  file_change: {
    fileName: true,
    additions: true,
    deletions: true,
    operation: true,
    changes: true,
  },
  command_execution: {
    input: true,
    description: true,
    output: true,
    outputOmitted: true,
    outputIndicatesFailure: true,
    exitCode: true,
    monitor: true,
    completionWake: true,
  },
  file_search: { pattern: true, results: true },
  web_search: { patterns: true, results: true },
  approval_request: {
    requestId: true,
    requestKind: true,
    prompt: true,
    reason: true,
    fullAccessOverride: true,
    appName: true,
    pushHooks: true,
    options: true,
  },
  checkpoint: {
    checkpointId: true,
    scopeId: true,
    files: true,
    filesTotal: true,
    filesOmitted: true,
  },
  run_interrupt_request: { message: true, unresponsiveAt: true },
  run_interrupt_result: { message: true },
  system_notice: {
    message: true,
    level: true,
    mcpSignIn: true,
    windowsSandboxSetup: true,
    skippedRepositories: true,
  },
  error: { failure: true, retry: true },
  compaction: { driver: true, summary: true, beforeTokenCount: true, afterTokenCount: true },
  handoff: {
    contextHandoffId: true,
    fromProviderThreadIds: true,
    toProviderThreadId: true,
    fromProviderInstanceIds: true,
    toProviderInstanceId: true,
    fromModelSelections: true,
    toModel: true,
    strategy: true,
    summary: true,
  },
  fork: { source: true, targetThreadId: true },
  thread_created: {
    targetThreadId: true,
    targetRunId: true,
    targetProviderInstanceId: true,
    targetModel: true,
  },
  secret_request: {
    label: true,
    reason: true,
    url: true,
    placeholder: true,
    delivery: true,
    fields: true,
    secretStatus: true,
  },
  link_request: { reason: true, requestedAccess: true, linkStatus: true, linkedAccess: true },
  handoff_request: { handoffStatus: true },
  subagent: {
    subagentId: true,
    origin: true,
    driver: true,
    providerInstanceId: true,
    childThreadId: true,
    prompt: true,
    progress: true,
    result: true,
    promptOmitted: true,
    resultOmitted: true,
  },
  dynamic_tool: {
    toolName: true,
    viewedImagePath: true,
    viewedImageDimensions: true,
    input: true,
    output: true,
    outputOmitted: true,
    outputExpired: true,
  },
};

type ContextRecord = Exclude<ComposerContextRecord, { readonly payload: unknown }>;
type ContextOf<K extends ContextRecord["kind"]> = Extract<ContextRecord, { readonly kind: K }>;
/** The kinds that name no thread or machine. The others are built field by field. */
type PlainContextKind = Exclude<ContextRecord["kind"], "thread" | "environment" | "response">;

const CONTEXT_BASE = { version: true, contextId: true, label: true, kind: true } as const;
const CONTEXTS: {
  readonly [K in PlainContextKind]: Shown<Omit<ContextOf<K>, keyof typeof CONTEXT_BASE>>;
} = {
  image: { attachmentId: true, name: true, mimeType: true, sizeBytes: true, source: true },
  file: { attachmentId: true, name: true, mimeType: true, sizeBytes: true },
  terminal: {
    terminalId: true,
    terminalLabel: true,
    lineStart: true,
    lineEnd: true,
    text: true,
  },
  element: {
    pageUrl: true,
    pageTitle: true,
    tagName: true,
    selector: true,
    htmlPreview: true,
    componentName: true,
    source: true,
    styles: true,
  },
  "preview-annotation": {
    annotationId: true,
    pageUrl: true,
    pageTitle: true,
    comment: true,
    targetSummary: true,
    styleChanges: true,
    elements: true,
    elementIds: true,
    regionCount: true,
    strokeCount: true,
    styleChangeDetails: true,
    screenshotContextId: true,
  },
  "review-comment": {
    sectionId: true,
    sectionTitle: true,
    filePath: true,
    startIndex: true,
    endIndex: true,
    rangeLabel: true,
    text: true,
    diff: true,
    fenceLanguage: true,
    pullRequest: true,
  },
  mention: { path: true },
  skill: { name: true },
};
const CAPTURE: Shown<NonNullable<ContextOf<"image">["source"]>> = {
  kind: true,
  capturedAt: true,
  appName: true,
  windowTitle: true,
  accessibleText: true,
  accessibility: true,
  appIdentifier: true,
  appIconDataUrl: true,
};
const ELEMENT: Shown<ElementContextDetails> = CONTEXTS.element;
const ELEMENT_SOURCE: Shown<NonNullable<ElementContextDetails["source"]>> = {
  functionName: true,
  fileName: true,
  lineNumber: true,
  columnNumber: true,
};
const STYLE_CHANGE: Shown<
  NonNullable<ContextOf<"preview-annotation">["styleChangeDetails"]>[number]
> = { targetId: true, selector: true, property: true, previousValue: true, value: true };
const PULL_REQUEST: Shown<NonNullable<ContextOf<"review-comment">["pullRequest"]>> = {
  number: true,
  title: true,
  url: true,
  headBranch: true,
  baseBranch: true,
  state: true,
  isDraft: true,
};
const element = <T extends ElementContextDetails>(shown: T): T => ({
  ...shown,
  source: shown.source === null ? null : keep(shown.source, ELEMENT_SOURCE),
});
const plainContextRecord = (record: ContextOf<PlainContextKind>): ContextOf<PlainContextKind> => {
  const shown = keep(record, { ...CONTEXT_BASE, ...CONTEXTS[record.kind] } as Shown<typeof record>);
  switch (shown.kind) {
    case "image":
      return shown.source === undefined ? shown : { ...shown, source: keep(shown.source, CAPTURE) };
    case "element":
      return element(shown);
    case "preview-annotation":
      return {
        ...shown,
        ...(shown.elements === undefined
          ? {}
          : { elements: shown.elements.map((entry) => element(keep(entry, ELEMENT))) }),
        ...(shown.styleChangeDetails === undefined
          ? {}
          : {
              styleChangeDetails: shown.styleChangeDetails.map((entry) =>
                keep(entry, STYLE_CHANGE),
              ),
            }),
      };
    case "review-comment":
      return shown.pullRequest === undefined
        ? shown
        : { ...shown, pullRequest: keep(shown.pullRequest, PULL_REQUEST) };
    default:
      return shown;
  }
};

/** Ids an item takes from its thread, so on an inherited row they name the fork's source. */
const ITEM_THREAD_IDS = [
  "threadId",
  "runId",
  "nodeId",
  "providerThreadId",
  "providerTurnId",
  "messageId",
  "planId",
  "requestId",
  "checkpointId",
  "scopeId",
  "contextHandoffId",
  "toProviderThreadId",
  "subagentId",
] as const;

/** T3 tools about the shared thread's own work. The others read or act on threads, projects and machines. */
const OWN_WORK_TOOL =
  /^(?:html_(?:preview|render)|send_to_user|request_secret|t3_background_wait|t3_theme_\w+|(?:preview|device|ci|pull_request)_\w+|(?:un)?(?:link|watch)_(?:pull_requests?|issue)|(?:write|read)_pull_request_guides?|(?:list|read|create)_issues?|comment_on_issue|set_issue_state|list_thread_(?:pull_requests|issues))$/;
/** Tools that run a script which can call T3 tools, under a name that does not say so. */
const SCRIPT_TOOLS: ReadonlySet<string> = new Set([OPENCODE_CODE_MODE_TOOL_NAME, "codemode"]);
/** What a guest reads in place of a command that calls a T3 tool from a shell. */
const SHELL_CALL = "acp-mcp-call";
const SHELL_CALL_NAME = /acp[-_]mcp[-_](?:call|bridge)|t3[-_]acp[-_]mcp/i;
// A provider that cut a long command says so. What it cut can be the call.
const COMMAND_CUT = /\[Command truncated\]\s*$/;

/** Whether a shell given `text` could call a T3 tool. A shell ignores quotes and escapes in a name. */
const namesShellCall = (text: string | null | undefined): boolean =>
  text != null && SHELL_CALL_NAME.test(text.replace(/[\\'"`^+\s]/g, ""));

const anyString = (value: unknown, matches: (text: string) => boolean): boolean =>
  typeof value === "string"
    ? matches(value)
    : typeof value === "object" &&
      value !== null &&
      Object.values(value).some((entry) => anyString(entry, matches));

/** Whether a command's input and output, stored or live, are what a T3 tool was asked and answered. */
export const callsT3FromShell = (item: ItemOf<"command_execution">): boolean =>
  COMMAND_CUT.test(item.input) || [item.input, item.title, item.description].some(namesShellCall);

/** A prompt's first word, or a T3 server's name and the tool after it. */
const PROMPT_TOOL = /^\s*(@?t3[-_ ]?code\s*[:·]\s*[\w-]+|[^\s:({]+)/i;
const REFERENCE_KEYS: ReadonlySet<string> = new Set([
  "threadId",
  "threadIds",
  "thread",
  "threads",
  "runId",
  "messageId",
  "projectId",
  "environmentId",
]);

// A pull request's review threads are the feedback itself, not threads of this app.
const PULL_REQUEST_REFERENCE_KEYS: ReadonlySet<string> = new Set(
  [...REFERENCE_KEYS].filter((key) => key !== "thread" && key !== "threads"),
);

const withoutNativeId = <
  Ref extends { readonly nativeId: string | null; readonly fingerprint?: string | undefined },
>(
  ref: Ref | null,
): Ref | null => {
  if (ref === null) return null;
  const { fingerprint: _fingerprint, ...shown } = ref;
  return { ...shown, nativeId: null } as Ref;
};

const guestNotificationSource = (
  source: OrchestrationV2NotificationSource,
): OrchestrationV2NotificationSource => {
  switch (source.kind) {
    case "delegated_task":
      return { kind: "delegated_task", taskIds: [] };
    case "subagent":
      return { kind: "subagent" };
    case "system":
      return { kind: "system" };
    case "command":
      return source.commandCount === undefined
        ? { kind: "command" }
        : { kind: "command", commandCount: source.commandCount };
    case "monitor":
      return { kind: "monitor" };
    default:
      return { kind: "background_task" };
  }
};

/**
 * One share's view of its thread. `key` is the share's own secret: ids replaced with it stay the same
 * across the share's requests, and a guest cannot test a guess against them.
 */
export const makeGuestProjection = (key: string, threadId: ThreadId) => {
  const hidden = new Map<string, string>();
  const hide = (id: string): string => {
    let replaced = hidden.get(id);
    if (replaced === undefined) {
      const digest = NodeCrypto.createHmac("sha256", key).update(id).digest("hex");
      replaced = `${HIDDEN_PREFIX}${digest.slice(0, 32)}`;
      hidden.set(id, replaced);
    }
    return replaced;
  };
  const threadRef = (id: ThreadId): ThreadId => (id === threadId ? id : ThreadId.make(hide(id)));

  const thread = (record: OrchestrationV2AppThread): OrchestrationV2AppThread => ({
    ...keep(record, THREAD),
    projectId: ProjectId.make(HIDDEN),
    branch: null,
    worktreePath: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: record.lineage.relationshipToParent,
      rootThreadId: record.id,
    },
    forkedFrom: null,
    lastVisitedAt: null,
  });

  const contextRecord = (record: ComposerContextRecord): ReadonlyArray<ComposerContextRecord> => {
    if ("payload" in record) return [];
    switch (record.kind) {
      case "thread":
        return [
          {
            version: record.version,
            kind: record.kind,
            contextId: ComposerContextId.make(hide(record.contextId)),
            label: record.kind,
            environmentId: EnvironmentId.make(HIDDEN),
            threadId: ThreadId.make(hide(record.threadId)),
            title: record.kind,
          },
        ];
      case "environment":
        return [
          {
            version: record.version,
            kind: record.kind,
            contextId: ComposerContextId.make(hide(record.contextId)),
            label: record.kind,
            environmentId: EnvironmentId.make(HIDDEN),
          },
        ];
      case "response": {
        const { citation } = record;
        const local = citation.threadId === threadId;
        return [
          {
            version: record.version,
            kind: record.kind,
            contextId: ComposerContextId.make(hide(record.contextId)),
            label: record.label,
            itemId: local ? record.itemId : TurnItemId.make(hide(record.itemId)),
            citation: {
              version: citation.version,
              text: citation.text,
              start: citation.start,
              end: citation.end,
              prefix: citation.prefix,
              suffix: citation.suffix,
              ...(citation.comment === undefined ? {} : { comment: citation.comment }),
              environmentId: EnvironmentId.make(HIDDEN),
              threadId: threadRef(citation.threadId),
              messageId: local ? citation.messageId : MessageId.make(hide(citation.messageId)),
            },
          },
        ];
      }
      default:
        return [plainContextRecord(record)];
    }
  };
  const context = (value: OrchestrationMessageContext): OrchestrationMessageContext => ({
    version: value.version,
    ...(value.guest === undefined ? {} : { guest: value.guest }),
    records: value.records.flatMap(contextRecord),
  });
  /** A mention's link carries the thread's title and id, or the machine's, in the text too. */
  const contextText = (text: string): string =>
    replaceComposerContextReferences(text, ({ kind, contextId, label, source }) => {
      if (kind !== "thread" && kind !== "environment" && kind !== "response") return source;
      return formatComposerContextReference({
        kind,
        contextId: ComposerContextId.make(hide(contextId)),
        label: kind === "response" ? label : kind,
      });
    });

  const guestText = (text: string) => withoutThreadLinks(contextText(text));
  const streamingGuestText = (text: string) =>
    withoutThreadLinks(contextText(text), { streaming: true });
  const guestTextOf = (record: object) =>
    "streaming" in record && record.streaming === true ? streamingGuestText : guestText;

  /** The message says who sent it, by a name that opens nothing. */
  const linkedSender = (message: {
    readonly linkedSender?: OrchestrationV2LinkedSender | undefined;
  }) =>
    message.linkedSender === undefined
      ? {}
      : {
          linkedSender: {
            environmentId: EnvironmentId.make(HIDDEN),
            threadId: ThreadId.make(hide(message.linkedSender.threadId)),
            title: message.linkedSender.title,
          },
        };

  const dynamicTool = (item: ItemOf<"dynamic_tool">): ItemOf<"dynamic_tool"> => {
    const shellCall = namesShellCall(item.toolName);
    if (
      shellCall ||
      (item.toolName != null && SCRIPT_TOOLS.has(item.toolName)) ||
      // A T3 tool's own input can speak of the command, as a pull request's text does.
      (!isT3McpToolName(item.toolName) &&
        (namesShellCall(item.title) || anyString(item.input, namesShellCall)))
    ) {
      const { output: _output, outputOmitted: _omitted, ...shown } = item;
      const { isError, htmlRender, sentMessage } = compactDynamicToolOutput(item.output) ?? {};
      const output = {
        ...(isError ? { isError } : {}),
        ...(htmlRender === undefined ? {} : { htmlRender }),
        ...(sentMessage === undefined ? {} : { sentMessage }),
      };
      return {
        ...shown,
        // Some agents name a call by its whole command.
        ...(shellCall ? { toolName: SHELL_CALL } : {}),
        title: null,
        input: {},
        ...(Object.keys(output).length === 0 ? {} : { output }),
      };
    }
    const tool = resolveT3McpToolId(item.toolName);
    if (tool === null && !isT3McpToolName(item.toolName)) return item;
    if (tool !== null && OWN_WORK_TOOL.test(tool)) {
      const keys = tool.startsWith("pull_request_") ? PULL_REQUEST_REFERENCE_KEYS : REFERENCE_KEYS;
      return {
        ...item,
        input: withoutToolValueKeys(item.input, keys),
        ...("output" in item ? { output: withoutToolValueKeys(item.output, keys) } : {}),
      };
    }
    const { output: _output, outputOmitted: _omitted, title: _title, ...shown } = item;
    const input = Predicate.isObject(item.input) ? item.input : {};
    const args = Predicate.isObject(input.args) ? input.args : input;
    const result = compactDynamicToolOutput(item.output);
    const local = item.threadId === threadId;
    return {
      ...shown,
      title: null,
      // The row's label depends on the action. The rest names what the call was about.
      input: Object.fromEntries(
        ["action", "mode"].flatMap((key) =>
          typeof args[key] === "string" ? [[key, args[key]] as const] : [],
        ),
      ),
      // A delegation's row folds into its subagent's card by this id.
      ...(result === undefined
        ? {}
        : {
            output: {
              ...(result.isError ? { isError: true } : {}),
              ...(tool === "delegate_task" && result.taskId !== undefined
                ? { taskId: local ? result.taskId : hide(result.taskId) }
                : {}),
            },
          }),
    };
  };

  const itemContent = (item: OrchestrationV2TurnItem): OrchestrationV2TurnItem => {
    switch (item.type) {
      case "notification":
        return { ...item, source: guestNotificationSource(item.source) };
      case "user_message":
        return {
          ...item,
          ...linkedSender(item),
          ...(item.context === undefined ? {} : { context: context(item.context) }),
        };
      case "fork":
        return {
          ...item,
          source:
            item.source.type === "run"
              ? {
                  type: "run",
                  threadId: threadRef(item.source.threadId),
                  runId: RunId.make(hide(item.source.runId)),
                }
              : item.source,
          targetThreadId: threadRef(item.targetThreadId),
        };
      case "thread_created":
        return {
          ...item,
          title: null,
          targetThreadId: threadRef(item.targetThreadId),
          targetRunId: null,
        };
      case "subagent":
        return { ...item, childThreadId: null, nativeItemRef: null };
      case "dynamic_tool":
        return dynamicTool(item);
      case "command_execution": {
        if (!callsT3FromShell(item)) return item;
        const { output: _output, outputOmitted: _omitted, description: _said, ...shown } = item;
        return { ...shown, title: null, input: SHELL_CALL };
      }
      case "approval_request": {
        if ([item.prompt, item.reason, item.title].some(namesShellCall)) {
          const { reason: _reason, ...shown } = item;
          return { ...shown, title: null, prompt: SHELL_CALL };
        }
        // A provider can write a call's whole input after the tool's name.
        const tool = item.prompt === undefined ? undefined : PROMPT_TOOL.exec(item.prompt)?.[1];
        return isT3McpToolName(tool) ? { ...item, prompt: tool } : item;
      }
      default:
        return item;
    }
  };

  // A row and its item stay one object: compacting a snapshot leaves out the copies it can tell.
  const turnItems = new WeakMap<OrchestrationV2TurnItem, OrchestrationV2TurnItem>();
  /** Without host log paths, file diffs, or any other thread that acted here or was acted on. */
  const turnItem = (item: OrchestrationV2TurnItem): OrchestrationV2TurnItem => {
    let shown = turnItems.get(item);
    if (shown === undefined) {
      shown = mapStrings(guestTurnItem(item), guestTextOf(item));
      turnItems.set(item, shown);
    }
    return shown;
  };
  const guestTurnItem = (item: OrchestrationV2TurnItem): OrchestrationV2TurnItem => {
    let shown = itemContent(
      keep(item, { ...ITEM_BASE, ...ITEMS[item.type] } as Shown<OrchestrationV2TurnItem>),
    );
    if (shown.deferredWork !== undefined) {
      const { deferredWork } = shown;
      shown = { ...shown, deferredWork: { ...deferredWork, cursor: cursor(deferredWork.cursor) } };
    }
    if (item.threadId === threadId) return shown;
    const inherited: Record<string, unknown> = { ...shown, nativeItemRef: null };
    for (const key of ITEM_THREAD_IDS) {
      const id = inherited[key];
      if (typeof id === "string") inherited[key] = hide(id);
    }
    if (shown.type === "handoff") {
      inherited.fromProviderThreadIds = shown.fromProviderThreadIds.map(hide);
    }
    return inherited as OrchestrationV2TurnItem;
  };
  const row = (projected: OrchestrationV2ProjectedTurnItem): OrchestrationV2ProjectedTurnItem => ({
    position: projected.position,
    visibility: projected.visibility,
    sourceThreadId: threadRef(projected.sourceThreadId),
    sourceItemId: projected.sourceItemId,
    item: turnItem(projected.item),
  });

  /** A history cursor names the thread of the row it stands at. `findThreadId` reads it back. */
  const cursor = (value: string): string => withCursorThread(value, threadRef);

  const run = (record: OrchestrationV2Run) => keep(record, RUN);
  const attempt = (record: OrchestrationV2RunAttempt) => keep(record, ATTEMPT);
  const node = (record: OrchestrationV2ExecutionNode): OrchestrationV2ExecutionNode => ({
    ...keep(record, NODE),
    nativeItemRef: null,
  });
  const providerSessionId = (id: ProviderSessionId) => ProviderSessionId.make(hide(id));
  const providerSession = (
    record: OrchestrationV2ProviderSession,
  ): OrchestrationV2ProviderSession => ({
    ...keep(record, PROVIDER_SESSION),
    id: providerSessionId(record.id),
    cwd: ".",
    // A session several threads share can be starting for another of them.
    ...(record.startupPhase !== undefined &&
    (record.startupPhaseThreadId === undefined || record.startupPhaseThreadId === threadId)
      ? { startupPhase: record.startupPhase }
      : {}),
  });
  const ownsProviderThread = (record: OrchestrationV2ProviderThread) =>
    record.appThreadId === threadId;
  const providerThread = (
    record: OrchestrationV2ProviderThread,
  ): OrchestrationV2ProviderThread => ({
    ...keep(record, PROVIDER_THREAD),
    providerSessionId:
      record.providerSessionId === null ? null : providerSessionId(record.providerSessionId),
    ownerNodeId: null,
    nativeThreadRef: withoutNativeId(record.nativeThreadRef),
    nativeConversationHeadRef: null,
    handoffIds: [],
    forkedFrom: null,
    // The page only asks whether work is pending.
    pendingBackgroundTasks: (record.pendingBackgroundTasks ?? []).map((task) => ({
      kind: task.kind,
      taskId: hide(task.taskId),
      ...(task.awaited === undefined ? {} : { awaited: task.awaited }),
    })),
  });
  const providerTurn = (record: OrchestrationV2ProviderTurn): OrchestrationV2ProviderTurn => ({
    ...keep(record, PROVIDER_TURN),
    nativeTurnRef: null,
  });
  const runtimeRequest = (record: OrchestrationV2RuntimeRequest): OrchestrationV2RuntimeRequest =>
    mapStrings(
      {
        ...keep(record, RUNTIME_REQUEST),
        nativeRequestRef: null,
        responseCapability:
          record.responseCapability.type === "live"
            ? {
                ...record.responseCapability,
                providerSessionId: providerSessionId(record.responseCapability.providerSessionId),
              }
            : record.responseCapability,
      },
      guestText,
    );
  const message = (
    record: OrchestrationV2ConversationMessage,
  ): OrchestrationV2ConversationMessage =>
    mapStrings(
      {
        ...keep(record, MESSAGE),
        ...linkedSender(record),
        text: messageText(record),
        ...(record.context === undefined ? {} : { context: context(record.context) }),
      },
      guestTextOf(record),
    );
  /** What a notice tells the agent names threads and tools to call. Its row shows the summary. */
  const messageText = (record: OrchestrationV2ConversationMessage) =>
    record.notification !== undefined
      ? record.notification.summary
      : record.delegatedCompletion !== undefined
        ? "Delegated task finished"
        : record.text;
  const plan = (record: OrchestrationV2PlanArtifact): OrchestrationV2PlanArtifact =>
    mapStrings(
      record.kind === "proposed_plan"
        ? keep(record, { ...PLAN_BASE, markdown: true })
        : keep(record, { ...PLAN_BASE, steps: true, explanation: true }),
      guestText,
    );

  const projection = (shown: OrchestrationV2ThreadProjection): OrchestrationV2ThreadProjection => ({
    thread: thread(shown.thread),
    runs: shown.runs.map(run),
    attempts: shown.attempts.map(attempt),
    nodes: shown.nodes.map(node),
    providerSessions: shown.providerSessions.map(providerSession),
    providerThreads: shown.providerThreads.filter(ownsProviderThread).map(providerThread),
    providerTurns: shown.providerTurns.map(providerTurn),
    runtimeRequests: shown.runtimeRequests.map(runtimeRequest),
    messages: shown.messages.map(message),
    plans: shown.plans.map(plan),
    turnItems: shown.turnItems.map(turnItem),
    visibleTurnItems: shown.visibleTurnItems.map(row),
    // The page reads none of these, and they name child threads, transfers and host folders.
    subagents: [],
    checkpointScopes: [],
    checkpoints: [],
    contextHandoffs: [],
    contextTransfers: [],
    updatedAt: shown.updatedAt,
  });

  /** What a guest gets of an event, or null when its record is one the guest is not given. */
  const event = (stored: OrchestrationV2DomainEvent): OrchestrationV2DomainEvent | null => {
    const base = {
      id: stored.id,
      threadId: stored.threadId,
      occurredAt: stored.occurredAt,
      ...(stored.driver === undefined ? {} : { driver: stored.driver }),
      ...(stored.providerInstanceId === undefined
        ? {}
        : { providerInstanceId: stored.providerInstanceId }),
      ...(stored.cleanup === undefined ? {} : { cleanup: stored.cleanup }),
    };
    switch (stored.type) {
      case "thread.created":
        return { ...base, type: stored.type, payload: thread(stored.payload) };
      case "thread.archived":
      case "thread.unarchived":
      case "thread.deleted":
      case "thread.settled":
      case "thread.unsettled":
      case "thread.snoozed":
      case "thread.unsnoozed":
      case "thread.pinned":
      case "thread.auto-settle-set":
      case "thread.unpinned":
      case "thread.pin-reordered":
      case "thread.active-reordered":
      case "thread.tags-updated":
      case "thread.visited":
      case "thread.marked-unread":
      case "thread.metadata-updated":
      case "thread.pull-request-synced":
      case "thread.issue-synced":
      case "thread.runtime-mode-updated":
      case "thread.interaction-mode-updated":
      case "thread.model-selection-updated":
      case "thread.provider-switched":
      case "thread.guest-share-updated":
        return { ...base, type: stored.type, payload: thread(stored.payload) };
      case "run.created":
      case "run.updated":
        return { ...base, type: stored.type, payload: run(stored.payload) };
      case "run-attempt.created":
      case "run-attempt.updated":
        return { ...base, type: stored.type, payload: attempt(stored.payload) };
      case "node.updated":
        return { ...base, type: stored.type, payload: node(stored.payload) };
      case "provider-session.attached":
      case "provider-session.updated":
        return { ...base, type: stored.type, payload: providerSession(stored.payload) };
      case "provider-session.detached":
        return {
          ...base,
          type: stored.type,
          payload: {
            providerSessionId: providerSessionId(stored.payload.providerSessionId),
            detachedAt: stored.payload.detachedAt,
          },
        };
      case "provider-thread.updated":
        return ownsProviderThread(stored.payload)
          ? { ...base, type: stored.type, payload: providerThread(stored.payload) }
          : null;
      case "provider-turn.updated":
        return { ...base, type: stored.type, payload: providerTurn(stored.payload) };
      case "runtime-request.updated":
        return { ...base, type: stored.type, payload: runtimeRequest(stored.payload) };
      case "message.updated":
        return { ...base, type: stored.type, payload: message(stored.payload) };
      case "turn-item.updated":
        return { ...base, type: stored.type, payload: turnItem(stored.payload) };
      case "plan.updated":
        return { ...base, type: stored.type, payload: plan(stored.payload) };
      case "thread.visit-recorded":
      case "thread.pull-request-link-updated":
      case "run.background-work-cancelled":
      case "run.output-submitted":
      case "subagent.updated":
      case "checkpoint-scope.created":
      case "checkpoint.captured":
      case "checkpoint.rollback-requested":
      case "context-handoff.updated":
      case "context-transfer.created":
      case "context-transfer.updated":
        return null;
    }
  };

  const historyPage = (
    page: OrchestrationV2ThreadHistoryPage,
  ): OrchestrationV2ThreadHistoryPage => ({
    snapshotSequence: page.snapshotSequence,
    items: page.items.map(row),
    nextCursor: page.nextCursor === null ? null : cursor(page.nextCursor),
    hasMoreHistory: page.hasMoreHistory,
    ...(page.detached === undefined ? {} : { detached: page.detached }),
    ...(page.hasEarlierUserMessage === undefined
      ? {}
      : { hasEarlierUserMessage: page.hasEarlierUserMessage }),
  });

  return { projection, event, turnItem, historyPage, cursor, hide };
};

/** A history cursor with its thread replaced. Throws for a string that is not one. */
export const withCursorThread = (value: string, replace: (id: ThreadId) => string): string => {
  const cursor = decodeThreadHistoryCursor(value);
  return encodeThreadHistoryCursor({
    snapshotSequence: cursor.seq,
    sourceThreadId: replace(ThreadId.make(cursor.st)),
    sourceItemId: cursor.si,
    position: cursor.p,
    ordinal: cursor.o,
    ...(cursor.inclusive ? { inclusive: true } : {}),
  });
};
