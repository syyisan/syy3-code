import { EnvironmentHttpApi } from "@t3tools/contracts";
import { APP_NAME } from "@t3tools/shared/appIdentity";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as Console from "effect/Console";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag } from "effect/cli";
import { FetchHttpClient } from "effect/http";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import { createLocalCliMtlsFetch } from "../auth/MtlsServer.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { plainError } from "./plainError.ts";
import { printJson } from "./thread.ts";

const PROBE_TIMEOUT = Duration.seconds(5);

class McpUrlUnavailableError extends Schema.TaggedError<McpUrlUnavailableError>()(
  "McpUrlUnavailableError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  readonly [plainError] = this.cause === undefined;
}

const mcpUrlCommand = Command.make("url", {
  ...projectLocationFlags,
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Emit JSON instead of human-readable output."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Print the MCP URL of the running server on this machine."),
  Command.withHandler(
    Effect.fn("cli.mcp.url")(function* (flags) {
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
        quietLogs: true,
        leaveDirectories: true,
      });
      const running = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath).pipe(
        Effect.provideService(References.MinimumLogLevel, "None"),
      );
      if (Option.isNone(running)) {
        return yield* new McpUrlUnavailableError({
          message: `No running ${APP_NAME} server uses ${config.baseDir}. Start ${APP_NAME}, then retry.`,
        });
      }
      const local = new URL(running.value.origin);
      const mtls = local.protocol === "https:";
      if (!mtls && !isLocalLoopbackHost(local.hostname)) {
        return yield* new McpUrlUnavailableError({
          message:
            "MCP sign-in requires HTTPS or localhost, and this server listens only on a plain HTTP address.",
        });
      }
      // The recorded process can be alive while its port answers for something else.
      yield* Effect.gen(function* () {
        const mtlsFetch = mtls
          ? yield* Effect.acquireRelease(
              Effect.sync(() => createLocalCliMtlsFetch(config.mtlsDir)),
              (handle) =>
                handle ? Effect.promise(() => handle.close()).pipe(Effect.ignore) : Effect.void,
            )
          : undefined;
        const request = HttpApiClient.make(EnvironmentHttpApi, { baseUrl: local.origin }).pipe(
          Effect.flatMap((client) => client.metadata.descriptor()),
          Effect.provide(FetchHttpClient.layer),
        );
        yield* mtlsFetch === undefined
          ? request
          : request.pipe(Effect.provideService(FetchHttpClient.Fetch, mtlsFetch.fetch));
      }).pipe(
        Effect.scoped,
        Effect.timeout(PROBE_TIMEOUT),
        Effect.mapError(
          (cause) =>
            new McpUrlUnavailableError({
              message: `Could not reach the running ${APP_NAME} server.`,
              cause,
            }),
        ),
      );
      yield* Console.error(
        mtls
          ? "This server accepts only clients that have one of its client certificates."
          : "Only agents on this machine can reach this URL.",
      );
      const url = `${local.origin}/mcp`;
      yield* flags.json ? printJson({ url }) : Console.log(url);
    }),
  ),
);

export const mcpCommand = Command.make("mcp").pipe(
  Command.withDescription("Connect outside agents to this environment over MCP."),
  Command.withSubcommands([mcpUrlCommand]),
);
