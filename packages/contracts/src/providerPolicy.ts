import {
  ChatImageAttachment,
  ChatFileAttachment,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
} from "./chatAttachment.ts";
import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

export const ProviderApprovalPolicy = Schema.Literals([
  "untrusted",
  "on-failure",
  "on-request",
  "never",
]);
export type ProviderApprovalPolicy = typeof ProviderApprovalPolicy.Type;

export const ProviderSandboxMode = Schema.Literals([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);
export type ProviderSandboxMode = typeof ProviderSandboxMode.Type;

export const RuntimeMode = Schema.Literals([
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
]);
export type RuntimeMode = typeof RuntimeMode.Type;
export const DEFAULT_RUNTIME_MODE: RuntimeMode = "full-access";

const RUNTIME_MODE_RANK: Record<RuntimeMode, number> = {
  "approval-required": 0,
  "auto-accept-edits": 1,
  auto: 2,
  "full-access": 3,
};

/** Whether `mode` grants the agent more than `ceiling`; no ceiling allows every mode. */
export const isRuntimeModeAbove = (mode: RuntimeMode, ceiling: RuntimeMode | undefined): boolean =>
  ceiling !== undefined && RUNTIME_MODE_RANK[mode] > RUNTIME_MODE_RANK[ceiling];

export const ProviderInteractionMode = Schema.Literals(["default", "plan"]);
export type ProviderInteractionMode = typeof ProviderInteractionMode.Type;
export const DEFAULT_PROVIDER_INTERACTION_MODE: ProviderInteractionMode = "default";

export const ProviderRequestKind = Schema.Literals([
  "command",
  "file-read",
  "file-change",
  "mcp-elicitation",
  "permission",
]);
export type ProviderRequestKind = typeof ProviderRequestKind.Type;

export const ProviderApprovalDecision = Schema.Literals([
  "accept",
  "acceptForSession",
  "acceptAlways",
  "decline",
  "cancel",
]);
export type ProviderApprovalDecision = typeof ProviderApprovalDecision.Type;

// Why an approval reached the user although the thread runs with full access:
// the user's own ask rule, or a check the provider enforces even when bypassed.
export const ProviderApprovalFullAccessOverride = Schema.Literals(["ask_rule", "provider_check"]);
export type ProviderApprovalFullAccessOverride = typeof ProviderApprovalFullAccessOverride.Type;

export const ProviderApprovalOption = Schema.Struct({
  decision: ProviderApprovalDecision,
  label: TrimmedNonEmptyString,
  warning: Schema.optional(TrimmedNonEmptyString),
  resetOnModeChange: Schema.optional(Schema.Boolean),
  scope: Schema.optionalKey(Schema.Literal("project")),
});
export type ProviderApprovalOption = typeof ProviderApprovalOption.Type;

/**
 * What an approval to run a repository's push hooks names. Clients show it as the request's
 * details; the item's `prompt` stays the whole question in one sentence.
 */
export const ProviderApprovalPushHooks = Schema.Struct({
  branch: Schema.String,
  /** Hook files, relative to the checkout when they are in it. */
  files: Schema.Array(Schema.String),
  /** Hooks Git's configuration defines. */
  commands: Schema.Array(Schema.Struct({ name: Schema.String, command: Schema.String })),
});
export type ProviderApprovalPushHooks = typeof ProviderApprovalPushHooks.Type;

export const ProviderUserInputAnswers = Schema.Record(Schema.String, Schema.Unknown);
export type ProviderUserInputAnswers = typeof ProviderUserInputAnswers.Type;

/**
 * The text typed into a question's free-form field, per question id, exactly as it appears in
 * `answers`. Absent from older clients: then a provider infers it, and a question missing from
 * a present field has no typed text.
 */
export const ProviderUserInputFreeformAnswers = Schema.Record(
  Schema.String,
  Schema.Array(Schema.String),
);
export type ProviderUserInputFreeformAnswers = typeof ProviderUserInputFreeformAnswers.Type;

/** One question's answer entries marked typed, chosen, or `undefined` when the client did not say. */
export function userInputAnswerEntries(
  answers: Readonly<Record<string, unknown>>,
  freeformAnswers: ProviderUserInputFreeformAnswers | undefined,
  questionId: string,
): ReadonlyArray<{ readonly value: unknown; readonly typed: boolean | undefined }> {
  const answer = Object.hasOwn(answers, questionId) ? answers[questionId] : undefined;
  const values: ReadonlyArray<unknown> = Array.isArray(answer)
    ? answer
    : answer === undefined
      ? []
      : [answer];
  if (freeformAnswers === undefined) return values.map((value) => ({ value, typed: undefined }));
  // Clients put typed text last, so an equal chosen entry keeps its place.
  const remaining = [
    ...(Object.hasOwn(freeformAnswers, questionId) ? freeformAnswers[questionId]! : []),
  ];
  const entries = values.map((value) => ({ value, typed: false }));
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const value = entries[index]!.value;
    const at = typeof value === "string" ? remaining.indexOf(value) : -1;
    if (at < 0) continue;
    remaining.splice(at, 1);
    entries[index] = { value, typed: true };
  }
  return entries;
}

export const UserInputAttachments = Schema.Record(
  Schema.String,
  Schema.Array(Schema.Union([ChatImageAttachment, ChatFileAttachment])).pipe(
    Schema.check(Schema.isMaxLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS)),
  ),
);
export type UserInputAttachments = typeof UserInputAttachments.Type;

export const UserInputAttachmentAnswerPayload = Schema.Struct({
  requestId: TrimmedNonEmptyString,
  questionTextById: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  answers: ProviderUserInputAnswers,
  attachmentsByQuestionId: UserInputAttachments,
});
export type UserInputAttachmentAnswerPayload = typeof UserInputAttachmentAnswerPayload.Type;
