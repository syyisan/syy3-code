import {
  userInputAnswerEntries,
  type ProviderApprovalOption,
  type ProviderUserInputAnswers,
  type UserInputQuestion,
} from "@t3tools/contracts";
import { isWorkspaceImagePreviewPath } from "@t3tools/shared/filePreview";
import { resolveT3McpToolId } from "@t3tools/shared/t3McpToolPresentation";
import {
  MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH,
  MAX_TOOL_OUTPUT_IMAGES,
} from "@t3tools/shared/toolOutput";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as AcpWireSchema from "effect-acp/schema-v1";

import {
  ACP_RAW_INPUT_PATH_KEYS,
  acpChangedPathsOfToolCall,
  type AcpRuntimePolicy,
} from "@t3tools/provider-acp/server/clientPolicy";
import type {
  AcpAdapterV2Flavor,
  AcpPromptSteerBoundary,
} from "@t3tools/provider-acp/server/adapter";
import { parseElicitationForm } from "@t3tools/provider-acp/server/elicitationForm";
import {
  extractMcpToolCallIdentity,
  parsePermissionRequest,
  type AcpPermissionRequest,
  type AcpToolCallState,
} from "@t3tools/provider-acp/server/runtimeModel";

import {
  ANTIGRAVITY_EDIT_DIFF_OMITTED,
  antigravityEditPatch,
  isAntigravitySnippetPatch,
} from "./AntigravityEditLocation.ts";

const TOOL_TEXT_LIMIT = 8_000;
const TOOL_TEXT_TRUNCATED = "[Earlier output truncated]\n\n";
const COMMAND_LINE_TRUNCATED = "\n\n[Command truncated]";
const QUESTION_LABEL_LIMIT = 512;

const NativeToolFields = Schema.Struct({
  command: Schema.optional(Schema.String),
  CommandLine: Schema.optional(Schema.String),
  command_line: Schema.optional(Schema.String),
  commandLine: Schema.optional(Schema.String),
  cwd: Schema.optional(Schema.String),
  Cwd: Schema.optional(Schema.String),
  WorkingDirectory: Schema.optional(Schema.String),
  working_dir: Schema.optional(Schema.String),
  workingDir: Schema.optional(Schema.String),
  combinedOutput: Schema.optional(Schema.String),
  combined_output: Schema.optional(Schema.String),
  exitCode: Schema.optional(Schema.Int),
  exit_code: Schema.optional(Schema.Int),
  imagePath: Schema.optional(Schema.String),
});
const decodeNativeToolFields = Schema.decodeUnknownOption(NativeToolFields);
const decodeSingleAnswer = Schema.decodeUnknownOption(
  Schema.Union([Schema.String, Schema.Tuple([Schema.String])]),
);
const decodeToolCallContent = Schema.decodeUnknownOption(AcpWireSchema.ToolCallContent);

// agy keeps its own `schedule` call in progress until the wake fires, then replies by itself.
const ANTIGRAVITY_SCHEDULE_TITLES = new Set(["Run schedule", "Running schedule"]);

/**
 * The agent goes on running a command or a scheduled wake after its prompt ends, and replies by
 * itself when it finishes. A daemon may never finish.
 */
export function antigravityToolOutlivesPrompt(toolCall: AcpToolCallState): boolean {
  if (toolCall.title !== undefined && ANTIGRAVITY_SCHEDULE_TITLES.has(toolCall.title)) return true;
  return antigravityCommandOutlivesPrompt(toolCall);
}

/** A non-daemon command the agent awaits; unlike a schedule, it reports progress while it runs. */
export function antigravityCommandOutlivesPrompt(toolCall: AcpToolCallState): boolean {
  if (toolCall.title !== undefined && ANTIGRAVITY_SCHEDULE_TITLES.has(toolCall.title)) return false;
  const input = toolCall.data.rawInput;
  return toolCall.kind === "execute" && !(Predicate.isObject(input) && input.IsDaemon === true);
}

/** Native questions share the permission method, but their choices are not approvals. */
export function isAntigravityUserInputRequest(
  request: EffectAcpSchema.RequestPermissionRequest,
): boolean {
  return request.toolCall.toolCallId.startsWith("interaction_");
}

/** Copy truncated text so V8 cannot retain the original large string. */
const SECURITY_WARNING_META_KEY = "agy.security.warning";
const WARNING_TEXT_LIMIT = 512;
const decodeSecurityWarning = Schema.decodeUnknownOption(
  Schema.Struct({
    title: Schema.optional(Schema.String),
    message: Schema.optional(Schema.String),
  }),
);

/** Expose shell/web Allow Always _meta warnings as option text for both clients. */
function antigravitySecurityWarning(option: EffectAcpSchema.PermissionOption): string | undefined {
  const meta = option._meta;
  if (!Predicate.isObject(meta)) return undefined;
  const warning = Option.getOrUndefined(decodeSecurityWarning(meta[SECURITY_WARNING_META_KEY]));
  const text = warning?.message?.trim() || warning?.title?.trim();
  if (!text) return undefined;
  return text.length > WARNING_TEXT_LIMIT
    ? copyBoundedText(`${text.slice(0, WARNING_TEXT_LIMIT - 3)}...`)
    : text;
}

export interface AntigravityApprovalKeyContext {
  /** The request exactly as agy sent it; keys never read the enriched display copy. */
  readonly nativeRequest: EffectAcpSchema.RequestPermissionRequest;
  readonly hasUnreadToolUpdates?: boolean;
  readonly toolCallFrames?: AntigravityToolCallFrameLookup;
}

/** What agy itself sent for one tool call, before any merge, bound, or normalization. */
export interface AntigravityToolCallFrame {
  readonly rawInput: Record<string, unknown>;
  readonly titles: ReadonlySet<string>;
}

export interface AntigravityToolCallFrameLookup {
  /** Only a call announced as execute, with a title and an input, that nothing put in doubt. */
  readonly lookup: (sessionId: string, toolCallId: string) => AntigravityToolCallFrame | undefined;
}

export interface AntigravityRuntimeToolCallFrames {
  /** Sees each update as agy sent it, before size limits or normalization touch it. */
  readonly observe: (sent: EffectAcpSchema.SessionNotification) => void;
  readonly close: () => void;
}

const TOOL_CALL_FRAMES_PER_SESSION_LIMIT = 10_000;
const TOOL_CALL_FRAME_RAW_INPUT_LIMIT = 16_000;
const TOOL_CALL_FRAME_TITLE_LIMIT = 4;

interface ToolCallFrameRecord {
  rawInput: Record<string, unknown> | undefined;
  readonly titles: Set<string>;
  announcedAsExecute: boolean;
  closed: boolean;
}

// A name or status agy has not been seen to send is a doubt, not a different spelling.
const isPlainRunCommandName = (name: unknown) => name === undefined || name === "run_command";
const isPlainOpenStatus = (status: unknown) =>
  status === undefined || status === "pending" || status === "in_progress";

/** Only these frames keep a call open; any other value of these fields is a doubt. */
function isPlainExecuteFrame(
  update: Extract<
    EffectAcpSchema.SessionNotification["update"],
    { readonly sessionUpdate: "tool_call" | "tool_call_update" }
  >,
): boolean {
  const { status, kind, title } = update;
  return (
    update._meta === undefined &&
    isPlainRunCommandName(update.name) &&
    isPlainOpenStatus(status) &&
    (update.sessionUpdate === "tool_call"
      ? kind === "execute"
      : kind === undefined || kind === "execute") &&
    (title === undefined ||
      (typeof title === "string" && title.trim().length > 0 && title.length <= TOOL_TEXT_LIMIT))
  );
}

function recordToolCallFrame(
  frame: ToolCallFrameRecord,
  update: Parameters<typeof isPlainExecuteFrame>[0],
  notificationHasMeta: boolean,
): void {
  const json = update.rawInput === undefined ? undefined : canonicalApprovalJson(update.rawInput);
  const record = asPlainRecord(update.rawInput);
  const usableInput =
    update.rawInput === undefined ||
    (record !== undefined &&
      Object.keys(record).length > 0 &&
      json !== undefined &&
      json.length <= TOOL_CALL_FRAME_RAW_INPUT_LIMIT &&
      // The first input stands; only a resend of the very same input keeps the call open.
      (frame.rawInput === undefined || json === canonicalApprovalJson(frame.rawInput)));
  const title = typeof update.title === "string" ? update.title : undefined;
  if (
    frame.closed ||
    (update.sessionUpdate === "tool_call" && frame.announcedAsExecute) ||
    (update.sessionUpdate === "tool_call_update" && !frame.announcedAsExecute) ||
    notificationHasMeta ||
    !isPlainExecuteFrame(update) ||
    !usableInput ||
    (title !== undefined &&
      !frame.titles.has(title) &&
      frame.titles.size >= TOOL_CALL_FRAME_TITLE_LIMIT)
  ) {
    frame.closed = true;
    frame.rawInput = undefined;
    frame.titles.clear();
    return;
  }
  frame.announcedAsExecute = true;
  if (title !== undefined) frame.titles.add(title);
  if (json !== undefined && frame.rawInput === undefined) {
    frame.rawInput = JSON.parse(json) as Record<string, unknown>;
  }
}

/**
 * Records agy's own tool call frames for each runtime, kept apart from the merged tracked state.
 * Every doubt is sticky and closes the call for good. Past the per-session limit the whole
 * session stops being keyed, and a session two live runtimes both saw is never keyed.
 */
export function makeAntigravityToolCallFrameRegistry(): AntigravityToolCallFrameLookup & {
  readonly openRuntime: () => AntigravityRuntimeToolCallFrames;
} {
  type Sessions = Map<string, Map<string, ToolCallFrameRecord> | "overflow">;
  const runtimes = new Set<Sessions>();
  return {
    openRuntime: () => {
      const sessions: Sessions = new Map();
      runtimes.add(sessions);
      return {
        observe: (sent) => {
          // Any update names its session, so two runtimes on one session are seen before a tool call.
          let calls = sessions.get(sent.sessionId);
          if (calls === undefined) {
            calls = new Map();
            sessions.set(sent.sessionId, calls);
          }
          const update = sent.update;
          if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
            return;
          }
          if (calls === "overflow") return;
          let frame = calls.get(update.toolCallId);
          if (frame === undefined) {
            if (calls.size >= TOOL_CALL_FRAMES_PER_SESSION_LIMIT) {
              sessions.set(sent.sessionId, "overflow");
              return;
            }
            frame = {
              rawInput: undefined,
              titles: new Set(),
              announcedAsExecute: false,
              closed: false,
            };
            calls.set(update.toolCallId, frame);
          }
          recordToolCallFrame(frame, update, sent._meta !== undefined);
        },
        close: () => {
          runtimes.delete(sessions);
        },
      };
    },
    lookup: (sessionId, toolCallId) => {
      const owners = [...runtimes].filter((sessions) => sessions.has(sessionId));
      const calls = owners.length === 1 ? owners[0]?.get(sessionId) : undefined;
      if (calls === undefined || calls === "overflow") return undefined;
      const frame = calls.get(toolCallId);
      return frame !== undefined &&
        frame.announcedAsExecute &&
        !frame.closed &&
        frame.rawInput !== undefined &&
        frame.titles.size > 0
        ? { rawInput: frame.rawInput, titles: frame.titles }
        : undefined;
    },
  };
}

export function antigravityApprovalOptions(
  request: EffectAcpSchema.RequestPermissionRequest,
  policy?: AcpRuntimePolicy,
  context?: AntigravityApprovalKeyContext,
): ReadonlyArray<ProviderApprovalOption> {
  if (isAntigravityUserInputRequest(request)) return [];
  const options: ProviderApprovalOption[] = [];
  const optionWithKind = (kind: EffectAcpSchema.PermissionOption["kind"]) =>
    request.options.find((entry) => entry.kind === kind && entry.optionId.trim());
  const once = optionWithKind("allow_once");
  if (once) {
    options.push({ decision: "accept", label: "Allow once" });
  }
  const always = optionWithKind("allow_always");
  if (always) {
    const warning = antigravitySecurityWarning(always);
    options.push({
      decision: "acceptForSession",
      label: "Allow for this thread",
      ...(warning ? { warning } : {}),
    });
  } else if (once && antigravityThreadApprovalKey(policy, request, context) !== undefined) {
    options.push({
      decision: "acceptForSession",
      label: "Allow for this thread",
      resetOnModeChange: true,
    });
  }
  if (optionWithKind("reject_once")) {
    options.push({ decision: "decline", label: "Deny" });
  }
  options.push({ decision: "cancel", label: "Cancel" });
  return options;
}

const APPROVAL_JSON_PREVIEW_LIMIT = 512;

const ANTIGRAVITY_TRACKED_TOOL_KINDS: ReadonlySet<string> = new Set([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
]);

function isEmptyPlainRecord(value: unknown): boolean {
  return Predicate.isObject(value) && !Array.isArray(value) && Object.keys(value).length === 0;
}

/** Antigravity-specific permission enrichment from its tracked tool call (handles opaque ID titles and empty rawInput). */
export function enrichAntigravityPermissionRequest(
  params: EffectAcpSchema.RequestPermissionRequest,
  tracked: AcpToolCallState | undefined,
): EffectAcpSchema.RequestPermissionRequest {
  if (tracked === undefined) return params;
  const { title, kind, rawInput, locations } = params.toolCall;
  const trackedTitle = typeof tracked.data.title === "string" ? tracked.data.title : undefined;
  const inheritTitle =
    trackedTitle !== undefined &&
    (title === undefined ||
      (typeof title === "string" &&
        title.trim() === params.toolCall.toolCallId.trim() &&
        trackedTitle.trim() !== params.toolCall.toolCallId.trim()));
  const inheritKind =
    kind === undefined &&
    tracked.kind !== undefined &&
    ANTIGRAVITY_TRACKED_TOOL_KINDS.has(tracked.kind)
      ? (tracked.kind as EffectAcpSchema.ToolKind)
      : undefined;
  const inheritRawInput =
    tracked.data.rawInput !== undefined &&
    (rawInput === undefined ||
      (isEmptyPlainRecord(rawInput) && !isEmptyPlainRecord(tracked.data.rawInput)));
  const inheritLocations =
    locations === undefined &&
    Array.isArray(tracked.data.locations) &&
    tracked.data.locations.length > 0
      ? (tracked.data.locations as ReadonlyArray<EffectAcpSchema.ToolCallLocation>)
      : undefined;
  // The MCP marker lives on the tracked call; without it a direct MCP call would look native.
  const trackedMeta = asPlainRecord(tracked.data.meta ?? tracked.data._meta);
  const sentMeta = params.toolCall._meta;
  const sentNoMeta = sentMeta === undefined || sentMeta === null || isEmptyPlainRecord(sentMeta);
  const inheritMeta =
    !sentNoMeta || trackedMeta === undefined
      ? undefined
      : isJsonRecord(trackedMeta)
        ? trackedMeta
        : { is_mcp_tool_call: trackedMeta.is_mcp_tool_call === true };
  return {
    ...params,
    toolCall: {
      ...params.toolCall,
      ...(inheritMeta !== undefined ? { _meta: inheritMeta } : {}),
      ...(inheritTitle ? { title: trackedTitle } : {}),
      ...(inheritKind !== undefined ? { kind: inheritKind } : {}),
      ...(inheritRawInput ? { rawInput: tracked.data.rawInput } : {}),
      ...(inheritLocations !== undefined ? { locations: inheritLocations } : {}),
    },
  };
}

const ANTIGRAVITY_EXTRA_PATH_KEYS = [
  "TargetFile",
  "target_file",
  "Path",
  "AbsolutePath",
  "absolute_path",
  "FilePath",
  "DirectoryPath",
  "directory_path",
  "SearchPath",
  "SearchDirectory",
  "search_path",
  "search_directory",
  "NewPath",
  "OldPath",
  "DestinationPath",
  "SourcePath",
] as const;

const ANTIGRAVITY_SEARCH_QUERY_KEYS = ["Query", "Pattern", "query", "pattern"] as const;
const ANTIGRAVITY_SEARCH_PATH_KEYS = [
  "SearchPath",
  "SearchDirectory",
  "search_path",
  "search_directory",
  "DirectoryPath",
  "directory_path",
  "path",
  "Path",
] as const;
const ANTIGRAVITY_URL_KEYS = ["Url", "url", "uri", "URI"] as const;
// run_command input fields that never change what runs or where; any other field makes a command unkeyable.
const ANTIGRAVITY_KEYABLE_COMMAND_INPUT_KEYS = new Set([
  "CommandLine",
  "Cwd",
  "WaitMsBeforeAsync",
  "BypassSandbox",
  "toolSummary",
]);
const ANTIGRAVITY_PROXY_MCP_RAW_INPUT_KEYS = new Set([
  "ServerName",
  "ToolName",
  "Arguments",
  "toolSummary",
]);

const ANTIGRAVITY_OPAQUE_ID_TITLE =
  /^(?:(?=[a-f0-9]*\d)[a-f0-9]{8,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?:call|fc|toolu|interaction)_[A-Za-z0-9_-]+|trajectory:\d+)$/i;

const ANTIGRAVITY_GENERIC_APPROVAL_TITLES = new Set([
  "tool call",
  "run command",
  "run command?",
  "run_command",
  "run run_command",
  "run run_command?",
  "running run_command",
  "command",
  "terminal",
  "edit",
  "changed files",
  "read file",
]);

const ANTIGRAVITY_EDIT_TOOL_NAMES = new Set([
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "write_file",
  "write_to_file",
  "create_file",
  "client_edit_file",
]);
const ANTIGRAVITY_WRITE_TOOL_NAMES = new Set(["write_file", "write_to_file", "create_file"]);
const ANTIGRAVITY_DELETE_TOOL_NAMES = new Set(["delete_file", "remove_file"]);
const ANTIGRAVITY_MOVE_TOOL_NAMES = new Set(["move_file", "rename_file"]);
const ANTIGRAVITY_READ_TOOL_NAMES = new Set([
  "read_file",
  "view_file",
  "client_view_file",
  "list_dir",
  "view_file_outline",
  "view_code_item",
]);
const ANTIGRAVITY_SEARCH_TOOL_NAMES = new Set(["grep_search", "find_by_name"]);
const ANTIGRAVITY_WEB_SEARCH_TOOL_NAMES = new Set(["search_web", "web_search"]);
const ANTIGRAVITY_FETCH_TOOL_NAMES = new Set(["read_url_content", "fetch_url", "web_fetch"]);

const ANTIGRAVITY_T3_MCP_APPROVAL_TITLE = /^Run(?:ning)? mcp_t3-code_(?<tool>[A-Za-z0-9_.-]+)\??$/;
const ANTIGRAVITY_NAMED_MCP_APPROVAL_TITLE =
  /^Run(?:ning)? mcp_(?<server>[^_\s?]+)_(?<tool>[^\s?]+)\??$/;
const ANTIGRAVITY_DOUBLE_UNDERSCORE_MCP_TITLE = /^mcp__(?<server>[^_\s]+)__(?<tool>[^\s?]+)\??$/i;
const ANTIGRAVITY_PROXIED_MCP_APPROVAL_TITLE = /^MCP Tool (?<tool>[A-Za-z0-9_.-]+)\??$/;
const ANTIGRAVITY_NATIVE_TOOL_TITLE = /^Run(?:ning)? (?<tool>[A-Za-z0-9_.-]+)\??$/;

function asPlainRecord(value: unknown): Record<string, unknown> | undefined {
  return Predicate.isObject(value) && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function firstNonEmptyString(
  record: Record<string, unknown> | undefined,
  keys: ReadonlyArray<string>,
): string | undefined {
  if (record === undefined) return undefined;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function isOpaqueAntigravityToolTitle(title: string | undefined, toolCallId: string): boolean {
  const trimmed = title?.trim() ?? "";
  if (trimmed.length === 0) return true;
  if (trimmed === toolCallId.trim()) return true;
  if (ANTIGRAVITY_GENERIC_APPROVAL_TITLES.has(trimmed.toLowerCase())) return true;
  return ANTIGRAVITY_OPAQUE_ID_TITLE.test(trimmed);
}

function normalizedAntigravityNativeToolName(title: string | undefined): string | undefined {
  const trimmed = title?.trim() ?? "";
  if (!trimmed) return undefined;
  const fromPrefix = ANTIGRAVITY_NATIVE_TOOL_TITLE.exec(trimmed)?.groups?.tool;
  if (fromPrefix !== undefined) return fromPrefix.toLowerCase();
  return /^[a-z][a-z0-9_]*$/.test(trimmed) ? trimmed : undefined;
}

interface AntigravityMcpApprovalInfo {
  readonly server: string | undefined;
  readonly tool: string;
  readonly args: Record<string, unknown> | undefined;
}

function unwrapAntigravityT3ProxyMcp(
  server: string,
  tool: string,
  args: Record<string, unknown> | undefined,
): AntigravityMcpApprovalInfo {
  if (server !== "t3-code" || tool !== "tool_call") {
    return { server, tool, args };
  }
  const target = typeof args?.name === "string" ? args.name.trim() : "";
  if (target.length === 0 || target === "tool_call" || target === "tool_search") {
    return { server, tool, args };
  }
  return {
    server: "t3-code",
    tool: target,
    args: asPlainRecord(args?.arguments),
  };
}

function isAntigravityProxyMcpRawInput(
  rawInput: Record<string, unknown> | undefined,
): rawInput is Record<string, unknown> & {
  readonly ServerName: string;
  readonly ToolName: string;
} {
  if (rawInput === undefined) return false;
  if (typeof rawInput.ServerName !== "string" || rawInput.ServerName.trim().length === 0) {
    return false;
  }
  if (typeof rawInput.ToolName !== "string" || rawInput.ToolName.trim().length === 0) {
    return false;
  }
  if (rawInput.Arguments !== undefined && asPlainRecord(rawInput.Arguments) === undefined) {
    return false;
  }
  return Object.keys(rawInput).every((key) => ANTIGRAVITY_PROXY_MCP_RAW_INPUT_KEYS.has(key));
}

function extractAntigravityMcpApproval(
  request: EffectAcpSchema.RequestPermissionRequest,
): AntigravityMcpApprovalInfo | undefined {
  const rawInput = asPlainRecord(request.toolCall.rawInput);
  const title = request.toolCall.title?.trim() ?? "";
  const meta = asPlainRecord((request.toolCall as { readonly _meta?: unknown })._meta);
  const t3TitleTool = ANTIGRAVITY_T3_MCP_APPROVAL_TITLE.exec(title)?.groups?.tool;
  const namedTitleMatch =
    ANTIGRAVITY_NAMED_MCP_APPROVAL_TITLE.exec(title) ??
    ANTIGRAVITY_DOUBLE_UNDERSCORE_MCP_TITLE.exec(title);
  const titleServer = t3TitleTool !== undefined ? "t3-code" : namedTitleMatch?.groups?.server;
  const titleTool = t3TitleTool ?? namedTitleMatch?.groups?.tool;
  const proxiedTitleTool = ANTIGRAVITY_PROXIED_MCP_APPROVAL_TITLE.exec(title)?.groups?.tool;
  const nativeTitleTool = normalizedAntigravityNativeToolName(title);

  let proxy: { readonly server: string; readonly tool: string; readonly args: unknown } | undefined;
  if (
    meta?.is_mcp_tool_call === true &&
    rawInput !== undefined &&
    typeof rawInput.server === "string" &&
    rawInput.server.trim().length > 0 &&
    typeof rawInput.tool === "string" &&
    rawInput.tool.trim().length > 0 &&
    (rawInput.arguments === undefined || asPlainRecord(rawInput.arguments) !== undefined) &&
    Object.keys(rawInput).every(
      (key) => key === "server" || key === "tool" || key === "arguments" || key === "toolSummary",
    )
  ) {
    proxy = {
      server: rawInput.server.trim(),
      tool: rawInput.tool.trim(),
      args: rawInput.arguments,
    };
  } else if (isAntigravityProxyMcpRawInput(rawInput)) {
    proxy = {
      server: rawInput.ServerName.trim(),
      tool: rawInput.ToolName.trim(),
      args: rawInput.Arguments,
    };
  }
  if (proxy !== undefined) {
    return unwrapAntigravityT3ProxyMcp(proxy.server, proxy.tool, asPlainRecord(proxy.args));
  }
  if (titleServer !== undefined && titleTool !== undefined) {
    return unwrapAntigravityT3ProxyMcp(titleServer, titleTool, rawInput);
  }
  if (proxiedTitleTool !== undefined) {
    return { server: undefined, tool: proxiedTitleTool, args: rawInput };
  }
  if (meta?.is_mcp_tool_call === true || nativeTitleTool === "call_mcp_tool") {
    const fallbackTool = nativeTitleTool ?? title;
    return fallbackTool ? { server: undefined, tool: fallbackTool, args: rawInput } : undefined;
  }
  return undefined;
}

function normalizeApprovalCommandValue(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim().length > 0) return value;
  if (!Array.isArray(value)) return undefined;
  const parts: string[] = [];
  for (const entry of value) {
    if (typeof entry === "string" && entry.trim().length > 0) parts.push(entry);
  }
  return parts.length > 0 ? parts.join(" ") : undefined;
}

function extractAntigravityApprovalCommand(
  request: EffectAcpSchema.RequestPermissionRequest,
): string | undefined {
  const rawInput = asPlainRecord(request.toolCall.rawInput);
  if (rawInput !== undefined) {
    for (const key of ["CommandLine", "command_line", "commandLine", "command"] as const) {
      const command = normalizeApprovalCommandValue(rawInput[key]);
      if (command !== undefined) return command;
    }
    const executable = typeof rawInput.executable === "string" ? rawInput.executable.trim() : "";
    const args = normalizeApprovalCommandValue(rawInput.args);
    if (executable) return args ? `${executable} ${args}` : executable;
  }
  if (request.toolCall.kind === "execute" && typeof request.toolCall.title === "string") {
    const backtick = /`([^`]+)`/.exec(request.toolCall.title)?.[1];
    if (backtick?.trim()) return backtick;
  }
  return undefined;
}

// Titles agy gives its own run_command tool call; agy 1.5 titles it with the command line itself.
const ANTIGRAVITY_RUN_COMMAND_TITLES = new Set([
  "run_command",
  "run command",
  "run command?",
  "run run_command",
  "run run_command?",
  "running run_command",
]);

function antigravityCommandApprovalKey(
  policy: AcpRuntimePolicy | undefined,
  rawInput: Record<string, unknown> | undefined,
): string | undefined {
  if (rawInput === undefined) return undefined;
  if (!Object.keys(rawInput).every((key) => ANTIGRAVITY_KEYABLE_COMMAND_INPUT_KEYS.has(key))) {
    return undefined;
  }
  if (rawInput.BypassSandbox !== undefined && rawInput.BypassSandbox !== false) return undefined;
  const command = rawInput.CommandLine;
  const cwd = rawInput.Cwd === undefined ? policy?.cwd : rawInput.Cwd;
  const usable = (value: unknown): value is string =>
    typeof value === "string" && value.trim().length > 0 && value.length <= TOOL_TEXT_LIMIT;
  // Remembered verbatim only: no trimming, prefix, or subcommand matching.
  return usable(command) && usable(cwd)
    ? `cmd-exact:${JSON.stringify([cwd, command, rawInput.BypassSandbox ?? false])}`
    : undefined;
}

function canonicalApprovalJson(value: unknown): string | undefined {
  try {
    return JSON.stringify(value, (_key, entry: unknown) =>
      Predicate.isObject(entry) && !Array.isArray(entry)
        ? Object.fromEntries(
            Object.entries(entry).toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
          )
        : entry,
    );
  } catch {
    return undefined;
  }
}

function sameApprovalInput(a: unknown, b: unknown): boolean {
  const left = canonicalApprovalJson(a);
  return left !== undefined && left === canonicalApprovalJson(b);
}

interface AntigravityFileOperation {
  readonly category: "mutation" | "read" | "search" | "web-search" | "fetch";
  readonly kind: "edit" | "delete" | "move" | "read" | "search" | "fetch";
  readonly verb: string;
}

function detectAntigravityFileOperation(
  request: EffectAcpSchema.RequestPermissionRequest,
): AntigravityFileOperation | undefined {
  const kind = request.toolCall.kind ?? undefined;
  const toolName = normalizedAntigravityNativeToolName(request.toolCall.title ?? undefined);
  const rawInput = asPlainRecord(request.toolCall.rawInput);
  const hasDiffContent =
    Array.isArray(request.toolCall.content) &&
    request.toolCall.content.some((entry) => entry.type === "diff");
  const hasEditInput =
    rawInput !== undefined &&
    ("TargetFile" in rawInput ||
      "ReplacementContent" in rawInput ||
      "ReplacementChunks" in rawInput ||
      "CodeContent" in rawInput ||
      "old_str" in rawInput ||
      "new_str" in rawInput);

  if (
    kind === "delete" ||
    (toolName !== undefined && ANTIGRAVITY_DELETE_TOOL_NAMES.has(toolName))
  ) {
    return { category: "mutation", kind: "delete", verb: "Delete" };
  }
  if (kind === "move" || (toolName !== undefined && ANTIGRAVITY_MOVE_TOOL_NAMES.has(toolName))) {
    return { category: "mutation", kind: "move", verb: "Move" };
  }
  if (
    kind === "edit" ||
    hasDiffContent ||
    hasEditInput ||
    (toolName !== undefined && ANTIGRAVITY_EDIT_TOOL_NAMES.has(toolName))
  ) {
    const verb =
      toolName !== undefined && ANTIGRAVITY_WRITE_TOOL_NAMES.has(toolName) ? "Write" : "Edit";
    return { category: "mutation", kind: "edit", verb };
  }
  if (
    kind === "fetch" ||
    (toolName !== undefined && ANTIGRAVITY_FETCH_TOOL_NAMES.has(toolName)) ||
    firstNonEmptyString(rawInput, ANTIGRAVITY_URL_KEYS) !== undefined
  ) {
    return { category: "fetch", kind: "fetch", verb: "Fetch" };
  }
  if (toolName !== undefined && ANTIGRAVITY_WEB_SEARCH_TOOL_NAMES.has(toolName)) {
    return { category: "web-search", kind: "search", verb: "Search" };
  }
  if (
    kind === "search" ||
    (toolName !== undefined && ANTIGRAVITY_SEARCH_TOOL_NAMES.has(toolName))
  ) {
    return { category: "search", kind: "search", verb: "Search" };
  }
  if (kind === "read" || (toolName !== undefined && ANTIGRAVITY_READ_TOOL_NAMES.has(toolName))) {
    return {
      category: "read",
      kind: "read",
      verb: toolName === "list_dir" ? "List" : "Read",
    };
  }
  return undefined;
}

function formatCompactApprovalJson(
  record: Record<string, unknown> | undefined,
): string | undefined {
  if (record === undefined) return undefined;
  const keys = Object.keys(record);
  if (keys.length === 0) return undefined;
  try {
    const text = JSON.stringify(sanitizeAntigravityToolPayload(record));
    if (!text || text === "{}") return undefined;
    return boundQuestionText(text, APPROVAL_JSON_PREVIEW_LIMIT);
  } catch {
    return undefined;
  }
}

function collectAntigravityDisplayPaths(
  request: EffectAcpSchema.RequestPermissionRequest,
): ReadonlyArray<string> {
  const paths = new Set<string>();
  const add = (value: unknown) => {
    if (typeof value === "string" && value.trim().length > 0) {
      paths.add(value.trim());
    }
  };
  for (const location of request.toolCall.locations ?? []) {
    add(location.path);
  }
  for (const entry of request.toolCall.content ?? []) {
    if (entry.type !== "diff") continue;
    if ("path" in entry) add(entry.path);
    if ("changes" in entry && Array.isArray(entry.changes)) {
      for (const change of entry.changes) {
        const record = asPlainRecord(change);
        add(record?.oldPath);
        add(record?.path);
      }
    }
  }
  const rawInput = asPlainRecord(request.toolCall.rawInput);
  if (rawInput !== undefined) {
    for (const key of [...ACP_RAW_INPUT_PATH_KEYS, ...ANTIGRAVITY_EXTRA_PATH_KEYS]) {
      add(rawInput[key]);
    }
  }
  return [...paths];
}

function formatApprovalPathList(paths: ReadonlyArray<string>): string {
  const shown = paths.slice(0, 3).join(", ");
  return paths.length > 3 ? `${shown} (+${paths.length - 3} more)` : shown;
}

export function parseAntigravityPermissionRequest(
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionRequest {
  const base = parsePermissionRequest(request);
  const rawInput = asPlainRecord(request.toolCall.rawInput);
  const sentTitle = request.toolCall.title ?? undefined;
  const toolCallId = request.toolCall.toolCallId;

  const mcp = extractAntigravityMcpApproval(request);
  if (mcp !== undefined) {
    const header = mcp.server ? `MCP: ${mcp.server} / ${mcp.tool}` : `MCP: ${mcp.tool}`;
    const argsPreview = formatCompactApprovalJson(mcp.args);
    return {
      ...base,
      kind: "permission",
      detail: argsPreview ? `${header}\n${argsPreview}` : header,
    };
  }

  const command = extractAntigravityApprovalCommand(request);
  if (command !== undefined) {
    return {
      ...base,
      kind: "execute",
      detail: boundCommandLine(command),
    };
  }

  const fileOp = detectAntigravityFileOperation(request);
  if (fileOp !== undefined) {
    if (fileOp.category === "fetch") {
      const url = firstNonEmptyString(rawInput, ANTIGRAVITY_URL_KEYS);
      if (url !== undefined) {
        return { ...base, kind: "fetch", detail: `${fileOp.verb} ${boundText(url)}` };
      }
    } else if (fileOp.category === "search" || fileOp.category === "web-search") {
      const query = firstNonEmptyString(rawInput, ANTIGRAVITY_SEARCH_QUERY_KEYS);
      const target =
        fileOp.category === "web-search"
          ? undefined
          : firstNonEmptyString(rawInput, ANTIGRAVITY_SEARCH_PATH_KEYS);
      if (query !== undefined && target !== undefined) {
        return { ...base, kind: "search", detail: boundText(`Search "${query}" in ${target}`) };
      }
      if (query !== undefined) {
        return { ...base, kind: "search", detail: boundText(`Search "${query}"`) };
      }
      if (target !== undefined) {
        return { ...base, kind: "search", detail: boundText(`Search in ${target}`) };
      }
    } else {
      const paths = collectAntigravityDisplayPaths(request);
      if (paths.length > 0) {
        return {
          ...base,
          kind: fileOp.kind,
          detail: boundText(`${fileOp.verb} ${formatApprovalPathList(paths)}`),
        };
      }
    }
  }

  if (!isOpaqueAntigravityToolTitle(sentTitle, toolCallId) && sentTitle !== undefined) {
    const argsPreview = formatCompactApprovalJson(rawInput);
    return {
      ...base,
      detail: argsPreview ? `${sentTitle.trim()}\n${argsPreview}` : sentTitle,
    };
  }

  const toolSummary =
    typeof rawInput?.toolSummary === "string" && rawInput.toolSummary.trim().length > 0
      ? rawInput.toolSummary.trim()
      : undefined;
  const remainingInput = rawInput === undefined ? undefined : omitToolSummary(rawInput);
  const argsPreview = formatCompactApprovalJson(remainingInput);
  if (toolSummary !== undefined) {
    return {
      ...base,
      detail: argsPreview ? `${toolSummary}\n${argsPreview}` : toolSummary,
    };
  }
  if (argsPreview !== undefined) {
    return {
      ...base,
      detail: `Tool request\n${argsPreview}`,
    };
  }
  const contentText = request.toolCall.content
    ?.flatMap((entry) =>
      entry.type === "content" && entry.content.type === "text" && entry.content.text.trim()
        ? [entry.content.text.trim()]
        : [],
    )
    .join("\n");
  if (contentText) {
    return { ...base, detail: boundText(contentText) };
  }
  if (base.detail === undefined || base.detail.trim() === toolCallId.trim()) {
    return { ...base, detail: `Tool request (${toolCallId})` };
  }
  return base;
}

// Hex or UUID ids cannot name a tool, so agy's opaque request titles of that form are harmless.
const ANTIGRAVITY_HEX_ID_TITLE =
  /^(?:(?=[a-f0-9]*\d)[a-f0-9]{8,64}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

const isRunCommandTitle = (title: string, command: unknown) =>
  title === command || ANTIGRAVITY_RUN_COMMAND_TITLES.has(title.trim().toLowerCase());

/**
 * Only agy's native run_command is remembered, by exact `[cwd, CommandLine, BypassSandbox]`.
 * It reads only what agy sent: the native request and the raw frames of its tool call. The
 * display copy (second argument) and the merged tracked state are never read.
 */
export function antigravityThreadApprovalKey(
  policy: AcpRuntimePolicy | undefined,
  _displayRequest: EffectAcpSchema.RequestPermissionRequest,
  context?: AntigravityApprovalKeyContext,
): string | undefined {
  if (context === undefined || context.hasUnreadToolUpdates === true) return undefined;
  const request = context.nativeRequest;
  if (isAntigravityUserInputRequest(request)) return undefined;
  const { toolCallId, kind, title, rawInput, _meta, name, status } = request.toolCall;
  if (toolCallId.trim().length === 0 || request._meta !== undefined) return undefined;
  const frame = context.toolCallFrames?.lookup(request.sessionId, toolCallId);
  if (
    frame === undefined ||
    (kind !== undefined && kind !== "execute") ||
    _meta !== undefined ||
    !isPlainRunCommandName(name) ||
    !isPlainOpenStatus(status)
  ) {
    return undefined;
  }
  // Deep equality with what agy announced: an omitted Cwd matches only an omitted Cwd.
  const input = asPlainRecord(rawInput);
  if (input === undefined || !sameApprovalInput(input, frame.rawInput)) return undefined;
  if (
    title !== undefined &&
    (typeof title !== "string" ||
      (title !== toolCallId &&
        !isRunCommandTitle(title, input.CommandLine) &&
        !ANTIGRAVITY_HEX_ID_TITLE.test(title)))
  ) {
    return undefined;
  }
  for (const announced of frame.titles) {
    if (!isRunCommandTitle(announced, input.CommandLine)) return undefined;
  }
  return antigravityCommandApprovalKey(policy, input);
}

function copyBoundedText(text: string): string {
  return Buffer.from(text, "utf16le").toString("utf16le");
}

function boundQuestionText(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const prefix = text.slice(0, limit - 3).replace(/[\uD800-\uDBFF]$/u, "");
  return copyBoundedText(`${prefix}...`);
}

function questionLabel(option: EffectAcpSchema.PermissionOption): string {
  return boundQuestionText(option.name.trim() || option.optionId, QUESTION_LABEL_LIMIT);
}

export function extractAntigravityUserInputQuestion(
  request: EffectAcpSchema.RequestPermissionRequest,
): UserInputQuestion | undefined {
  if (!isAntigravityUserInputRequest(request) || request.options.length === 0) {
    return undefined;
  }
  const ids = new Set<string>();
  for (const option of request.options) {
    if (!option.optionId.trim() || ids.has(option.optionId)) {
      return undefined;
    }
    ids.add(option.optionId);
  }
  const question = request.toolCall.title?.trim() || "Choose an option.";
  return {
    id: request.toolCall.toolCallId,
    header: "Question",
    question: boundQuestionText(question, TOOL_TEXT_LIMIT),
    multiSelect: false,
    allowCustomAnswer: false,
    options: request.options.map((option) => ({
      value: option.optionId,
      label: questionLabel(option),
      description: questionLabel(option),
    })),
  };
}

const isAskQuestionForm = Schema.is(
  Schema.Struct({ properties: Schema.Record(Schema.String, Schema.Unknown) }),
);
const isAskQuestionField = Schema.is(
  Schema.Struct({ title: Schema.String, description: Schema.optional(Schema.String) }),
);
const isOtherField = Schema.is(
  Schema.Struct({ type: Schema.Literal("string"), title: Schema.Literal("Other") }),
);
const ASK_QUESTION_ID = /^q\d+$/;
// An invisible separator no keyboard types: agy numbers its choices "1", "2", …, which a user
// can type as the "Other" answer, so choices with that field are offered under marked values.
const CHOICE_MARK = "\u2063";

/**
 * agy's ask_question sends each question as choice `qN` with an "Other" text field `qN_other`,
 * the question in the field's title, keys in lexical order (q1, q10, q2), and a count in the
 * message.
 */
export const extractAntigravityElicitationForm: NonNullable<
  AcpAdapterV2Flavor["extractElicitationForm"]
> = (request) => {
  if (request.mode !== "form" || !isAskQuestionForm(request.requestedSchema)) return undefined;
  const form = parseElicitationForm(request.requestedSchema, request.message);
  if (form === undefined) return undefined;
  const { properties } = request.requestedSchema;
  const asked = new Set(form.questions.map((question) => question.id));
  // Choices that take typed text as `qN_other`. The shared parser folds a single choice's
  // field; a multi-select's is folded here.
  const withOther = new Map(
    form.questions.flatMap((question) => {
      const otherId = `${question.id}_other`;
      if (
        question.options.length === 0 ||
        !isOtherField(properties[otherId]) ||
        (!question.multiSelect && asked.has(otherId))
      ) {
        return [];
      }
      const agyValues = new Map<unknown, string>();
      const options = question.options.map((option) => {
        const agyValue = option.value ?? option.label;
        const value = `${CHOICE_MARK}${agyValue}: ${option.label}`;
        agyValues.set(value, agyValue);
        return { ...option, value };
      });
      return [[question.id, { multiSelect: question.multiSelect, options, agyValues }] as const];
    }),
  );
  const folded = new Set([...withOther.keys()].map((id) => `${id}_other`));
  const visible = form.questions.filter((question) => !folded.has(question.id));
  const ordered = visible.every((question) => ASK_QUESTION_ID.test(question.id))
    ? visible.toSorted((left, right) => Number(left.id.slice(1)) - Number(right.id.slice(1)))
    : visible;
  const questions = ordered.map((parsed, index) => {
    const choice = withOther.get(parsed.id);
    const question =
      choice === undefined
        ? parsed
        : {
            ...parsed,
            options: choice.options,
            ...(choice.multiSelect ? { allowCustomAnswer: true } : {}),
          };
    const field = properties[question.id];
    if (!isAskQuestionField(field) || field.description?.trim() || !field.title.trim()) {
      return question;
    }
    return { ...question, header: `Question ${index + 1}`, question: field.title.trim() };
  });
  return {
    questions,
    respond: (answers, freeformAnswers) => {
      const selections: Record<string, unknown> = { ...answers };
      const others: Record<string, string> = {};
      for (const [id, { multiSelect, agyValues }] of withOther) {
        const answer = answers[id];
        const entries = userInputAnswerEntries(answers, freeformAnswers, id);
        // A client that says what it typed is believed over the mark: text pasted from the answer
        // history carries marks and stays text. Older clients get the mark as the only signal.
        const selected = entries.flatMap((entry) =>
          entry.typed === true ? [] : (agyValues.get(entry.value) ?? []),
        );
        // Typed text and attachment references (appended to the answer) go to `qN_other`.
        const typed = entries.filter(
          (entry) => entry.typed === true || !agyValues.has(entry.value),
        );
        if (typed.length > 0) {
          others[`${id}_other`] = typed
            .map((entry) =>
              entry.typed === true
                ? String(entry.value)
                : String(entry.value).replaceAll(CHOICE_MARK, ""),
            )
            .join("\n");
        }
        // An empty list is an explicit "none"; a list of only typed text selects nothing.
        selections[id] = !multiSelect
          ? selected[0]
          : selected.length > 0 || (Array.isArray(answer) && typed.length === 0)
            ? selected
            : undefined;
      }
      const content = form.content(selections);
      return content === undefined
        ? { action: "cancel" }
        : { action: "accept", content: { ...content, ...others } };
    },
  };
};

export function makeAntigravityUserInputResponse(
  request: EffectAcpSchema.RequestPermissionRequest,
  answers: ProviderUserInputAnswers,
): EffectAcpSchema.RequestPermissionResponse | undefined {
  if (extractAntigravityUserInputQuestion(request) === undefined) {
    return undefined;
  }
  const answer = Option.getOrUndefined(decodeSingleAnswer(answers[request.toolCall.toolCallId]));
  const value = typeof answer === "string" ? answer : answer?.[0];
  if (value === undefined) {
    return undefined;
  }
  const exact = request.options.find((option) => option.optionId === value);
  if (exact) {
    return { outcome: { outcome: "selected", optionId: exact.optionId } };
  }
  const matchingLabels = request.options.filter((option) => questionLabel(option) === value);
  const option = matchingLabels.length === 1 ? matchingLabels[0] : undefined;
  return option ? { outcome: { outcome: "selected", optionId: option.optionId } } : undefined;
}

function boundText(text: string, limit = TOOL_TEXT_LIMIT): string {
  return text.length <= limit
    ? text
    : copyBoundedText(`${TOOL_TEXT_TRUNCATED}${text.slice(-limit)}`);
}

function boundCommandText(text: string, limit = TOOL_TEXT_LIMIT): string {
  if (
    text.length <= limit ||
    (text.length <= limit + TOOL_TEXT_TRUNCATED.length && text.startsWith(TOOL_TEXT_TRUNCATED))
  ) {
    return text;
  }
  const tail = text.slice(-limit).replace(/^[\uDC00-\uDFFF]/u, "");
  return copyBoundedText(`${TOOL_TEXT_TRUNCATED}${tail}`);
}

// A command line's program and target are at its start, so it keeps its head.
function boundCommandLine(text: string, limit = TOOL_TEXT_LIMIT): string {
  if (
    text.length <= limit ||
    (text.length <= limit + COMMAND_LINE_TRUNCATED.length && text.endsWith(COMMAND_LINE_TRUNCATED))
  ) {
    return text;
  }
  const head = text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, "");
  return copyBoundedText(`${head}${COMMAND_LINE_TRUNCATED}`);
}

const COMMAND_LINE_FIELDS = new Set(["CommandLine", "command_line", "commandLine", "command"]);

const COMMAND_TEXT_FIELDS = new Set([
  "aggregatedOutput",
  "combinedOutput",
  "combined_output",
  "output",
  "text",
]);

/** Keeps the tail of long tool text, as every bounded tool payload does. */
export { boundText as boundAntigravityToolText };

/** True when bounding cut some of this text. */
export const isCutAntigravityToolText = (text: string) => text.includes(TOOL_TEXT_TRUNCATED);

interface ToolPayloadBudget {
  nodes: number;
  text: number;
  images: number;
}

const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;

const isKeptImageData = (value: unknown): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH &&
  value.length % 4 === 0 &&
  BASE64_PATTERN.test(value);

function sanitizeToolValue(
  value: unknown,
  budget: ToolPayloadBudget,
  depth: number,
  field?: string,
): unknown {
  if (depth > 12 || budget.nodes-- <= 0) {
    return undefined;
  }
  if (typeof value === "string") {
    if (/^data:image\//i.test(value) || budget.text <= 0) {
      return undefined;
    }
    const bound =
      field === undefined
        ? boundText
        : COMMAND_LINE_FIELDS.has(field)
          ? boundCommandLine
          : COMMAND_TEXT_FIELDS.has(field)
            ? boundCommandText
            : boundText;
    const text = bound(value, Math.min(TOOL_TEXT_LIMIT, budget.text));
    budget.text -= text.length;
    return text;
  }
  if (Array.isArray(value)) {
    const result: unknown[] = [];
    for (const entry of value) {
      if (budget.nodes <= 0) break;
      const sanitized = sanitizeToolValue(entry, budget, depth + 1);
      if (sanitized !== undefined) result.push(sanitized);
    }
    return result;
  }
  if (!Predicate.isObject(value)) {
    return value;
  }
  const entries: Array<readonly [string, unknown]> = [];
  for (const [key, entry] of Object.entries(value)) {
    if (budget.nodes <= 0) break;
    // Screenshot tools return their result as image bytes; keep them outside the text budget.
    if (value.type === "image" && key === "data" && budget.images > 0 && isKeptImageData(entry)) {
      budget.images -= 1;
      entries.push([key, entry]);
      continue;
    }
    if (
      (value.type === "image" && (key === "data" || key === "blob")) ||
      (key === "blob" &&
        typeof value.mimeType === "string" &&
        value.mimeType.startsWith("image/")) ||
      ((key === "formatted_output" || key === "formattedOutput") &&
        (entry === value.combinedOutput || entry === value.combined_output))
    ) {
      continue;
    }
    const sanitized = sanitizeToolValue(entry, budget, depth + 1, key);
    if (sanitized !== undefined) entries.push([key, sanitized]);
  }
  return Object.fromEntries(entries);
}

export function sanitizeAntigravityToolPayload(payload: unknown): unknown {
  return sanitizeToolValue(
    payload,
    { nodes: 512, text: 64_000, images: MAX_TOOL_OUTPUT_IMAGES },
    0,
  );
}
const isJsonRecord = Schema.is(Schema.Record(Schema.String, Schema.Json));

const ANTIGRAVITY_CLIENT_READ_TITLES = new Set([
  "Running client_view_file",
  "Run client_view_file?",
]);

function antigravityClientReadPath(update: {
  readonly title?: string | null;
  readonly locations?: ReadonlyArray<{ readonly path: string }> | null;
  readonly rawInput?: unknown;
}): string | undefined {
  if (!update.title || !ANTIGRAVITY_CLIENT_READ_TITLES.has(update.title)) return undefined;
  const target =
    update.locations?.[0]?.path ??
    (Predicate.isObject(update.rawInput) ? update.rawInput.absolute_path : undefined);
  return typeof target === "string" && target ? target : undefined;
}

/**
 * The agent never completes a subagent's `client_view_file` call, then fails every open call
 * with the next unrelated step error. Report reads T3 served as completed instead.
 */
export function makeAntigravityReadRepair() {
  type Outcome = "served" | "refused";
  const openReads = new Map<
    string,
    { readonly path: string; readonly sessionId: string; outcome?: Outcome }
  >();
  // The agent runs a client tool in a background task, so its request can precede the announcement.
  const earlyOutcomes: Array<{ readonly path: string; readonly outcome: Outcome }> = [];
  return {
    /** Earlier turns' rows are already settled, and their unanswered reads must not take credit. */
    reset: () => {
      openReads.clear();
      earlyOutcomes.length = 0;
    },
    /**
     * Each `fs/read_text_file` request answers the oldest open read of its path, in order.
     * Returns the call a served read completes, so T3 can report it without waiting.
     */
    attempted: (path: string, served: boolean) => {
      const outcome = served ? "served" : "refused";
      for (const [toolCallId, read] of openReads) {
        if (read.path !== path || read.outcome !== undefined) continue;
        read.outcome = outcome;
        return served ? { sessionId: read.sessionId, toolCallId } : undefined;
      }
      earlyOutcomes.push({ path, outcome });
      return undefined;
    },
    repair: (
      notification: EffectAcpSchema.SessionNotification,
    ): EffectAcpSchema.SessionNotification => {
      const update = notification.update;
      if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
        return notification;
      }
      const path = antigravityClientReadPath(update);
      if (path !== undefined && !openReads.has(update.toolCallId)) {
        const early = earlyOutcomes.findIndex((entry) => entry.path === path);
        const outcome = early === -1 ? undefined : earlyOutcomes.splice(early, 1)[0]?.outcome;
        const sessionId = notification.sessionId;
        openReads.set(
          update.toolCallId,
          outcome === undefined ? { path, sessionId } : { path, sessionId, outcome },
        );
      }
      const read = openReads.get(update.toolCallId);
      if (update.status === "pending" || update.status === "in_progress") {
        return read?.outcome === "served"
          ? { ...notification, update: { ...update, status: "completed" } }
          : notification;
      }
      if (update.status !== "completed" && update.status !== "failed") return notification;
      openReads.delete(update.toolCallId);
      if (update.status === "completed" || read?.outcome !== "served") return notification;
      const { rawOutput: _stepError, ...rest } = update;
      return { ...notification, update: { ...rest, status: "completed" } };
    },
  };
}

const omitToolSummary = (record: Record<string, unknown>): Record<string, unknown> => {
  if (!("toolSummary" in record)) return record;
  const { toolSummary: _toolSummary, ...rest } = record;
  return rest;
};

const stripProxyArgumentsToolSummary = (
  record: Record<string, unknown>,
): Record<string, unknown> => {
  let next = omitToolSummary(record);
  if (
    typeof next.name === "string" &&
    Predicate.isObject(next.arguments) &&
    !Array.isArray(next.arguments) &&
    "toolSummary" in next.arguments
  ) {
    next = {
      ...next,
      arguments: omitToolSummary(next.arguments as Record<string, unknown>),
    };
  }
  return next;
};

function stripAntigravityToolSummary(value: unknown): unknown {
  if (!Predicate.isObject(value) || Array.isArray(value)) return value;
  let next = stripProxyArgumentsToolSummary(value as Record<string, unknown>);
  if (Predicate.isObject(next.Arguments) && !Array.isArray(next.Arguments)) {
    const strippedArgs = stripProxyArgumentsToolSummary(next.Arguments as Record<string, unknown>);
    if (strippedArgs !== next.Arguments) {
      next = { ...next, Arguments: strippedArgs };
    }
  }
  return next;
}

/**
 * agy adds its own `toolSummary` to MCP call arguments. T3 records its MCP results under the
 * arguments it received, so the summary is dropped before the shared adapter matches them.
 * Untitled updates cannot be identified and are stripped too; titled non-T3 calls keep it.
 */
function withoutT3McpToolSummary(
  update: Extract<
    EffectAcpSchema.SessionNotification["update"],
    { readonly sessionUpdate: "tool_call" | "tool_call_update" }
  >,
): unknown {
  const rawInput = update.rawInput;
  if (!Predicate.isObject(rawInput) || Array.isArray(rawInput)) return rawInput;
  if (typeof update.title === "string") {
    const identity = extractMcpToolCallIdentity({
      toolCallId: update.toolCallId,
      title: update.title,
      data: {
        title: update.title,
        rawInput,
        ...(Predicate.isObject(update._meta) ? { meta: update._meta } : {}),
      },
    });
    if (
      identity === undefined ||
      resolveT3McpToolId(`${identity.server}.${identity.tool}`) === null
    ) {
      return rawInput;
    }
  }
  return stripAntigravityToolSummary(rawInput);
}

/** Stands in for a content entry the size limits removed or cut, so its paths read as unknown. */
const UNREAD_TOOL_CONTENT = { type: "_t3_unknown", originalType: "unread", raw: null } as const;

function namesSamePaths(
  sent: { readonly content: ReadonlyArray<unknown> },
  kept: { readonly content: ReadonlyArray<unknown> },
): boolean {
  const sentPaths = acpChangedPathsOfToolCall(sent);
  const keptPaths = acpChangedPathsOfToolCall(kept);
  if (sentPaths === "unknown" || keptPaths === "unknown") return sentPaths === keptPaths;
  return (
    sentPaths.length === keptPaths.length &&
    sentPaths.every((path, index) => path === keptPaths[index])
  );
}

/** The bounded raw input with each path the agent sent put back, or blanked when it is too long. */
function withSentRawInputPaths(sent: unknown, bounded: unknown): unknown {
  if (!Predicate.isObject(sent) || !Predicate.isObject(bounded)) return bounded;
  const paths: Record<string, string> = {};
  for (const key of ACP_RAW_INPUT_PATH_KEYS) {
    const path = sent[key];
    if (path === undefined || path === null || path === bounded[key]) continue;
    paths[key] = typeof path === "string" && path.length <= TOOL_TEXT_LIMIT ? path : "";
  }
  return { ...bounded, ...paths };
}

export function normalizeAntigravitySessionUpdate(
  notification: EffectAcpSchema.SessionNotification,
): EffectAcpSchema.SessionNotification {
  const update = notification.update;
  if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
    return notification;
  }
  const contentBudget = { nodes: 512, text: 32_000, images: MAX_TOOL_OUTPUT_IMAGES };
  const content = update.content?.flatMap((entry) => {
    const decoded = Option.getOrUndefined(
      decodeToolCallContent(sanitizeToolValue(entry, contentBudget, 0)),
    );
    // ACP v1 subagent `session` content has no compat shape; drop it as before v1.35.
    const kept = decoded === undefined || decoded.type === "session" ? [] : [decoded];
    // The size limits may drop an entry or cut its path; what is left is not the whole change.
    return namesSamePaths({ content: [entry] }, { content: kept })
      ? kept
      : [...kept, UNREAD_TOOL_CONTENT];
  });
  const meta = sanitizeAntigravityToolPayload(update._meta);
  return {
    ...notification,
    update: {
      ...update,
      ...(typeof update.title === "string" ? { title: boundText(update.title) } : {}),
      ...(update.rawInput !== undefined
        ? {
            rawInput: withSentRawInputPaths(
              update.rawInput,
              sanitizeAntigravityToolPayload(withoutT3McpToolSummary(update)),
            ),
          }
        : {}),
      ...(update.rawOutput !== undefined
        ? { rawOutput: sanitizeAntigravityToolPayload(update.rawOutput) }
        : {}),
      ...(update.content !== undefined ? { content: content ?? [] } : {}),
      ...(update._meta !== undefined ? { _meta: isJsonRecord(meta) ? meta : null } : {}),
    },
  };
}

function antigravityUpdateSteps(
  rawInput: unknown,
):
  | Extract<EffectAcpSchema.SessionUpdate, { readonly sessionUpdate: "plan" }>["entries"]
  | undefined {
  if (!Predicate.isObject(rawInput) || !Array.isArray(rawInput.steps)) return undefined;
  const steps: ReadonlyArray<unknown> = rawInput.steps;
  return steps.flatMap((step) =>
    Predicate.isObject(step) && typeof step.title === "string"
      ? [
          {
            content: step.title,
            priority: "medium",
            status:
              step.status === "done"
                ? "completed"
                : typeof step.status === "string"
                  ? step.status
                  : "pending",
          },
        ]
      : [],
  );
}

const isAntigravityConversationId = Schema.is(Schema.String.check(Schema.isUUID()));

/**
 * `agy acp` forwards concurrent child subagent tool calls onto the root session with
 * `toolCallId = "<childConversationId>:<toolCallId>"`. Returns the child conversation ID when
 * the prefix is a conversation UUID distinct from `sessionId` and followed by a non-empty call ID.
 */
export function antigravityChildToolSessionId(
  toolCallId: string,
  sessionId: string,
): string | undefined {
  const separator = toolCallId.indexOf(":");
  if (separator <= 0) return undefined;
  const suffix = toolCallId.slice(separator + 1);
  if (suffix.trim().length === 0) return undefined;
  const prefix = toolCallId.slice(0, separator);
  if (!isAntigravityConversationId(prefix)) return undefined;
  if (prefix.toLowerCase() === sessionId.trim().toLowerCase()) return undefined;
  return prefix;
}

/**
 * True when an ACP session update carries a forwarded child-conversation tool call
 * (`tool_call`, `tool_call_update`, or `tool_call_content_chunk`). The child's own transcript
 * projects its work into the subagent thread, so parent-stream delivery should ignore these.
 */
export function isAntigravityForwardedChildToolUpdate(
  notification: EffectAcpSchema.SessionNotification,
): boolean {
  const update = notification.update;
  if (
    update.sessionUpdate !== "tool_call" &&
    update.sessionUpdate !== "tool_call_update" &&
    update.sessionUpdate !== "tool_call_content_chunk"
  ) {
    return false;
  }
  return antigravityChildToolSessionId(update.toolCallId, notification.sessionId) !== undefined;
}

/**
 * agy reports its update_steps checklist only as tool calls, never as ACP `plan` updates. Each
 * call carrying steps becomes a plan update; its other updates name it by id only and are dropped.
 */
export function makeAntigravityUpdateStepsPlans() {
  const calls = new Set<string>();
  return (
    notification: EffectAcpSchema.SessionNotification,
  ): EffectAcpSchema.SessionNotification | undefined => {
    const update = notification.update;
    if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
      return notification;
    }
    if (isAntigravityForwardedChildToolUpdate(notification)) {
      return notification;
    }
    const key = `${notification.sessionId}\u0000${update.toolCallId}`;
    if (
      update.title === "Run update_steps" &&
      (update.kind === undefined || update.kind === null || update.kind === "other")
    ) {
      calls.add(key);
    }
    if (!calls.has(key)) return notification;
    if (update.status === "completed" || update.status === "failed") calls.delete(key);
    const entries = antigravityUpdateSteps(update.rawInput);
    return entries === undefined
      ? undefined
      : { ...notification, update: { sessionUpdate: "plan", entries } };
  };
}

function localImagePath(imagePath: string | undefined): string | undefined {
  if (!imagePath || imagePath.length > TOOL_TEXT_LIMIT) {
    return undefined;
  }
  const path = imagePath.trim();
  if (!isWorkspaceImagePreviewPath(path)) {
    return undefined;
  }
  if (/^file:\/\//i.test(path)) {
    try {
      const url = new URL(path);
      if (url.hostname && url.hostname !== "localhost") return undefined;
      const pathname = decodeURIComponent(url.pathname);
      return /^\/[a-z]:\//i.test(pathname) ? pathname.slice(1) : pathname;
    } catch {
      return undefined;
    }
  }
  return /^[a-z][a-z\d+.-]*:/i.test(path) && !/^[a-z]:[\\/]/i.test(path) ? undefined : path;
}

function hasTruncatedText(value: unknown): boolean {
  if (typeof value === "string") return value.startsWith(TOOL_TEXT_TRUNCATED);
  return Predicate.isObject(value) && Object.values(value).some(hasTruncatedText);
}

/** The ACP adapter renders a diff's `patch.text` ahead of its bare old/new snippets. */
function withAntigravityEditPatches(
  content: ReadonlyArray<unknown>,
  data: Record<string, unknown>,
  readPreEditFile: ((path: string) => string | undefined) | undefined,
) {
  return content.map((entry) => {
    if (!Predicate.isObject(entry) || entry.type !== "diff" || typeof entry.path !== "string")
      return entry;
    // Keep the first patch: once the edit runs, the file no longer holds the old text. A later
    // update's shared text budget can cut or drop it, and a cut patch would misplace the hunk.
    if (entry.patch !== undefined) {
      const patch: unknown = entry.patch;
      const cut =
        Predicate.isObject(patch) &&
        patch.format !== "omitted" &&
        (typeof patch.text !== "string" || patch.text.startsWith(TOOL_TEXT_TRUNCATED));
      return cut ? { ...entry, patch: { format: "omitted" } } : entry;
    }
    // Bounding keeps only the tail of long text, so a cut snippet cannot be located and a cut
    // old or new text would render the cut as file content.
    if ([data.rawInput, entry.oldText, entry.newText].some(hasTruncatedText))
      return { ...entry, patch: { format: "omitted" } };
    const text = antigravityEditPatch({
      path: entry.path,
      rawInput: data.rawInput,
      locations: data.locations,
      readPreEditFile,
    });
    // A truncated patch would no longer parse, and bare snippets would render at line 1.
    if (
      text === ANTIGRAVITY_EDIT_DIFF_OMITTED ||
      (text !== undefined && text.length > TOOL_TEXT_LIMIT)
    )
      return { ...entry, patch: { format: "omitted" } };
    if (text === undefined) return entry;
    return {
      ...entry,
      patch: isAntigravitySnippetPatch(text) ? { format: "snippet", text } : { text },
    };
  });
}

export function normalizeAntigravityToolCall(
  toolCall: AcpToolCallState,
  readPreEditFile?: (path: string) => string | undefined,
): AcpToolCallState {
  const input = Option.getOrUndefined(decodeNativeToolFields(toolCall.data.rawInput));
  const output = Option.getOrUndefined(decodeNativeToolFields(toolCall.data.rawOutput));
  const nativeCommand =
    input?.CommandLine ??
    input?.command_line ??
    input?.commandLine ??
    input?.command ??
    output?.commandLine ??
    output?.command_line ??
    toolCall.command;
  const command = nativeCommand?.trim() ? boundCommandLine(nativeCommand.trim()) : undefined;
  const nativeCwd =
    input?.Cwd ??
    input?.WorkingDirectory ??
    input?.working_dir ??
    input?.workingDir ??
    input?.cwd ??
    output?.workingDir ??
    output?.working_dir;
  const cwd = nativeCwd?.trim() ? boundText(nativeCwd.trim()) : undefined;
  const nativeOutput = output?.combinedOutput ?? output?.combined_output;
  const aggregatedOutput = nativeOutput === undefined ? undefined : boundCommandText(nativeOutput);
  const exitCode = output?.exitCode ?? output?.exit_code;
  const imagePath = localImagePath(output?.imagePath);
  const sanitizedData = sanitizeAntigravityToolPayload(toolCall.data);
  const data: Record<string, unknown> = Predicate.isObject(sanitizedData) ? sanitizedData : {};
  const kind = toolCall.kind ?? (command !== undefined ? "execute" : undefined);
  if (kind !== undefined) data.kind = kind;
  if (command !== undefined) data.command = command;
  if (cwd !== undefined) data.cwd = cwd;
  if (imagePath !== undefined) data.imagePath = imagePath;
  if (kind === "edit") {
    const failed = toolCall.status === "failed";
    // A failed edit changed nothing, and an omitted marker (possibly merged from an earlier
    // frame) would hide its error text.
    const content = (Array.isArray(data.content) ? data.content : []).filter(
      (entry) =>
        !failed ||
        !(
          Predicate.isObject(entry) &&
          Predicate.isObject(entry.patch) &&
          entry.patch.format === "omitted"
        ),
    );
    // Full-access edits report only a path; without a hunk the checkpoint diff is the review.
    data.content = content.some((entry) => Predicate.isObject(entry) && entry.type === "diff")
      ? withAntigravityEditPatches(
          content,
          data,
          toolCall.status === "pending" ? readPreEditFile : undefined,
        )
      : failed
        ? content
        : [...content, { type: "diff", patch: { format: "omitted" } }];
  }
  if (kind === "execute") {
    data.item = {
      ...(Predicate.isObject(data.item) ? data.item : {}),
      ...(command !== undefined ? { command } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(aggregatedOutput !== undefined ? { aggregatedOutput } : {}),
      ...(exitCode !== undefined ? { exitCode } : {}),
    };
  }
  // agy reports run_command as completed even when the shell exits non-zero.
  const status =
    kind === "execute" &&
    toolCall.status === "completed" &&
    exitCode !== undefined &&
    exitCode !== 0
      ? "failed"
      : toolCall.status;
  const normalized: AcpToolCallState = {
    ...toolCall,
    ...(status !== undefined ? { status } : {}),
    ...(kind !== undefined ? { kind } : {}),
    ...(command !== undefined ? { command } : {}),
    ...(toolCall.title !== undefined ? { title: boundText(toolCall.title) } : {}),
    ...(command !== undefined
      ? { detail: command }
      : toolCall.detail !== undefined
        ? { detail: boundText(toolCall.detail) }
        : {}),
    data,
  };
  return normalizeAntigravitySwarmToolPresentation(normalized);
}

const ANTIGRAVITY_SUBAGENT_TITLES = new Set([
  "Running start_subagent",
  "Run start_subagent?",
  "Running invoke_subagent",
  "Run invoke_subagent?",
  // agy 1.5 auto-approved calls.
  "Run invoke_subagent",
]);

const ANTIGRAVITY_SWARM_TOOLS = new Set([
  "swarm",
  "post_message",
  "read_board",
  "swarm_wait",
] as const);

export type AntigravitySwarmToolName = "swarm" | "post_message" | "read_board" | "swarm_wait";

const LEGACY_SWARM_TITLE_TO_TOOL = new Map<string, AntigravitySwarmToolName>([
  ["Running swarm", "swarm"],
  ["Run swarm?", "swarm"],
  ["Run swarm", "swarm"],
  ["Running post_message", "post_message"],
  ["Run post_message?", "post_message"],
  ["Run post_message", "post_message"],
  ["Running read_board", "read_board"],
  ["Run read_board?", "read_board"],
  ["Run read_board", "read_board"],
  ["Running swarm_wait", "swarm_wait"],
  ["Run swarm_wait?", "swarm_wait"],
  ["Run swarm_wait", "swarm_wait"],
]);

function readToolMeta(toolCall: AcpToolCallState, rawPayload?: unknown): unknown {
  const update = Predicate.isObject(rawPayload) ? rawPayload.update : undefined;
  if (Predicate.isObject(update) && update._meta !== undefined) return update._meta;
  return toolCall.data.meta ?? toolCall.data._meta;
}

function isSwarmToolName(value: unknown): value is AntigravitySwarmToolName {
  return (
    typeof value === "string" && ANTIGRAVITY_SWARM_TOOLS.has(value as AntigravitySwarmToolName)
  );
}

function identifyAntigravitySwarmToolCall(
  toolCall: AcpToolCallState,
  rawPayload?: unknown,
):
  | {
      readonly tool: AntigravitySwarmToolName;
      readonly action?: string | undefined;
      readonly mcp: boolean;
    }
  | undefined {
  const meta = readToolMeta(toolCall, rawPayload);
  const mcp = Predicate.isObject(meta) && meta.is_mcp_tool_call === true;
  const antigravity = Predicate.isObject(meta) ? meta.antigravity : undefined;
  const swarmMeta = Predicate.isObject(antigravity) ? antigravity.swarm : undefined;
  const metaTool = Predicate.isObject(swarmMeta) ? swarmMeta.tool : undefined;
  const tool = isSwarmToolName(metaTool)
    ? metaTool
    : toolCall.title === undefined
      ? undefined
      : LEGACY_SWARM_TITLE_TO_TOOL.get(toolCall.title.trim());
  if (tool === undefined) return undefined;
  if (
    (tool === "swarm" || tool === "post_message") &&
    toolCall.kind !== undefined &&
    toolCall.kind !== "other"
  ) {
    return undefined;
  }
  if (
    tool === "read_board" &&
    toolCall.kind !== undefined &&
    toolCall.kind !== "other" &&
    toolCall.kind !== "read"
  ) {
    return undefined;
  }
  if (
    tool === "swarm_wait" &&
    toolCall.kind !== undefined &&
    toolCall.kind !== "other" &&
    toolCall.kind !== "think"
  ) {
    return undefined;
  }
  const metaAction =
    Predicate.isObject(swarmMeta) && typeof swarmMeta.action === "string"
      ? swarmMeta.action.trim()
      : undefined;
  const rawInput = toolCall.data.rawInput;
  const inputAction =
    Predicate.isObject(rawInput) && typeof rawInput.action === "string"
      ? rawInput.action.trim()
      : undefined;
  const action = metaAction || inputAction;
  return { tool, ...(action === undefined ? {} : { action }), mcp };
}

function formatSwarmToolPresentation(
  tool: AntigravitySwarmToolName,
  action: string | undefined,
  rawInput: unknown,
): { readonly kind: NonNullable<AcpToolCallState["kind"]>; readonly title: string } {
  const input = Predicate.isObject(rawInput) ? rawInput : undefined;
  const cleanHandle = (value: unknown) =>
    typeof value === "string" ? value.trim().replace(/^@/, "") : "";
  const cleanChannel = (value: unknown) =>
    typeof value === "string" ? value.trim().replace(/^#/, "") : "";

  switch (tool) {
    case "swarm": {
      const name = cleanHandle(input?.name);
      switch (action?.toLowerCase()) {
        case "add": {
          const tasks = Array.isArray(input?.tasks) ? input.tasks.length : 0;
          const n =
            typeof input?.n === "number" && Number.isFinite(input.n) ? Math.trunc(input.n) : 0;
          const count = Math.max(tasks, n);
          if (count > 1 && name.length > 0) {
            return { kind: "other", title: `Add ${count} swarm workers (@${name}-1..${count})` };
          }
          if (count > 1) return { kind: "other", title: `Add ${count} swarm workers` };
          return {
            kind: "other",
            title: name.length > 0 ? `Add swarm worker @${name}` : "Add swarm worker",
          };
        }
        case "kill":
          return {
            kind: "other",
            title: name.length > 0 ? `Stop swarm worker @${name}` : "Stop swarm worker",
          };
        case "status":
          return { kind: "other", title: "Check swarm status" };
        case "models":
          return { kind: "other", title: "List swarm models" };
        case "model": {
          const model = typeof input?.model === "string" ? input.model.trim() : "";
          if (name.length > 0 && model.length > 0) {
            return { kind: "other", title: `Switch @${name} model to ${model}` };
          }
          if (name.length > 0) return { kind: "other", title: `Switch swarm model for @${name}` };
          if (model.length > 0) return { kind: "other", title: `Switch swarm model to ${model}` };
          return { kind: "other", title: "Switch swarm model" };
        }
        case "title": {
          const title = typeof input?.title === "string" ? input.title.trim() : "";
          return {
            kind: "other",
            title: title.length > 0 ? `Set swarm title "${title}"` : "Set swarm title",
          };
        }
        case "channel": {
          const op = typeof input?.op === "string" ? input.op.trim() : "";
          const channel = cleanChannel(input?.channel);
          if (op.length > 0 && channel.length > 0) {
            return { kind: "other", title: `Swarm channel ${op} #${channel}` };
          }
          return {
            kind: "other",
            title: op.length > 0 ? `Swarm channel ${op}` : "Manage swarm channels",
          };
        }
        case "join": {
          const swarm = typeof input?.swarm === "string" ? input.swarm.trim() : "";
          return {
            kind: "other",
            title: swarm.length > 0 ? `Join swarm ${swarm}` : "Join swarm",
          };
        }
        default:
          return { kind: "other", title: "Run swarm" };
      }
    }
    case "post_message": {
      const channel = cleanChannel(input?.channel);
      return {
        kind: "other",
        title:
          channel.length > 0 && channel !== "main" ? `Post to #${channel}` : "Post to swarm board",
      };
    }
    case "read_board": {
      if (input?.status === true) return { kind: "other", title: "Read swarm status" };
      const channel = cleanChannel(input?.channel);
      return {
        kind: "other",
        title:
          channel.length > 0 && channel !== "main" && channel !== "*"
            ? `Read #${channel}`
            : "Read swarm board",
      };
    }
    case "swarm_wait":
      return { kind: "think", title: "Wait for swarm board" };
  }
}

function normalizeAntigravitySwarmToolPresentation(toolCall: AcpToolCallState): AcpToolCallState {
  const swarm = identifyAntigravitySwarmToolCall(toolCall);
  if (swarm === undefined || swarm.mcp) return toolCall;
  const legacyTool =
    toolCall.title === undefined
      ? undefined
      : LEGACY_SWARM_TITLE_TO_TOOL.get(toolCall.title.trim());
  if (legacyTool === undefined) return toolCall;
  const presentation = formatSwarmToolPresentation(
    swarm.tool,
    swarm.action,
    toolCall.data.rawInput,
  );
  const existingMeta = Predicate.isObject(toolCall.data.meta) ? toolCall.data.meta : {};
  const existingAntigravity = Predicate.isObject(existingMeta.antigravity)
    ? existingMeta.antigravity
    : {};
  return {
    ...toolCall,
    kind: presentation.kind,
    title: boundText(presentation.title),
    data: {
      ...toolCall.data,
      meta: {
        ...existingMeta,
        antigravity: {
          ...existingAntigravity,
          swarm: {
            tool: swarm.tool,
            ...(swarm.action === undefined ? {} : { action: swarm.action }),
          },
        },
      },
    },
  };
}

export function antigravitySwarmAddChildSessionId(toolCall: AcpToolCallState): string | null {
  const output = toolCall.data.rawOutput;
  if (!Predicate.isObject(output) || typeof output.conversation_id !== "string") return null;
  const id = output.conversation_id.trim();
  return id.length > 0 ? id : null;
}

export function antigravitySwarmAddModel(toolCall: AcpToolCallState): string | null {
  const output = toolCall.data.rawOutput;
  if (Predicate.isObject(output) && typeof output.model === "string" && output.model.trim()) {
    return output.model.trim();
  }
  const input = toolCall.data.rawInput;
  if (Predicate.isObject(input) && typeof input.model === "string" && input.model.trim()) {
    return input.model.trim();
  }
  return null;
}

/** Classifies native Antigravity subagent and `swarm` worker launch tool calls. */
export function classifyAntigravitySubagentToolCall(
  toolCall: AcpToolCallState,
  rawPayload?: unknown,
): "subagent" | "mcp" | undefined {
  if (toolCall.kind !== undefined && toolCall.kind !== "other") return undefined;
  const swarm = identifyAntigravitySwarmToolCall(toolCall, rawPayload);
  if (swarm !== undefined) {
    if (swarm.tool !== "swarm") return undefined;
    if (swarm.mcp) return "mcp";
    return swarm.action?.toLowerCase() === "add" ? "subagent" : undefined;
  }
  if (toolCall.title === undefined || !ANTIGRAVITY_SUBAGENT_TITLES.has(toolCall.title)) {
    return undefined;
  }
  const meta = readToolMeta(toolCall, rawPayload);
  return Predicate.isObject(meta) && meta.is_mcp_tool_call === true ? "mcp" : "subagent";
}

const ANTIGRAVITY_DETACHED_SUBAGENT_CONTROL_TITLES = new Set([
  "Run send_message",
  "Running send_message",
  "Run send_message?",
  "Run manage_subagents",
  "Running manage_subagents",
  "Run manage_subagents?",
]);

/** Native swarm and subagent coordination tools that can wake, park, or kill detached children. */
export function antigravityToolMayChangeOutlivingSubagents(toolCall: AcpToolCallState): boolean {
  const swarm = identifyAntigravitySwarmToolCall(toolCall);
  if (swarm !== undefined) return !swarm.mcp;
  if (
    toolCall.title === undefined ||
    !ANTIGRAVITY_DETACHED_SUBAGENT_CONTROL_TITLES.has(toolCall.title.trim())
  ) {
    return false;
  }
  const meta = readToolMeta(toolCall);
  return !(Predicate.isObject(meta) && meta.is_mcp_tool_call === true);
}

export function antigravitySubagentOutput(toolCall: AcpToolCallState): string | undefined {
  const output = toolCall.data.rawOutput;
  return typeof output === "string" && output.trim() ? boundText(output.trim()) : undefined;
}

/**
 * Antigravity ends each model reply with `usage_update`. When a prompt-steer arrives while a
 * reply is in flight, `agy acp` can finish that reply first and then handle the steer in a
 * follow-up reply within the same turn.
 */
export function createAntigravityPromptSteerBoundary(): AcpPromptSteerBoundary {
  let replyOpen = false;
  // The first reply after a steer that ends in text answers it; later tool calls must not fold it.
  let answeringSteer = false;
  let replyEndsInText = false;
  // That answer is final, so the adapter no longer reports it as a reply a new steer follows.
  let answeredSteer = false;
  // `usage_update` precedes the tool calls of its own model step, so a reply that ended in text is
  // complete only once the next step starts without one.
  let awaitingOwnToolCall = false;
  return {
    onSteerQueued: ({ previousPromptSettled, hasPendingSteers, hasAssistantReply }) => {
      if (!replyOpen && !hasPendingSteers && (hasAssistantReply || answeredSteer)) {
        answeringSteer = true;
        return "finalize_prior_reply";
      }
      if (replyOpen || hasPendingSteers || !previousPromptSettled) {
        return "defer";
      }
      answeringSteer = true;
      return "none";
    },
    onSessionUpdate: ({
      notification,
      ingestsOutput,
      hasPendingSteers,
      hasCompletedPreSteerReply,
      isKnownToolCall,
    }) => {
      const update = notification.update;
      if (update.sessionUpdate === "usage_update") {
        replyOpen = false;
        const answered = replyEndsInText;
        replyEndsInText = false;
        const previousReplyComplete = awaitingOwnToolCall && !answered;
        awaitingOwnToolCall = answered;
        if (hasPendingSteers) return "mark_reply_complete";
        if (previousReplyComplete) return "finalize_substantive_reply";
        if (!answeringSteer || !answered) return "none";
        answeringSteer = false;
        answeredSteer = true;
        return "finalize_reply";
      }
      if (
        !ingestsOutput ||
        isAntigravityForwardedChildToolUpdate(notification) ||
        ((update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
          isKnownToolCall)
      ) {
        return "none";
      }
      replyOpen = true;
      answeredSteer = false;
      if (update.sessionUpdate === "agent_message_chunk") replyEndsInText = true;
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
        replyEndsInText = false;
      }
      const previousReplyComplete =
        awaitingOwnToolCall &&
        (update.sessionUpdate === "agent_message_chunk" ||
          update.sessionUpdate === "agent_thought_chunk");
      awaitingOwnToolCall = false;
      if (!hasCompletedPreSteerReply || !hasPendingSteers) {
        return previousReplyComplete ? "finalize_substantive_reply" : "none";
      }
      answeringSteer = true;
      return "release_deferred";
    },
    onPermissionRequest: ({
      request,
      hasPendingSteers,
      hasCompletedPreSteerReply,
      isKnownToolCall,
    }) => {
      if (
        isKnownToolCall ||
        antigravityChildToolSessionId(request.toolCall.toolCallId, request.sessionId) !== undefined
      ) {
        return "none";
      }
      replyOpen = true;
      answeredSteer = false;
      awaitingOwnToolCall = false;
      if (!hasCompletedPreSteerReply || !hasPendingSteers) return "none";
      answeringSteer = true;
      return "release_deferred";
    },
    onUserInputRequest: ({ hasPendingSteers, hasCompletedPreSteerReply }) => {
      replyOpen = true;
      answeredSteer = false;
      awaitingOwnToolCall = false;
      if (!hasCompletedPreSteerReply || !hasPendingSteers) return "none";
      answeringSteer = true;
      return "release_deferred";
    },
    onReplyResumed: (answeredRequest) => {
      // Answering a background subagent's request resumes that subagent, not this reply.
      if (
        answeredRequest !== undefined &&
        antigravityChildToolSessionId(
          answeredRequest.toolCall.toolCallId,
          answeredRequest.sessionId,
        ) !== undefined
      ) {
        return;
      }
      replyOpen = true;
      answeredSteer = false;
    },
  };
}
