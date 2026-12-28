import type {
  OrchestrationV2GetThreadHistoryPageInput,
  OrchestrationV2ProjectedTurnItem,
  OrchestrationV2ThreadTranscript,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  decodeThreadHistoryCursor,
  InvalidThreadHistoryCursorError,
  projectedRowEncodedBytes,
} from "./threadHistoryPaging.ts";
import { OrchestratorProjectionError } from "./Orchestrator.ts";
import * as ThreadManagementService from "./ThreadManagementService.ts";

export const isInvalidThreadHistoryCursorError = Schema.is(InvalidThreadHistoryCursorError);

export const isThreadTranscriptTooLargeError = Schema.is(
  ThreadManagementService.ThreadTranscriptTooLargeError,
);

/** One history page, for the HTTP route and the socket request alike. */
export const readThreadHistoryPage = Effect.fn("orchestrationV2.readThreadHistoryPage")(function* (
  threadManagement: ThreadManagementService.ThreadManagementServiceShape,
  input: OrchestrationV2GetThreadHistoryPageInput,
) {
  yield* Effect.try({
    try: () => decodeThreadHistoryCursor(input.cursor),
    catch: (cause) =>
      isInvalidThreadHistoryCursorError(cause)
        ? cause
        : new OrchestratorProjectionError({ threadId: input.threadId, cause }),
  });
  const page = yield* threadManagement.getThreadHistoryPage(
    input.threadId,
    input.cursor,
    input.throughEntryId,
    input.view === "conversation",
    input.view === "work"
      ? "work"
      : input.detach === true
        ? "detached"
        : input.deferWork === true
          ? "deferred"
          : undefined,
    input.throughStart === true,
  );
  return input.compactIds === true ? { ...page, idTable: true as const } : page;
});

export const readThreadTranscript = (
  threadManagement: ThreadManagementService.ThreadManagementServiceShape,
  environment: ServerEnvironment.ServerEnvironmentIdentity["Service"],
  threadId: ThreadId,
) =>
  threadManagement
    .getThreadTranscript(threadId)
    .pipe(Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, environment));

// A client may have eight parts on the way, and other messages wait behind those.
const TRANSCRIPT_PART_BYTES = 128 * 1024;

function* transcriptParts(
  transcript: OrchestrationV2ThreadTranscript,
): Generator<OrchestrationV2ThreadTranscript> {
  let items: Array<OrchestrationV2ProjectedTurnItem> = [];
  let bytes = 0;
  for (const row of transcript.items) {
    const rowBytes = projectedRowEncodedBytes(row);
    if (items.length > 0 && bytes + rowBytes > TRANSCRIPT_PART_BYTES) {
      yield { ...transcript, items };
      items = [];
      bytes = 0;
    }
    items.push(row);
    bytes += rowBytes;
  }
  yield { ...transcript, items };
}

/** The transcript as parts to join by their rows. Each part is its own message, built when asked for. */
export const streamThreadTranscript = (transcript: OrchestrationV2ThreadTranscript) =>
  Stream.fromIterable(transcriptParts(transcript), { chunkSize: 1 });
