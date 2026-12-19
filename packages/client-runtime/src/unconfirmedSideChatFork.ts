import { CommandId, MessageId, type ScopedThreadRef, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const UnconfirmedSideChatFork = Schema.fromJsonString(
  Schema.Struct({
    targetThreadId: ThreadId,
    commandId: CommandId,
    initialMessage: Schema.optional(
      Schema.Struct({
        commandId: CommandId,
        messageId: MessageId,
        fingerprint: Schema.optional(Schema.String),
      }),
    ),
  }),
);
export type UnconfirmedSideChatFork = typeof UnconfirmedSideChatFork.Type;
const decode = Schema.decodeOption(UnconfirmedSideChatFork);
const encode = Schema.encodeSync(UnconfirmedSideChatFork);

/** Synchronous key-value storage that outlives a reload or restart; any call may throw. */
export interface UnconfirmedSideChatForkStorage {
  readonly getItem: (key: string) => string | null;
  readonly setItem: (key: string, value: string) => void;
  readonly removeItem: (key: string) => void;
}

/** A side chat that has a run or a message already belongs to someone; it is not resent. */
export const sideChatHasStarted = (shell: {
  readonly latestRun: unknown;
  readonly latestUserMessageAt: unknown;
}) => shell.latestRun !== null || shell.latestUserMessageAt !== null;

/**
 * Per parent thread, the fork or first message a side chat start has yet to confirm. Resending
 * the original command lets the server replay its receipt even if the side chat already started.
 * Storage carries it across a reload; what this run wrote wins, so storage that fails partway
 * cannot bring back an older record.
 */
export function makeUnconfirmedSideChatForks(storage: () => UnconfirmedSideChatForkStorage) {
  const written = new Map<string, UnconfirmedSideChatFork | null>();
  const keyOf = (parent: ScopedThreadRef) =>
    `t3code.side-chat-unconfirmed-fork.${parent.environmentId}.${parent.threadId}`;

  const write = (parent: ScopedThreadRef, fork: UnconfirmedSideChatFork | null) => {
    const key = keyOf(parent);
    written.set(key, fork);
    try {
      if (fork === null) storage().removeItem(key);
      else storage().setItem(key, encode(fork));
    } catch {}
  };

  const read = (parent: ScopedThreadRef): UnconfirmedSideChatFork | null => {
    const key = keyOf(parent);
    if (written.has(key)) return written.get(key) ?? null;
    try {
      const stored = storage().getItem(key);
      return stored ? Option.getOrNull(decode(stored)) : null;
    } catch {
      return null;
    }
  };

  /** A caller supplying a fingerprint can only recover the same first message. */
  const readReusable = (
    parent: ScopedThreadRef,
    readShell: (targetThreadId: ThreadId) => Parameters<typeof sideChatHasStarted>[0] | null,
    firstMessage?: { readonly fingerprint: string | null; onDiscard(id: ThreadId): void },
  ) => {
    const stored = read(parent);
    if (
      stored?.initialMessage !== undefined &&
      firstMessage !== undefined &&
      (firstMessage.fingerprint === null ||
        firstMessage.fingerprint !== stored.initialMessage.fingerprint)
    ) {
      write(parent, null);
      firstMessage.onDiscard(stored.targetThreadId);
      return null;
    }
    if (stored === null || stored.initialMessage !== undefined) return stored;
    const shell = readShell(stored.targetThreadId);
    if (shell === null || !sideChatHasStarted(shell)) return stored;
    write(parent, null);
    return null;
  };

  return { write, readReusable };
}
