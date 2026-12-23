import * as NodePath from "@effect/platform-node/NodePath";
import { describe, it } from "@effect/vitest";
import * as NodeOS from "node:os";
import * as NodeUtil from "node:util";
import { assert } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redactable from "effect/Redactable";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";

import * as EnvironmentAuth from "./auth/EnvironmentAuth.ts";
import * as ServerConfig from "./config.ts";
import * as ExternalLauncher from "./process/externalLauncher.ts";
import * as ServerLogger from "./serverLogger.ts";
import { openStartupBrowser } from "./serverRuntimeStartup.ts";

const layerConfig = (overrides: Partial<ServerConfig.ServerConfig["Service"]> = {}) =>
  Layer.effect(
    ServerConfig.ServerConfig,
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const baseDir = path.join(NodeOS.tmpdir(), "t3-server-logger-test");
      const derivedPaths = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
      return ServerConfig.make({
        logLevel: "Info",
        cwd: baseDir,
        baseDir,
        ...derivedPaths,
        mode: "web",
        autoBootstrapProjectFromCwd: false,
        logWebSocketEvents: false,
        tailscaleServeEnabled: false,
        tailscaleServePort: 443,
        port: 0,
        host: undefined,
        desktopBootstrapToken: undefined,
        desktopHostFd: undefined,
        desktopHostControlFd: undefined,
        resourceMonitorPath: undefined,
        staticDir: undefined,
        devUrl: undefined,
        devAllowedOrigins: [],
        noBrowser: false,
        startupPresentation: "browser",
        ...overrides,
      });
    }),
  ).pipe(Layer.provide(NodePath.layer));

const printThroughConsole = (fields: object) =>
  Effect.gen(function* () {
    const printed: Array<string> = [];
    const testConsole = {
      ...globalThis.console,
      log: (...args: ReadonlyArray<unknown>) => {
        printed.push(NodeUtil.format(...args));
      },
    } satisfies Console.Console;
    yield* Effect.logWarning("pull request watch check failed", fields).pipe(
      Effect.provide(ServerLogger.layer.pipe(Layer.provide(layerConfig({})))),
      Effect.provideService(Console.Console, testConsole),
    );
    return printed.join("\n");
  });

describe("ServerLoggerLive", () => {
  it.effect("prints a cause passed as a log field instead of collapsing it", () =>
    Effect.gen(function* () {
      const output = yield* printThroughConsole({
        threadId: "thread-1",
        cause: Cause.fail(new Error("gh: HTTP 502 from api.github.com")),
      });

      assert.include(output, "threadId: 'thread-1'");
      assert.include(output, "gh: HTTP 502 from api.github.com");
      assert.notInclude(output, "[Object]");
    }),
  );

  // regression: #16642 logs printed causes as [Object]
  it.effect("leaves getters uncalled while printing a cause field", () =>
    Effect.gen(function* () {
      const output = yield* printThroughConsole({
        cause: Cause.fail(new Error("upstream refused")),
        get detail(): string {
          throw new Error("getter must not run");
        },
      });

      assert.include(output, "upstream refused");
      assert.notInclude(output, "getter must not run");
    }),
  );

  it.effect("leaves a message with its own redaction hook to that hook", () =>
    Effect.gen(function* () {
      const output = yield* printThroughConsole({
        token: "secret-token-value",
        cause: Cause.fail(new Error("upstream refused")),
        [Redactable.symbolRedactable](this: { readonly cause: unknown }) {
          return { token: "<redacted>", cause: Cause.isCause(this.cause) ? "cause" : "missing" };
        },
      });

      assert.include(output, "token: '<redacted>'");
      assert.include(output, "cause: 'cause'");
      assert.notInclude(output, "secret-token-value");
    }),
  );

  it.effect("prints the pairing URL and opens the browser on the server's own URL", () =>
    Effect.gen(function* () {
      const launched: Array<string> = [];
      yield* openStartupBrowser.pipe(
        Effect.provide(
          Layer.mergeAll(
            layerConfig({ host: "localhost", port: 3773 }),
            Layer.mock(EnvironmentAuth.EnvironmentAuth)({
              issueStartupPairingUrl: (baseUrl) =>
                Effect.succeed(`${baseUrl}/pair#token=PAIRTOKEN7Q4K9`),
            }),
            Layer.mock(ExternalLauncher.ExternalLauncher)({
              launchBrowser: (target) => Effect.sync(() => void launched.push(target)),
            }),
          ),
        ),
      );

      // Another OS account can read a launcher's command line, so the token stays off it.
      assert.deepStrictEqual(launched, ["http://localhost:3773"]);
      const printed = (yield* TestConsole.logLines).map((line) =>
        Array.isArray(line) ? line.join(" ") : String(line),
      );
      assert.isTrue(
        printed.some((line) =>
          line.includes("pairingUrl: http://localhost:3773/pair#token=PAIRTOKEN7Q4K9"),
        ),
      );
    }).pipe(Effect.provide(TestConsole.layer)),
  );
});
