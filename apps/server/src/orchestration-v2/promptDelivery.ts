import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as EffectAcpErrors from "effect-acp/errors";
import * as CodexErrors from "effect-codex-app-server/errors";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

import {
  CLAUDE_PROVIDER,
  CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL,
} from "./Adapters/ClaudeAdapterV2.ts";

const isProviderAdapterProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);
const isProviderAdapterTurnStartError = Schema.is(ProviderAdapter.ProviderAdapterTurnStartError);
const isAcpRequestError = Schema.is(EffectAcpErrors.AcpRequestError);
const isCodexRequestError = Schema.is(CodexErrors.CodexAppServerRequestError);

/**
 * Claude refuses these before it reads the prompt: replacing a process running background work,
 * launch arguments whose appended system prompt or settings cannot be read, or MCP registration
 * that never answers while the query opens. A query that ends before the turn attaches (such as a
 * rejected resume point) never received the prompt either.
 */
const PROMPT_REFUSAL_TAGS = [
  "ClaudeBackgroundWorkBlocksQueryReplacementError",
  "ClaudeAppendSystemPromptFileError",
  "ClaudeAppendSystemPromptMissingValueError",
  "ClaudeSettingsLaunchArgError",
  "ClaudeMcpRegistrationTimeoutError",
] as const;

export const refusedBeforePrompt = (error: unknown): boolean =>
  PROMPT_REFUSAL_TAGS.some((tag) => Predicate.isTagged(error, tag)) ||
  (isProviderAdapterTurnStartError(error) && error.refusedBeforePrompt === true) ||
  (isProviderAdapterProtocolError(error) &&
    error.driver === CLAUDE_PROVIDER &&
    error.detail === CLAUDE_QUERY_ENDED_BEFORE_TURN_DETAIL) ||
  (Predicate.hasProperty(error, "cause") && refusedBeforePrompt(error.cause));

// The provider may have acted on a request it never answered, so a retry could duplicate it.
const OUTCOME_UNKNOWN_TAGS = ["CodexAppServerUnresponsiveError"] as const;

export const outcomeUnknown = (error: unknown): boolean =>
  OUTCOME_UNKNOWN_TAGS.some((tag) => Predicate.isTagged(error, tag)) ||
  (Predicate.hasProperty(error, "cause") && outcomeUnknown(error.cause));

// An ACP agent that restarted under a loaded thread reloads its session when the turn starts, before
// any prompt. A failed reload is a failed resume that surfaced after the run began.
const NATIVE_SESSION_LOAD_METHODS: ReadonlySet<unknown> = new Set([
  "session/load",
  "session/resume",
]);

// A lost connection names no method; startTurn fails before the prompt, so the reload never finished.
const ACP_CONNECTION_LOST_TAGS = [
  "AcpTransportError",
  "AcpProcessExitedError",
  "AcpInputStreamEndedError",
] as const;

export const nativeSessionLoadFailed = (error: unknown): boolean =>
  (isAcpRequestError(error) && NATIVE_SESSION_LOAD_METHODS.has(error.method)) ||
  ACP_CONNECTION_LOST_TAGS.some((tag) => Predicate.isTagged(error, tag)) ||
  (Predicate.hasProperty(error, "cause") && nativeSessionLoadFailed(error.cause));

// Codex answered turn/start with an error. An answer it sent but we could not decode may be a
// started turn, so only the received error response counts.
const codexRejectedTurnStart = (error: unknown): boolean =>
  (isCodexRequestError(error) &&
    error.method === "turn/start" &&
    error.operation === "receive-response") ||
  (Predicate.hasProperty(error, "cause") && codexRejectedTurnStart(error.cause));

/**
 * Whether a failed `startTurn` certainly left the prompt unsent. Every other failure stays
 * "maybe sent": a lost connection or a late answer can follow a prompt the provider accepted.
 */
export const startLeftPromptUnsent = (error: unknown): boolean =>
  !outcomeUnknown(error) &&
  (refusedBeforePrompt(error) || nativeSessionLoadFailed(error) || codexRejectedTurnStart(error));
