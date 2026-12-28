import { ORCHESTRATION_V2_WS_METHODS, type ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { RemoteEnvironmentAuthorization } from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import { currentSession, requestInSession } from "../rpc/client.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  executeConversationHttpRequest,
  withOrchestrationProtocolHeader,
} from "./environmentHttpAuth.ts";

// The deadline covers the body download, and a page of a long thread over a slow
// Tailscale or relay link can take far longer than the server needs to build it.
const DEFAULT_THREAD_HISTORY_TIMEOUT_MS = 60_000;

interface ThreadHistoryPageRequest {
  readonly threadId: ThreadId;
  readonly cursor: string;
  readonly throughEntryId?: string | undefined;
  readonly throughStart?: boolean | undefined;
  readonly view?: "work" | undefined;
  readonly detach?: boolean | undefined;
}

/** The same page over the socket, or none when the server's socket does not serve pages. */
export const fetchThreadHistoryPageOverSocket = Effect.fn(
  "clientRuntime.state.fetchThreadHistoryPageOverSocket",
)(function* (input: ThreadHistoryPageRequest) {
  const session = yield* currentSession();
  const config = yield* session.initialConfig;
  if (config.threadReadsOverSocket !== true) return Option.none();
  return Option.some(
    yield* requestInSession(session, ORCHESTRATION_V2_WS_METHODS.getThreadHistoryPage, {
      threadId: input.threadId,
      cursor: input.cursor,
      compactIds: true,
      ...(input.view === undefined ? { deferWork: true } : { view: input.view }),
      ...(input.detach === true ? { detach: true } : {}),
      ...(input.throughEntryId === undefined ? {} : { throughEntryId: input.throughEntryId }),
      ...(input.throughStart === true ? { throughStart: true } : {}),
    }),
  );
}, Effect.timeout(DEFAULT_THREAD_HISTORY_TIMEOUT_MS));

export const fetchEnvironmentThreadHistoryPage = Effect.fn(
  "clientRuntime.state.fetchEnvironmentThreadHistoryPage",
)(function* (
  input: ThreadHistoryPageRequest & {
    readonly prepared: PreparedConnection;
    readonly signer: Option.Option<ManagedRelay.ManagedRelayDpopSigner["Service"]>;
    readonly remoteAuthorization?: Option.Option<RemoteEnvironmentAuthorization["Service"]>;
    readonly timeoutMs?: number;
  },
) {
  const endpoint = {
    params: { threadId: input.threadId },
    query: {
      cursor: input.cursor,
      compactIds: "1",
      ...(input.view === undefined ? { deferWork: "1" } : {}),
      ...(input.detach === true ? { detach: "1" } : {}),
      ...(input.view === undefined ? {} : { view: input.view }),
      ...(input.throughEntryId === undefined ? {} : { throughEntryId: input.throughEntryId }),
      ...(input.throughStart === true ? { throughStart: "1" as const } : {}),
    },
  };
  return yield* executeConversationHttpRequest({
    ...input,
    group: "orchestration",
    method: "GET",
    url: (urls) => urls.threadHistoryPage(endpoint),
    timeoutMs: input.timeoutMs ?? DEFAULT_THREAD_HISTORY_TIMEOUT_MS,
    request: ({ client, headers }) =>
      client.threadHistoryPage({ ...endpoint, headers: withOrchestrationProtocolHeader(headers) }),
  });
});
