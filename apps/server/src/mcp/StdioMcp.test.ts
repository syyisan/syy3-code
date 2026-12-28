import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as TestClock from "effect/testing/TestClock";

import { makeStdioRoute } from "./StdioMcp.ts";

const rpc = (method: string, id = 1, params: object = {}) =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params });

/** A wait that a regression would leave hanging. */
const soon = <A, E, R>(wait: Effect.Effect<A, E, R>) =>
  wait.pipe(Effect.timeout("10 seconds"), TestClock.withLive);

it.effect("limits cold starts to Claude's stdio probe and fallback despite HTTP retries", () =>
  Effect.gen(function* () {
    for (const exits of [true, false]) {
      let starts = 0;
      const probing = Promise.withResolvers<void>();
      const route = yield* makeStdioRoute(
        {
          name: "files",
          transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
        },
        () => {
          starts++;
          return {
            closed: exits,
            stopped: Promise.resolve(),
            close() {},
            send() {},
            initialize: async () => ({}),
            ask: async () => {
              if (exits) throw new Error("exited");
              probing.resolve();
              return new Promise<never>(() => {});
            },
          };
        },
        undefined,
        () => "session",
        Effect.void,
      );
      const post = (method: string) =>
        route.handle("POST", undefined, new TextEncoder().encode(rpc(method)));
      if (!exits) {
        const request = yield* post("server/discover").pipe(Effect.forkChild);
        yield* Effect.promise(() => probing.promise);
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(request);
      }
      for (let i = 0; i < 4; i++) {
        for (const method of ["server/discover", "initialize"]) yield* post(method);
      }
      assert.equal(starts, exits ? 2 : 1);
      route.close();
    }
  }),
);

it.effect("starts a slow server again when it refuses initialize after a dropped probe", () =>
  Effect.gen(function* () {
    // A server of both protocols uses the one its first request asked for.
    for (const dual of [true, false]) {
      let starts = 0;
      let closes = 0;
      const probing = Promise.withResolvers<void>();
      const route = yield* makeStdioRoute(
        {
          name: "files",
          transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
        },
        () => {
          starts++;
          let modern = false;
          return {
            closed: false,
            stopped: Promise.resolve(),
            close() {
              closes++;
            },
            send() {},
            initialize: async () => ({}),
            ask: async ({ method }) => {
              if (method !== "server/discover")
                return modern
                  ? { error: { code: -32022, message: "initialize is not accepted" } }
                  : { result: { capabilities: {} } };
              modern = dual;
              probing.resolve();
              return new Promise<never>(() => {});
            },
          };
        },
        undefined,
        () => "session",
        Effect.void,
      );
      const post = (method: string) =>
        route.handle("POST", undefined, new TextEncoder().encode(rpc(method)));
      const probe = yield* post("server/discover").pipe(Effect.forkChild);
      yield* Effect.promise(() => probing.promise);
      yield* Fiber.interrupt(probe);
      const response = HttpServerResponse.toWeb(yield* post("initialize"));
      assert.strictEqual(response.status, 200);
      assert.include(yield* Effect.promise(() => response.text()), '"result"');
      assert.strictEqual(starts, dual ? 2 : 1);
      assert.strictEqual(closes, dual ? 1 : 0);
      route.close();
    }
  }),
);

it.effect("replaces empty and partial tool lists when the server finishes loading", () =>
  Effect.gen(function* () {
    for (const initial of [[], [{ name: "early" }]]) {
      const full = [{ name: "early" }, { name: "late" }];
      let notify = () => {};
      let tools = initial;
      let saved: unknown;
      const route = yield* makeStdioRoute(
        {
          name: "files",
          transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
        },
        (push) => {
          notify = () => push({ method: "notifications/tools/list_changed" });
          return {
            closed: false,
            stopped: Promise.resolve(),
            close: () => {},
            send: () => {},
            initialize: async () => ({}),
            ask: async ({ method }) => ({
              result: method === "initialize" ? { capabilities: { tools: {} } } : { tools },
            }),
          };
        },
        undefined,
        () => "session",
        Effect.sync(() => {
          saved = undefined;
        }),
        30_000,
        (catalog) =>
          Effect.sync(() => {
            saved = catalog.pages['["tools/list",null]'];
          }),
      );
      const post = (method: string, id: number) =>
        route.handle(
          "POST",
          method === "initialize" ? undefined : "session",
          new TextEncoder().encode(rpc(method, id)),
        );
      yield* post("initialize", 1);
      yield* post("tools/list", 2);
      if (!initial.length) assert.isUndefined(saved);
      notify();
      tools = full;
      yield* post("tools/list", 3);
      assert.deepEqual(saved, { result: { tools: full } });
      tools = initial;
      yield* route.reset;
      yield* post("initialize", 4);
      const list = HttpServerResponse.toWeb(yield* post("tools/list", 5));
      assert.include(yield* Effect.promise(() => list.text()), "late");
      yield* route.reconnect;
      yield* post("initialize", 6);
      const reloaded = HttpServerResponse.toWeb(yield* post("tools/list", 7));
      assert.include(
        yield* Effect.promise(() => reloaded.text()),
        JSON.stringify({ tools: initial }),
      );
      route.close();
    }
  }),
);

it.effect("drops cancelled and disconnected calls during a shared stdio handshake", () =>
  Effect.gen(function* () {
    const started = Promise.withResolvers<void>();
    const handshake = Promise.withResolvers<void>();
    const calls: unknown[] = [];
    let sequence = 0;
    const route = yield* makeStdioRoute(
      {
        name: "files",
        transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
      },
      () => ({
        closed: false,
        stopped: Promise.resolve(),
        send: (message) => calls.push(message.method),
        close: () => {},
        initialize: async () => {
          started.resolve();
          await handshake.promise;
          return {};
        },
        ask: async (message) => {
          calls.push(message.id);
          return { result: {} };
        },
      }),
      { stateless: false, handshake: { capabilities: {} }, pages: {} },
      () => String(++sequence),
      Effect.void,
    );
    const encode = (body: string) => new TextEncoder().encode(body);
    const init = encode(rpc("initialize"));
    yield* route.handle("POST", undefined, init);
    const call = (id: number) =>
      route
        .handle("POST", "1", encode(rpc("tools/call", id)))
        .pipe(Effect.forkChild({ startImmediately: true }));
    const cancelled = yield* call(1);
    yield* Effect.promise(() => started.promise);
    const disconnected = yield* call(2);
    const active = yield* call(3);
    yield* route.handle(
      "POST",
      "1",
      encode(
        JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/cancelled",
          params: { requestId: 1 },
        }),
      ),
    );
    const response = HttpServerResponse.toWeb(yield* soon(Fiber.join(cancelled)));
    assert.include(yield* Effect.promise(() => response.text()), "cancelled");
    yield* Fiber.interrupt(disconnected);
    handshake.resolve();
    yield* Fiber.join(active);
    assert.deepEqual(calls, [3]);
    yield* route.handle("DELETE", "1", undefined);
    const reopened = yield* route.handle("POST", undefined, init);
    assert.strictEqual(reopened.headers["mcp-session-id"], "2");
    const fresh = yield* route.handle("POST", undefined, init);
    assert.strictEqual(fresh.headers["mcp-session-id"], "3");
    assert.strictEqual((yield* route.handle("GET", "2", undefined)).status, 404);
    route.close();
  }),
);

it.effect("restarts exited MCP commands but holds failed starts until reconnect", () =>
  Effect.gen(function* () {
    let starts = 0;
    const route = yield* makeStdioRoute(
      {
        name: "files",
        transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
      },
      () => {
        starts++;
        let closed = false;
        return {
          get closed() {
            return closed;
          },
          stopped: Promise.resolve(),
          close() {
            closed = true;
          },
          send() {},
          initialize: async () => {
            if (starts === 3) throw new Error("startup failed");
            return {};
          },
          async ask() {
            closed = true;
            return { result: { content: [] } };
          },
        };
      },
      { stateless: false, handshake: { capabilities: {} }, pages: {} },
      () => "session",
      Effect.void,
    );
    const post = (method: string) =>
      route.handle(
        "POST",
        method === "initialize" ? undefined : "session",
        Buffer.from(rpc(method)),
      );
    yield* post("initialize");
    for (const expected of [1, 2]) {
      const reply = HttpServerResponse.toWeb(yield* post("tools/call"));
      assert.include(yield* Effect.promise(() => reply.text()), "content");
      assert.equal(starts, expected);
    }
    yield* post("tools/call");
    assert.isTrue(route.failed());
    const failed = HttpServerResponse.toWeb(yield* post("tools/call"));
    assert.include(yield* Effect.promise(() => failed.text()), "Restart agent session");
    assert.equal(starts, 3);
    yield* route.reconnect;
    assert.isFalse(route.failed());
    yield* post("initialize");
    assert.equal(starts, 4);
    route.close();
  }),
);

it.effect("ends the stdio startup deadline when the handshake completes", () =>
  Effect.gen(function* () {
    const calling = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    const route = yield* makeStdioRoute(
      {
        name: "files",
        transport: { type: "stdio", command: "files-mcp", args: [], env: [] },
      },
      () => ({
        closed: false,
        stopped: Promise.resolve(),
        send: () => {},
        close: () => done.reject(new Error("MCP server stopped")),
        initialize: async () => ({}),
        ask: async () => {
          calling.resolve();
          await done.promise;
          return {
            jsonrpc: "2.0",
            id: 1,
            result: { content: [{ type: "text", text: "finished" }] },
          };
        },
      }),
      { stateless: false, handshake: { capabilities: {} }, pages: {} },
      () => "session",
      Effect.void,
    );
    const body = (method: string) => new TextEncoder().encode(rpc(method));
    yield* route.handle("POST", undefined, body("initialize"));
    const call = yield* route.handle("POST", "session", body("tools/call")).pipe(Effect.forkChild);
    yield* Effect.promise(() => calling.promise);
    yield* TestClock.adjust("35 seconds");
    done.resolve();
    const response = HttpServerResponse.toWeb(yield* Fiber.join(call));
    assert.include(yield* Effect.promise(() => response.text()), "finished");
    route.close();
  }),
);

it.effect("starts a command again only once the one before it has stopped", () =>
  Effect.gen(function* () {
    const stopped = Promise.withResolvers<void>();
    const waiting = Promise.withResolvers<void>();
    const first = {
      closed: false,
      get stopped() {
        waiting.resolve();
        return stopped.promise;
      },
    };
    let starts = 0;
    const route = yield* makeStdioRoute(
      { name: "files", transport: { type: "stdio", command: "files-mcp", args: [], env: [] } },
      () => {
        const connection = starts++ === 0 ? first : { closed: false, stopped: Promise.resolve() };
        return {
          get closed() {
            return connection.closed;
          },
          get stopped() {
            return connection.stopped;
          },
          close: () => {},
          send: () => {},
          initialize: async () => ({}),
          ask: async () => ({ result: { content: [] } }),
        };
      },
      { stateless: false, handshake: { capabilities: {} }, pages: {} },
      () => "session",
      Effect.void,
    );
    const post = (method: string, id = 1) =>
      route.handle(
        "POST",
        method === "initialize" ? undefined : "session",
        new TextEncoder().encode(rpc(method, id)),
      );
    yield* post("initialize");
    yield* post("tools/call", 2);
    // Its output ended, but it is still in its grace.
    first.closed = true;
    const next = yield* post("tools/call", 3).pipe(Effect.forkChild({ startImmediately: true }));
    yield* soon(Effect.promise(() => waiting.promise));
    assert.strictEqual(starts, 1);
    stopped.resolve();
    const response = HttpServerResponse.toWeb(yield* Fiber.join(next));
    assert.include(yield* Effect.promise(() => response.text()), "content");
    assert.strictEqual(starts, 2);
    route.close();
  }),
);

it.effect("an idle stop leaves a command alone while it starts or answers a call", () =>
  Effect.gen(function* () {
    const initialized = Promise.withResolvers<Record<string, unknown>>();
    const answered = Promise.withResolvers<{ result: Record<string, unknown> }>();
    const starting = Promise.withResolvers<void>();
    const calling = Promise.withResolvers<void>();
    let closed = false;
    const route = yield* makeStdioRoute(
      { name: "files", transport: { type: "stdio", command: "files-mcp", args: [], env: [] } },
      () => ({
        get closed() {
          return closed;
        },
        stopped: Promise.resolve(),
        close: () => void (closed = true),
        send: () => {},
        initialize: () => {
          starting.resolve();
          return initialized.promise;
        },
        ask: () => {
          calling.resolve();
          return answered.promise;
        },
      }),
      { stateless: false, handshake: { capabilities: {} }, pages: {} },
      () => "session",
      Effect.void,
    );
    const post = (method: string) =>
      route.handle("POST", "session", new TextEncoder().encode(rpc(method)));
    yield* post("initialize");
    const call = yield* post("tools/call").pipe(Effect.forkChild({ startImmediately: true }));
    yield* Effect.promise(() => starting.promise);
    route.stop();
    assert.isFalse(closed, "starting");
    initialized.resolve({});
    yield* Effect.promise(() => calling.promise);
    route.stop();
    assert.isFalse(closed, "answering");
    answered.resolve({ result: { content: [] } });
    yield* Fiber.join(call);
    route.stop();
    assert.isTrue(closed, "idle");
  }),
);
