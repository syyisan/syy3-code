import {
  forkSession,
  getSessionMessages,
  getSubagentMessages,
} from "@anthropic-ai/claude-agent-sdk";
import * as Schema from "effect/Schema";

import { claudeResumePoint } from "./orchestration-v2/Adapters/claudeResumePoint.ts";
import { field, text } from "./orchestration-v2/unknownField.ts";

// Bundled import.meta.main is always true; imports must have no side effects.
const decodeHistoryOptions = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      dir: Schema.optionalKey(Schema.String),
      includeSystemMessages: Schema.optionalKey(Schema.Boolean),
      upToMessageId: Schema.optionalKey(Schema.String),
      agentId: Schema.optionalKey(Schema.String),
      resumeSessionAt: Schema.optionalKey(Schema.String),
      title: Schema.optionalKey(Schema.String),
      readHead: Schema.optionalKey(Schema.Boolean),
    }),
  ),
);

export async function runClaudeHistoryWorker(
  method: string | undefined,
  sessionId: string | undefined,
  rawOptions: string | undefined,
): Promise<void> {
  const {
    agentId,
    resumeSessionAt,
    readHead = true,
    ...options
  } = decodeHistoryOptions(rawOptions ?? "{}");
  if (!sessionId) throw new Error("Claude history session id is required.");
  const result =
    method === "getResumePoint"
      ? claudeResumePoint(await getSessionMessages(sessionId, options), resumeSessionAt)
      : method === "forkSession"
        ? await forkSession(sessionId, options).then(async (forked) => {
            if (!readHead) return forked;
            const headMessageId = await getSessionMessages(forked.sessionId, options)
              .then((messages) => messages.at(-1)?.uuid)
              .catch(() => undefined);
            return headMessageId === undefined ? forked : { ...forked, headMessageId };
          })
        : method === "getSubagentLaunchToolUseId" && agentId !== undefined
          ? ((await getSubagentMessages(sessionId, agentId, { ...options, limit: 1 }))[0]
              ?.parent_tool_use_id ?? null)
          : method === "getSubagentModel" && agentId !== undefined
            ? ((await getSubagentMessages(sessionId, agentId, options))
                .toReversed()
                .flatMap((message) =>
                  message.type === "assistant" ? [text(field(message.message, "model"))] : [],
                )
                .find((model) => model !== undefined) ?? null)
            : (() => {
                throw new Error("Unknown Claude history operation.");
              })();
  process.stdout.write(JSON.stringify(result));
}
