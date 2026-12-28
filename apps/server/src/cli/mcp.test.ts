// @effect-diagnostics nodeBuiltinImport:off - CLI integration exercises the Node HTTP boundary.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import { makeCli } from "../binCli.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";

const DESCRIPTOR = {
  environmentId: "environment-mcp-url",
  label: "MCP URL test",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "0.0.0",
  capabilities: { repositoryIdentity: true },
};

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "mcp url",
  (it) => {
    const run = Effect.fnUntraced(function* (options: {
      readonly host?: string;
      readonly recorded?: boolean;
      readonly reply?: unknown;
      readonly args?: ReadonlyArray<string>;
    }) {
      const requests: Array<{ readonly line: string; readonly authorization: string | undefined }> =
        [];
      const server = yield* Effect.acquireRelease(
        Effect.callback<NodeHttp.Server>((resume) => {
          const listening = NodeHttp.createServer((request, response) => {
            requests.push({
              line: `${request.method} ${request.url}`,
              authorization: request.headers.authorization,
            });
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify(options.reply ?? DESCRIPTOR));
          });
          listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
        }),
        (listening) => Effect.sync(() => listening.close()),
      );
      const address = server.address();
      if (address === null || typeof address === "string") {
        return yield* Effect.die(new Error("Expected a TCP address"));
      }
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-mcp-url-test-" });
      if (options.recorded !== false) {
        yield* persistServerRuntimeState({
          path: `${baseDir}/userdata/server-runtime.json`,
          state: yield* makePersistedServerRuntimeState({
            config: { host: options.host ?? "0.0.0.0", devUrl: undefined },
            port: address.port,
          }),
        });
      }
      const failure = yield* Command.runWith(makeCli(), { version: "0.0.0" })([
        "mcp",
        "url",
        "--base-dir",
        baseDir,
        ...(options.args ?? []),
      ]).pipe(
        Effect.as(null),
        Effect.catch((error) => Effect.succeed(String(error))),
      );
      const url = `http://127.0.0.1:${address.port}/mcp`;
      return { failure, requests, url, lines: yield* TestConsole.logLines };
    });
    const provideCli = Effect.provide(
      Layer.mergeAll(
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
        Layer.fresh(TestConsole.layer),
        Layer.succeed(HostProcess.Environment, {}),
      ),
    );

    it.effect("prints only the running server's URL, without signing in to it", () =>
      Effect.gen(function* () {
        const { failure, requests, url, lines } = yield* run({});
        assert.isNull(failure);
        assert.deepEqual(lines, [url]);
        assert.deepEqual(requests, [
          { line: "GET /.well-known/t3/environment", authorization: undefined },
        ]);
      }).pipe(Effect.scoped, provideCli),
    );

    it.effect("prints the URL as JSON", () =>
      Effect.gen(function* () {
        const { url, lines } = yield* run({ args: ["--json"] });
        assert.deepEqual(JSON.parse(lines.join("\n")), { url });
      }).pipe(Effect.scoped, provideCli),
    );

    it.effect.each([
      { name: "no server runs", options: { recorded: false }, message: "No running" },
      {
        name: "agents could not sign in at its address",
        options: { host: "192.0.2.1" },
        message: "requires HTTPS or localhost",
      },
      {
        name: "something else answers on its port",
        options: { reply: { ok: true } },
        message: "Could not reach",
      },
    ])("fails without a URL when $name", ({ options, message }) =>
      Effect.gen(function* () {
        const { failure, lines } = yield* run(options);
        assert.include(failure, message);
        assert.deepEqual(lines, []);
      }).pipe(Effect.scoped, provideCli),
    );
  },
);
