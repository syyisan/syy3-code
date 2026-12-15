// oxlint-disable effecttsgo/node-builtin-import -- Parks libuv workers on FIFOs and reads raw HTTP statuses.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";

import * as ServerHttp from "./http.ts";

// Blocks each of Node's 4 default libuv workers in open() on a FIFO, as a pending macOS privacy prompt does.
const wedgeLibuvPool = Effect.acquireRelease(
  Effect.sync(() => {
    const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-libuv-wedge-"));
    const fifos = Array.from({ length: 4 }, (_, index) => NodePath.join(dir, `fifo-${index}`));
    for (const fifo of fifos) NodeChildProcess.execFileSync("mkfifo", [fifo]);
    for (const fifo of fifos) NodeFS.open(fifo, "r", () => {});
    return { dir, fifos };
  }),
  ({ dir, fifos }) =>
    Effect.sync(() => {
      // Opening read-write never blocks on Linux and releases the parked reader.
      for (const fifo of fifos) NodeFS.closeSync(NodeFS.openSync(fifo, "r+"));
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }),
);

const status = (url: string, headers: Record<string, string>) =>
  Effect.callback<number>((resume) => {
    const request = NodeHttp.get(url, { agent: false, headers }, (response) => {
      response.resume();
      response.once("end", () => resume(Effect.succeed(response.statusCode ?? 0)));
    });
    request.once("error", () => {});
    return Effect.sync(() => request.destroy());
  });

describe("HTTP compression with a starved libuv pool", () => {
  it.live.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "still answers /.well-known/t3/environment to clients that accept gzip",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const descriptor = JSON.stringify({
            capabilities: Array.from({ length: 80 }, (_, index) => `capability-${index}`),
            label: "Environment descriptor large enough to cross the 1024 B minimum size",
          });
          expect(Buffer.byteLength(descriptor)).toBeGreaterThan(1024);

          const layerRoutes = Layer.mergeAll(
            HttpRouter.add(
              "GET",
              "/.well-known/t3/environment",
              HttpServerResponse.text(descriptor, { contentType: "application/json" }),
            ),
            ServerHttp.layerHttpCompression,
          ).pipe(Layer.provideMerge(NodeHttpPlatform.layer));
          const services = yield* Layer.build(
            HttpRouter.serve(layerRoutes, { disableListenLog: true, disableLogger: true }).pipe(
              Layer.provideMerge(NodeHttpServer.layerTest),
            ),
          );
          const address = Context.get(services, HttpServer.HttpServer).address;
          if (address._tag === "UnixPathAddress") return yield* Effect.die("expected TCP address");
          const url = `http://127.0.0.1:${address.port}/.well-known/t3/environment`;

          yield* wedgeLibuvPool;
          const plain = yield* status(url, {}).pipe(Effect.timeoutOption("2 seconds"));
          expect(Option.getOrUndefined(plain)).toBe(200);
          const gzip = yield* status(url, { "accept-encoding": "gzip" }).pipe(
            Effect.timeoutOption("2 seconds"),
          );
          expect(Option.getOrUndefined(gzip)).toBe(200);
        }),
      ),
  );
});
