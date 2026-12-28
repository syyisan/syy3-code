// @effect-diagnostics nodeBuiltinImport:off -- A loopback fake of Cursor's backend drives the real SDK.
import * as NodeHttp from "node:http";

import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import { vi } from "vite-plus/test";

// The SDK reads CURSOR_BACKEND_URL once when it loads, so import this file before loading the SDK.
// The server stays bound for the whole test file: a released port can be taken by another process.
const server = NodeHttp.createServer();
await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
server.unref();
const address = server.address();
process.env.CURSOR_BACKEND_URL = `http://127.0.0.1:${typeof address === "object" && address !== null ? address.port : 0}`;

function protoVarint(value: number): Buffer {
  const bytes: Array<number> = [];
  while (value > 0x7f) {
    bytes.push((value & 0x7f) | 0x80);
    value >>>= 7;
  }
  bytes.push(value);
  return Buffer.from(bytes);
}

export function protoField(
  fieldNumber: number,
  value: Buffer | string | number = Buffer.alloc(0),
): Buffer {
  if (typeof value === "number") {
    return Buffer.concat([protoVarint(fieldNumber << 3), protoVarint(value)]);
  }
  const bytes = typeof value === "string" ? Buffer.from(value) : value;
  return Buffer.concat([protoVarint((fieldNumber << 3) | 2), protoVarint(bytes.length), bytes]);
}

function protoGet(message: Buffer, fieldNumber: number): Buffer | undefined {
  let offset = 0;
  const readVarint = () => {
    let value = 0;
    let shift = 0;
    let byte: number;
    do {
      byte = message[offset++] ?? 0;
      value += (byte & 0x7f) * 2 ** shift;
      shift += 7;
    } while (byte & 0x80);
    return value;
  };
  while (offset < message.length) {
    const key = readVarint();
    const wireType = key & 7;
    if (wireType === 0) {
      readVarint();
    } else if (wireType === 1) {
      offset += 8;
    } else if (wireType === 5) {
      offset += 4;
    } else {
      const length = readVarint();
      if (Math.floor(key / 8) === fieldNumber) return message.subarray(offset, offset + length);
      offset += length;
    }
  }
  return undefined;
}

export function protoPath(
  message: Buffer,
  fieldNumbers: ReadonlyArray<number>,
): Buffer | undefined {
  let current: Buffer | undefined = message;
  for (const fieldNumber of fieldNumbers) {
    current = current === undefined ? undefined : protoGet(current, fieldNumber);
  }
  return current;
}

function streamFrame(flags: number, payload: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.writeUInt8(flags, 0);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}

/** An agent.v1 ExecServerMessage asking the SDK for its RequestContext. */
const requestContextExec = protoField(
  2,
  Buffer.concat([protoField(1, 1), protoField(15, "ctx"), protoField(10)]),
);

export interface FakeCursorRun {
  /** The agent.v1 ConversationAction that opened the run. */
  readonly action: Buffer;
  /** Sends one agent.v1 AgentServerMessage. */
  readonly send: (message: Buffer) => void;
  /** Ends the turn with these tokens and a checkpoint of the context fill. */
  readonly finish: (usage: { readonly input: number; readonly output: number }) => void;
}

/** Stores a blob the checkpoint refers to, as Cursor does before it sends one. */
const setBlob = (id: string, data: Buffer) =>
  protoField(
    4,
    Buffer.concat([
      protoField(1, 1),
      protoField(3, Buffer.concat([protoField(1, id), protoField(2, data)])),
    ]),
  );

const contextUsage = protoField(5, Buffer.concat([protoField(1, 1200), protoField(2, 200_000)]));

/** What Cursor sends once a turn has begun: its conversation, up to a thought without an answer. */
export const unansweredTurnMessages: ReadonlyArray<Buffer> = [
  setBlob("step", protoField(3, protoField(1, "Counting."))),
  setBlob("turn", protoField(1, protoField(2, "step"))),
  protoField(3, Buffer.concat([protoField(8, "turn"), contextUsage])),
];

/** Loopback stand-in for Cursor's backend. It speaks just enough agent.v1 to script a run. */
export const fakeCursorBackend = Effect.gen(function* () {
  const requestContext = yield* Deferred.make<Buffer>();
  const runs = yield* Queue.unbounded<FakeCursorRun>();
  const execResults = yield* Queue.unbounded<Buffer>();
  const models = ["composer-2"];
  /** The aiserver.v1 GetTeamAdminSettingsResponse to answer with. Empty means no team. */
  const team: { adminSettings: Buffer; failedReads: number } = {
    adminSettings: Buffer.alloc(0),
    /** How many of the next reads fail before one answers. */
    failedReads: 0,
  };
  /** Every path the SDK asked for, in order. */
  const requests: Array<string> = [];
  const streams = new Map<string, NodeHttp.ServerResponse>();
  const actions = new Map<string, Buffer>();

  const announceRun = (requestId: string) => {
    const stream = streams.get(requestId);
    const action = actions.get(requestId);
    if (stream === undefined || action === undefined) return;
    actions.delete(requestId);
    const send = (message: Buffer) => void stream.write(streamFrame(0, message));
    Queue.offerUnsafe(runs, {
      action,
      send,
      finish: ({ input, output }) => {
        send(protoField(3, contextUsage));
        send(
          protoField(
            1,
            protoField(14, Buffer.concat([protoField(1, input), protoField(2, output)])),
          ),
        );
        stream.end(streamFrame(2, Buffer.from("{}")));
      },
    });
  };

  const handleRequest = (request: NodeHttp.IncomingMessage, response: NodeHttp.ServerResponse) => {
    const chunks: Array<Buffer> = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks);
      requests.push(request.url ?? "");
      switch (request.url) {
        case "/auth/exchange_user_api_key":
          response.setHeader("content-type", "application/json");
          response.end(JSON.stringify({ accessToken: "synthetic-access-token" }));
          return;
        case "/aiserver.v1.AiService/AvailableModels":
          response.setHeader("content-type", "application/proto");
          // Local validation needs useModelParameters (11) and a gateway id (49) on every model.
          response.end(
            Buffer.concat([
              protoField(11, 1),
              ...models.map((id) =>
                protoField(2, Buffer.concat([protoField(1, id), protoField(49, id)])),
              ),
            ]),
          );
          return;
        // The SDK refuses commands until it knows the team's rules.
        case "/aiserver.v1.DashboardService/GetTeamAdminSettingsOrEmptyIfNotInTeam":
          if (team.failedReads > 0) {
            team.failedReads -= 1;
            response.statusCode = 500;
            response.end();
            return;
          }
          response.setHeader("content-type", "application/proto");
          response.end(team.adminSettings);
          return;
        case "/aiserver.v1.DashboardService/GetTeamReposOrEmptyIfNotInTeam":
          response.setHeader("content-type", "application/proto");
          response.end();
          return;
        case "/agent.v1.AgentService/RunSSE": {
          // The request is one length-prefixed BidiRequestId.
          const requestId = protoGet(body.subarray(5), 1)?.toString() ?? "";
          response.writeHead(200, { "content-type": "application/connect+proto" });
          response.write(streamFrame(0, requestContextExec));
          streams.set(requestId, response);
          announceRun(requestId);
          return;
        }
        case "/aiserver.v1.BidiService/BidiAppend": {
          const message = Buffer.from(protoGet(body, 1)?.toString() ?? "", "hex");
          const requestId = protoPath(body, [2, 1])?.toString() ?? "";
          const action = protoPath(message, [1, 2]);
          if (action !== undefined) {
            actions.set(requestId, action);
            announceRun(requestId);
          }
          const context = protoPath(message, [2, 10, 1, 1]);
          const execResult = protoPath(message, [2]);
          if (context !== undefined) Deferred.doneUnsafe(requestContext, Effect.succeed(context));
          else if (execResult !== undefined) Queue.offerUnsafe(execResults, execResult);
          response.setHeader("content-type", "application/proto");
          response.end();
          return;
        }
        default:
          response.statusCode = 404;
          response.end();
      }
    });
  };
  yield* Effect.acquireRelease(
    Effect.sync(() => server.on("request", handleRequest)),
    () =>
      Effect.sync(() => {
        server.off("request", handleRequest);
        server.closeAllConnections();
      }),
  );
  return { requestContext, runs, execResults, models, team, requests };
});

/** A throwaway home for the SDK, so a test never touches the real `~/.cursor`. */
export const cursorTestHome = Effect.fn("fakeCursorBackend.home")(function* (prefix: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // The SDK's stores stay open past close, and Windows cannot delete open files.
  const home = yield* Effect.acquireRelease(
    fileSystem.makeTempDirectory({ prefix }).pipe(Effect.flatMap(fileSystem.realPath)),
    (dir) => fileSystem.remove(dir, { recursive: true }).pipe(Effect.ignore),
  );
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      // CURSOR_CONFIG_DIR outranks an ambient XDG_CONFIG_HOME.
      vi.stubEnv("HOME", home);
      vi.stubEnv("USERPROFILE", home);
      vi.stubEnv("CURSOR_CONFIG_DIR", path.join(home, ".cursor"));
    }),
    () => Effect.sync(() => vi.unstubAllEnvs()),
  );
  return home;
});
