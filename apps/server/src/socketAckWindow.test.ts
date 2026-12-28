import {
  AuthAdministrativeClientScopes,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ProjectedTurnItem,
  type ServerConfig,
  ThreadId,
  TurnItemId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import {
  encodeIdentityKey,
  generateIdentityKeypair,
  layerE2eeCrypto,
  SOCKET_E2EE_QUERY_PARAM,
  wrapClientSocketWithE2ee,
  wrapServerSocketWithE2ee,
} from "@t3tools/shared/socketE2ee";
import {
  joinSocketFrameParts,
  MAX_SOCKET_ACK_WINDOW,
  parseSocketAckWindow,
  SOCKET_ACK_WINDOW_QUERY_PARAM,
  splitLargeSocketFrames,
} from "@t3tools/shared/socketFrameParts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import { TestClock } from "effect/testing";
import { RpcClient, RpcGroup, RpcSerialization, RpcServer } from "effect/rpc";
import * as Socket from "effect/socket/Socket";
import * as SocketServer from "effect/socket/SocketServer";

import { PrimaryConnectionTarget } from "../../../packages/client-runtime/src/connection/model.ts";
import { makeWsRpcProtocolClient } from "../../../packages/client-runtime/src/rpc/protocol.ts";
import * as RpcSession from "../../../packages/client-runtime/src/rpc/session.ts";
import * as RpcAuthorization from "./auth/RpcAuthorization.ts";
import { streamThreadTranscript } from "./orchestration-v2/threadReads.ts";
import { withSocketHeartbeat } from "./socketHeartbeat.ts";
import { withOutputWindow } from "./terminal/OutputProtocol.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const SOCKET_URL = "ws://environment.example.test/ws";
const TARGET = new PrimaryConnectionTarget({
  environmentId: ENVIRONMENT_ID,
  label: "Test environment",
  httpBaseUrl: "http://environment.example.test",
  wsBaseUrl: "ws://environment.example.test",
});

const serverConfig = (wsAckWindow: number | undefined): ServerConfig => ({
  environment: {
    environmentId: ENVIRONMENT_ID,
    label: TARGET.label,
    platform: { os: "linux", arch: "x64" },
    serverVersion: "0.0.0-test",
    capabilities: {
      repositoryIdentity: true,
      ...(wsAckWindow === undefined ? {} : { wsAckWindow }),
    },
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie", "bearer-access-token"],
    sessionCookieName: "t3_session",
  },
  cwd: "/tmp/workspace",
  keybindingsConfigPath: "/tmp/workspace/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/tmp/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
    otlpLogsEnabled: false,
  },
  settings: DEFAULT_SERVER_SETTINGS,
});

const THREAD_ID = ThreadId.make("thread-1");
const NOW = DateTime.makeUnsafe("2026-12-25T00:00:00.000Z");
const transcriptRow = (index: number, outputBytes: number): OrchestrationV2ProjectedTurnItem => {
  const id = TurnItemId.make(`item-${index}`);
  return {
    position: index,
    visibility: "local",
    sourceThreadId: THREAD_ID,
    sourceItemId: id,
    item: {
      id,
      type: "command_execution",
      threadId: THREAD_ID,
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: index + 1,
      status: "completed",
      title: null,
      input: "cmd",
      output: "x".repeat(outputBytes),
      exitCode: 0,
      startedAt: NOW,
      completedAt: NOW,
      updatedAt: NOW,
    },
  };
};
// 100 rows of 64 KiB, one row larger than a part, and 40 small rows.
const TRANSCRIPT = {
  threadId: THREAD_ID,
  title: "Long thread",
  updatedAt: NOW,
  items: Array.from({ length: 141 }, (_, index) =>
    transcriptRow(index, index === 50 ? 512 * 1024 : index > 100 ? 1024 : 64 * 1024),
  ),
};

type Version = "old" | "new";
type Frame = string | Uint8Array;
const byteLength = (frame: Frame) =>
  typeof frame === "string" ? Buffer.byteLength(frame) : frame.byteLength;

/** The browser end of one connection. Frames cross at once. */
class PairedWebSocket {
  readyState = 0;
  binaryType = "arraybuffer";
  readonly toServer: Queue.Queue<Frame>;
  private readonly listeners = new Map<string, Set<(event: never) => void>>();

  constructor(toServer: Queue.Queue<Frame>) {
    this.toServer = toServer;
  }

  addEventListener(type: string, listener: (event: never) => void) {
    this.listeners.set(type, (this.listeners.get(type) ?? new Set()).add(listener));
  }
  removeEventListener(type: string, listener: (event: never) => void) {
    this.listeners.get(type)?.delete(listener);
  }
  emit(type: string, event: object) {
    for (const listener of this.listeners.get(type) ?? []) listener(event as never);
  }
  send(data: Frame) {
    Queue.offerUnsafe(this.toServer, data);
  }
  open() {
    this.readyState = 1;
    this.emit("open", { type: "open" });
  }
  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", { code, reason, type: "close" });
  }
}

const rpc = <Tag extends string>(tag: Tag) => {
  const found = WsRpcGroup.requests.get(tag);
  if (found === undefined) throw new Error(`Unknown RPC ${tag}`);
  return found as Extract<
    typeof WsRpcGroup extends RpcGroup.RpcGroup<infer R> ? R : never,
    { readonly _tag: Tag }
  >;
};

// One stream per kind of window: by count, opened only for `ackWindow` clients, and by bytes.
const TestGroup = RpcGroup.make(
  rpc(WS_METHODS.subscribeServerConfig),
  rpc(WS_METHODS.subscribeTerminalMetadata),
  rpc(WS_METHODS.terminalObserve),
  rpc(ORCHESTRATION_V2_WS_METHODS.getThreadTranscript),
);
const STREAMS = ["config", "metadata", "terminal"] as const;
type StreamName = (typeof STREAMS)[number];

const connect = Effect.fn("socketAckWindow.connect")(function* (options: {
  readonly server: Version;
  readonly client: Version;
  readonly e2ee: boolean;
  readonly updates: number;
}) {
  const keypair = yield* generateIdentityKeypair();
  const toServer = yield* Queue.unbounded<Frame>();
  const webSocket = new PairedWebSocket(toServer);
  const stats = {
    url: "",
    serverSilent: false,
    transcriptParts: 0,
    produced: { config: 0, metadata: 0, terminal: 0 },
    clientFrames: new Map<string, number>(),
    clientBytes: 0,
  };
  const count = (tag: string) =>
    stats.clientFrames.set(tag, (stats.clientFrames.get(tag) ?? 0) + 1);

  const rawServerSocket = Socket.make({
    reader: Effect.succeed({
      upgrade: () => Effect.die("unsupported"),
      pull: Effect.map(Queue.take(toServer), (frame) => {
        stats.clientBytes += byteLength(frame);
        return [frame] as const;
      }),
    }),
    writer: Effect.sync(() => {
      const write = (chunk: Frame | Socket.CloseEvent) =>
        Effect.sync(() => {
          if (stats.serverSilent) return;
          if (typeof chunk === "string") webSocket.emit("message", { data: chunk });
          else if (chunk instanceof Uint8Array)
            webSocket.emit("message", { data: Uint8Array.from(chunk).buffer });
        });
      return {
        write,
        writeAll: (chunks) => Effect.forEach(chunks, write, { discard: true }),
      };
    }),
  });

  /** Counts what the client sends by message, inside E2EE where it can be read. */
  const counting = (socket: Socket.Socket) =>
    Socket.make({
      reader: Effect.map(socket.reader, (reader) => ({
        upgrade: reader.upgrade,
        pull: Effect.tap(reader.pull, (frames) =>
          Effect.sync(() => {
            for (const frame of frames) count(/"_tag":"(\w+)"/.exec(String(frame))?.[1] ?? "?");
          }),
        ),
      })),
      writer: socket.writer,
    });

  const numbered = <A>(name: StreamName, event: (index: number) => A) =>
    Stream.range(1, options.updates).pipe(
      Stream.rechunk(1),
      Stream.map((index) => {
        stats.produced[name] = index;
        return event(index);
      }),
      // A live subscription stays open after its updates.
      Stream.concat(Stream.never),
    );
  const layerHandlers = TestGroup.toLayer({
    [WS_METHODS.subscribeServerConfig]: (input) => {
      // The session's own subscription gets the config; the test's one gets the updates.
      const snapshot = Stream.make({
        version: 1 as const,
        type: "snapshot" as const,
        config: serverConfig(options.server === "new" ? MAX_SOCKET_ACK_WINDOW : undefined),
      });
      return input.hostPressure === true
        ? numbered("config", (index) => ({
            version: 1 as const,
            type: "keybindingsUpdated" as const,
            payload: {
              keybindings: [],
              issues: [{ kind: "keybindings.malformed-config" as const, message: String(index) }],
            },
          }))
        : Stream.concat(snapshot, Stream.never);
    },
    [ORCHESTRATION_V2_WS_METHODS.getThreadTranscript]: () =>
      streamThreadTranscript(TRANSCRIPT).pipe(
        // Unlike `tap`, this keeps the chunks, which are the messages on the wire.
        Stream.mapArray((parts) => {
          stats.transcriptParts += parts.length;
          return parts;
        }),
      ),
    [WS_METHODS.subscribeTerminalMetadata]: () =>
      numbered("metadata", (index) => ({
        type: "remove" as const,
        threadId: "thread-1",
        terminalId: String(index),
      })),
    [WS_METHODS.terminalObserve]: () =>
      numbered("terminal", (index) => ({
        type: "output" as const,
        threadId: "thread-1",
        terminalId: "default",
        data: String(index).padEnd(16 * 1024, "x"),
      })),
  });

  // As the `/ws` route in ws.ts wraps each connection. An old server never reads `ackWindow`.
  const startServer = Effect.gen(function* () {
    const encrypted = options.e2ee
      ? yield* wrapServerSocketWithE2ee(rawServerSocket, {
          environmentId: ENVIRONMENT_ID,
          identitySeed: keypair.seed,
        })
      : rawServerSocket;
    const socket = withSocketHeartbeat(splitLargeSocketFrames(counting(encrypted)));
    const protocol = yield* RpcServer.makeProtocolSocketServer.pipe(
      Effect.provideService(SocketServer.SocketServer, {
        address: undefined as never,
        run: (handler) => Effect.andThen(handler(socket), Effect.never) as never,
      }),
    );
    const params = new URL(stats.url).searchParams;
    assert.equal(params.has(SOCKET_E2EE_QUERY_PARAM), options.e2ee && options.client === "new");
    const windowed =
      options.server === "new"
        ? withOutputWindow(protocol, {
            ackWindow: parseSocketAckWindow(params.get(SOCKET_ACK_WINDOW_QUERY_PARAM)),
          })
        : withOutputWindow(protocol);
    yield* RpcServer.make(TestGroup).pipe(
      Effect.provideService(RpcServer.Protocol, windowed),
      Effect.provide([layerHandlers, RpcAuthorization.layer(AuthAdministrativeClientScopes)]),
      Effect.forkScoped,
    );
  });

  const layerConstructor = Layer.succeed(Socket.WebSocketConstructor, (url) => {
    stats.url = url;
    return webSocket as unknown as globalThis.WebSocket;
  });
  const connected = Effect.gen(function* () {
    yield* TestClock.adjust(0);
    yield* startServer;
    webSocket.open();
    yield* TestClock.adjust(0);
  });

  if (options.client === "new") {
    const factory = yield* RpcSession.make().pipe(Effect.provide(layerConstructor));
    const session = yield* factory.connect({
      environmentId: ENVIRONMENT_ID,
      label: TARGET.label,
      httpBaseUrl: TARGET.httpBaseUrl,
      socketUrl: SOCKET_URL,
      httpAuthorization: null,
      target: TARGET,
      ...(options.e2ee ? { e2eeServerIdentityKey: encodeIdentityKey(keypair.publicKey) } : {}),
    });
    yield* connected;
    yield* session.ready;
    return { client: session.client, closed: Effect.exit(session.closed), stats, webSocket };
  }
  // What a client from before `ackWindow` runs: RpcClient's own pings and an Ack for every chunk.
  const closed = yield* Queue.unbounded<void>();
  const layerSocket = Layer.effect(
    Socket.Socket,
    Effect.gen(function* () {
      const socket = yield* Socket.Socket;
      return joinSocketFrameParts(
        options.e2ee
          ? yield* wrapClientSocketWithE2ee(socket, {
              environmentId: ENVIRONMENT_ID,
              expectedServerIdentityKey: keypair.publicKey,
            })
          : socket,
      );
    }),
  ).pipe(Layer.provide(Socket.layerWebSocket(SOCKET_URL)), Layer.provide(layerConstructor));
  const context = yield* Layer.build(
    Layer.effect(
      RpcClient.Protocol,
      RpcClient.makeProtocolSocket({
        pingTimeout: "15 seconds",
        retryTransientErrors: false,
        retryPolicy: Schedule.recurs(0),
        onPingTimeout: Effect.asVoid(Queue.offer(closed, undefined)),
      }),
    ).pipe(Layer.provide(layerSocket), Layer.provide(RpcSerialization.layerJson)),
  );
  yield* connected;
  const client = yield* makeWsRpcProtocolClient.pipe(Effect.provide(context));
  return { client, closed: Effect.exit(Queue.take(closed)), stats, webSocket };
});

type Connection = Effect.Success<ReturnType<typeof connect>>;

/** Reads one stream into `received`, waiting for `gate` before each update. */
const follow = (
  connection: Connection,
  name: StreamName,
  received: number[],
  gate: Latch.Latch,
) => {
  const push = (value: string) =>
    Effect.andThen(
      gate.await,
      Effect.sync(() => received.push(Number.parseInt(value, 10))),
    );
  const { client } = connection;
  switch (name) {
    case "config":
      return client[WS_METHODS.subscribeServerConfig]({ hostPressure: true }).pipe(
        Stream.runForEach((event) =>
          push(event.type === "keybindingsUpdated" ? (event.payload.issues[0]?.message ?? "") : ""),
        ),
      );
    case "metadata":
      return client[WS_METHODS.subscribeTerminalMetadata]({}).pipe(
        Stream.runForEach((event) => push(event.type === "remove" ? event.terminalId : "")),
      );
    case "terminal":
      return client[WS_METHODS.terminalObserve]({
        threadId: "thread-1",
        terminalId: "default",
      }).pipe(Stream.runForEach((event) => push(event.type === "output" ? event.data : "")));
  }
};

/** Every update takes several fibers to cross, so this runs them until no frame moves any more. */
const settle = Effect.fnUntraced(function* ({ stats }: Connection) {
  const moved = () =>
    [
      ...Object.values(stats.produced),
      ...stats.clientFrames.values(),
      stats.transcriptParts,
    ].reduce((a, b) => a + b, 0);
  for (let quiet = 0, before = moved(); quiet < 10;) {
    yield* TestClock.adjust(0);
    const now = moved();
    quiet = now === before ? quiet + 1 : 0;
    before = now;
  }
});

const COMBINATIONS = (["new", "old"] as const).flatMap((server) =>
  (["new", "old"] as const).flatMap((client) =>
    [false, true].map((e2ee) => ({ server, client, e2ee })),
  ),
);
const layerTest = Layer.merge(layerE2eeCrypto, RpcSerialization.layerJson);

describe("WebSocket Ack window", () => {
  it.effect.each(COMBINATIONS)(
    "delivers every update once and in order: $server server, $client client, e2ee=$e2ee",
    ({ server, client, e2ee }) =>
      Effect.gen(function* () {
        const updates = 101;
        const connection = yield* connect({ server, client, e2ee, updates });
        const { stats } = connection;
        const gate = yield* Latch.make(true);
        yield* settle(connection);
        const expected = Array.from({ length: updates }, (_, index) => index + 1);
        for (const name of STREAMS) {
          const acksBefore = stats.clientFrames.get("Ack") ?? 0;
          const received: number[] = [];
          yield* Effect.forkScoped(follow(connection, name, received, gate));
          yield* settle(connection);
          assert.deepEqual(received, expected);
          const batched = server === "new" && client === "new" && name !== "terminal";
          assert.equal(
            (stats.clientFrames.get("Ack") ?? 0) - acksBefore,
            batched ? Math.floor(updates / MAX_SOCKET_ACK_WINDOW) : updates,
            `${name} Acks`,
          );
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(COMBINATIONS)(
    "holds updates back from a slow reader: $server server, $client client, e2ee=$e2ee",
    ({ server, client, e2ee }) =>
      Effect.gen(function* () {
        const updates = 300;
        const connection = yield* connect({ server, client, e2ee, updates });
        for (const name of STREAMS) {
          const gate = yield* Latch.make(false);
          const received: number[] = [];
          yield* Effect.forkScoped(follow(connection, name, received, gate));
          yield* settle(connection);
          // The client holds the 16 updates it is reading and buffers 16 more. The server then
          // sends what its window holds, 8 updates or 64 terminal chunks, and keeps one ready.
          const held = connection.stats.produced[name];
          assert.isAtMost(held, 16 + 16 + (name === "terminal" ? 64 : 8) + 1);
          yield* TestClock.adjust("10 seconds");
          assert.equal(connection.stats.produced[name], held);
          assert.deepEqual(received, []);

          yield* gate.open;
          yield* settle(connection);
          assert.deepEqual(
            received,
            Array.from({ length: updates }, (_, index) => index + 1),
          );
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(COMBINATIONS)(
    "keeps an idle socket open and drops a silent one: $server server, $client client, e2ee=$e2ee",
    ({ server, client, e2ee }) =>
      Effect.gen(function* () {
        const connection = yield* connect({ server, client, e2ee, updates: 1 });
        const closed = yield* Effect.forkScoped(connection.closed);
        for (let second = 0; second < 120; second++) yield* TestClock.adjust("1 second");
        assert.isUndefined(closed.pollUnsafe());
        assert.isAtLeast(connection.stats.clientFrames.get("Ping") ?? 0, 23);

        connection.stats.serverSilent = true;
        let silentFor = 0;
        while (closed.pollUnsafe() === undefined && silentFor < 60) {
          yield* TestClock.adjust("1 second");
          silentFor += 1;
        }
        yield* Fiber.join(closed);
        // RpcClient only checks on its 5 s ticks, so an old client takes up to 20 s.
        assert.isAtMost(silentFor, client === "new" ? 15 : 20);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "sends a long transcript in parts that other responses pass and a cancel stops: e2ee=%s",
    (e2ee) =>
      Effect.gen(function* () {
        const connection = yield* connect({ server: "new", client: "new", e2ee, updates: 101 });
        const { client, stats } = connection;
        const read = client[ORCHESTRATION_V2_WS_METHODS.getThreadTranscript]({
          threadId: THREAD_ID,
        });
        const parts = yield* Effect.forkScoped(Stream.runCollect(read));
        yield* settle(connection);
        const received = yield* Fiber.join(parts);
        assert.deepEqual(
          received.flatMap((part) => part.items),
          TRANSCRIPT.items,
        );
        assert.equal(stats.transcriptParts, received.length);
        // Two rows of 64 KiB and their other fields exceed a part, so each large row goes alone.
        assert.equal(received.length, 101);
        assert.equal(received.at(-1)?.items.length, 41);

        // A reader that falls behind keeps most of the thread on the server.
        stats.transcriptParts = 0;
        const gate = yield* Latch.make(false);
        const slow = yield* Effect.forkScoped(Stream.runForEach(read, () => gate.await));
        yield* settle(connection);
        const sent = stats.transcriptParts;
        assert.isAtLeast(sent, 1);
        assert.isBelow(sent, received.length / 2);

        const updates: number[] = [];
        yield* Effect.forkScoped(follow(connection, "metadata", updates, yield* Latch.make(true)));
        yield* settle(connection);
        assert.equal(updates.length, 101);
        assert.equal(stats.transcriptParts, sent);

        yield* Fiber.interrupt(slow);
        yield* gate.open;
        yield* settle(connection);
        assert.equal(stats.clientFrames.get("Interrupt"), 1);
        assert.equal(stats.transcriptParts, sent);
      }).pipe(Effect.provide(layerTest)),
  );
});
