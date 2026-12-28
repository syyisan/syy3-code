// @effect-diagnostics nodeBuiltinImport:off -- Synchronous fingerprint and session identifiers.
import * as NodeCrypto from "node:crypto";

import type { McpStdioTransport } from "@t3tools/contracts";
import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { Catalog, type Connect, makeStdioRoute, type StdioServer } from "./StdioMcp.ts";

const stringify = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeCatalog = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      time: Schema.Number,
      revision: Schema.optionalKey(Schema.String),
      catalog: Catalog,
    }),
  ),
);

// Claude Code’s MCP_DISCOVERY_CACHE_MAX_STALE_S default.
const catalogMaxAgeMs = 4 * 60 * 60_000;
const catalogWrites = Semaphore.makeUnsafe(1);

const credentialUrl = /^[a-z][\w+.-]*:\/\/[^/]*@/i;
// Changes when a saved list means something else to a later version of T3.
const CATALOG_FORMAT = 2;
const trivialEnvValue = /^(?:0|1|true|false|trace|debug|info|warn|error|off)$/i;
const credentialName =
  /(?:TOKEN|KEY|PASSWORD|SECRET|AUTH|AUTHORIZATION|AUTH_CONFIG|DATABASE_URL|CONNECTION_STRING|DSN)$/i;
const volatileName =
  /^(?:PWD|OLDPWD|SHLVL|_|JOURNAL_STREAM|INVOCATION_ID|SYSTEMD_EXEC_PID|T3CODE_(?:THREAD_ID|CLAUDE_CLI)|CLAUDE_PROJECT_DIR|CLAUDE_CODE_(?:SESSION_ID|TASK_LIST_ID|PROMPT_CACHE_TTL|RESUME_REASON|RESUME_INTERRUPTED_TURN)|MCP_CONNECTION_NONBLOCKING)$/i;

/** The variables a server's tools can depend on, for a key that threads with equal ones share. */
const lastingVariables = (environment: NodeJS.ProcessEnv) =>
  Object.keys(environment)
    .filter((key) => !volatileName.test(key) && environment[key] !== undefined)
    .sort()
    .map((key) => [key, environment[key]]);

const digest = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(stringify(value)).digest("hex");

/** Finds commands as a process started in `cwd` would, where `PATH` can name folders relative to it. */
export const environmentIn = Effect.fn("StdioCatalog.environmentIn")(function* (
  environment: NodeJS.ProcessEnv,
  cwd: string,
) {
  const path = yield* Path.Path;
  const windows = (yield* HostProcess.Platform) === "win32";
  const delimiter = windows ? ";" : ":";
  // An empty entry means the current folder, except on Windows, which can also quote one.
  const isRelative = (folder: string) =>
    folder === "" ? !windows : !path.isAbsolute(folder.replace(/^"/, ""));
  return Object.fromEntries(
    Object.entries(environment).map(([key, value]) => [
      key,
      /^path$/i.test(key) && value
        ? value
            .split(delimiter)
            .map((folder) => (isRelative(folder) ? path.resolve(cwd, folder) : folder))
            .join(delimiter)
        : value,
    ]),
  );
});

/** Which file a command runs, so an updated program never gets the list of the one before it. */
const executableIdentity = Effect.fn("StdioCatalog.executableIdentity")(
  function* (command: string, cwd: string, env: NodeJS.ProcessEnv) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const found = /[\\/]/.test(command)
      ? path.resolve(cwd, command)
      : yield* resolveCommandPath(command, { env: yield* environmentIn(env, cwd) });
    if (found === null) return null;
    const file = yield* fs.realPath(found);
    const { size, mtime, ino } = yield* fs.stat(file);
    const modified = Option.map(mtime, (time) => time.getTime());
    return [file, String(size), Option.getOrNull(modified), String(Option.getOrNull(ino))];
  },
  Effect.orElseSucceed(() => null),
);

/** A route that answers from the tool list an earlier session saved, and saves what this one learns. */
export const openCatalogRoute = Effect.fn("StdioCatalog.openCatalogRoute")(function* (input: {
  readonly server: StdioServer;
  readonly session: McpProviderSessionConfig;
  readonly directory: string;
  /** Where the command runs. Its tools can depend on the files there. */
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly connect: Connect;
  readonly startupMs?: number;
}) {
  const { server, session, directory, cwd, environment, connect } = input;
  const { name, transport } = server;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const now = yield* Clock.currentTimeMillis;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const ensureDirectory = fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
  // Account, backend and tool selection can depend on arbitrary inherited variables.
  const hash = digest([
    CATALOG_FORMAT,
    session.providerInstanceId,
    yield* fs.realPath(cwd).pipe(Effect.orElseSucceed(() => cwd)),
    yield* executableIdentity(transport.command, cwd, environment),
    lastingVariables(environment),
    name,
    transport,
  ]);
  const file = path.join(directory, hash);
  const stale = file + ".stale";
  const readMarker = fs.readFileString(stale).pipe(Effect.orElseSucceed(() => undefined));
  let marker = yield* readMarker;
  const readCatalog = fs.readFileString(file).pipe(
    Effect.flatMap(decodeCatalog),
    Effect.orElseSucceed(() => undefined),
  );
  const saved = yield* readCatalog;
  const age = saved ? now - saved.time : Infinity;
  const catalog =
    marker === undefined &&
    age < catalogMaxAgeMs &&
    !Object.values(saved?.catalog.pages ?? {}).some(
      ({ result }) =>
        Predicate.isReadonlyObject(result) &&
        (result.nextCursor || (Array.isArray(result.tools) && !result.tools.length)),
    )
      ? saved?.catalog
      : undefined;
  let revision = saved?.revision;
  // A newer session can save a change and clear its marker before our reply arrives.
  const current = Effect.fn("StdioCatalog.current")(function* (expected: string | undefined) {
    return (yield* readMarker) === expected && (yield* readCatalog)?.revision === revision;
  });
  const forget = Effect.gen(function* () {
    if (yield* current(marker)) {
      yield* fs.remove(file);
      revision = undefined;
    }
  }).pipe(catalogWrites.withPermits(1), Effect.ignore);
  let savedTime = saved?.time;
  const save = Effect.fn("StdioCatalog.save")(function* (
    catalog: typeof Catalog.Type,
    expected: string | undefined,
    complete: boolean,
  ) {
    if (!(yield* current(expected))) return yield* Effect.fail("superseded catalog");
    const time = complete || savedTime === undefined ? yield* Clock.currentTimeMillis : savedTime;
    const next = NodeCrypto.randomUUID();
    const text = stringify({ time, revision: next, catalog });
    if (exposesSecret(stringify(catalog), transport, environment, session)) {
      yield* fs.remove(file, { force: true });
      revision = undefined;
      return yield* Effect.fail("sensitive catalog");
    }
    yield* ensureDirectory;
    const temp = file + "." + next;
    yield* fs.writeFileString(temp, text, { mode: 0o600, flag: "wx" });
    yield* fs.rename(temp, file);
    savedTime = time;
    revision = next;
    if (expected !== undefined && (yield* readMarker) === expected) {
      yield* fs.remove(stale, { force: true });
      if (marker === expected) marker = undefined;
    }
  }, catalogWrites.withPermits(1));
  return yield* makeStdioRoute(
    server,
    (push) =>
      connect((event) => {
        if (event.method?.endsWith("/list_changed")) {
          marker = NodeCrypto.randomUUID();
          runFork(
            ensureDirectory.pipe(
              Effect.andThen(fs.writeFileString(stale, marker, { mode: 0o600 })),
              catalogWrites.withPermits(1),
              Effect.ignore,
            ),
          );
        }
        push(event);
      }),
    catalog,
    () => NodeCrypto.randomUUID(),
    forget,
    input.startupMs,
    (value, complete) => save(value, marker, complete),
  );
});

export const cleanStdioCatalogs = Effect.fn("StdioCatalog.clean")(
  function* (directory: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cutoff = (yield* Clock.currentTimeMillis) - catalogMaxAgeMs;
    for (const name of yield* fs.readDirectory(directory)) {
      if (!/^[a-f0-9]{64}(?:\.(?:stale|[a-f0-9-]{36}))?$/.test(name)) continue;
      const file = path.join(directory, name);
      const stat = yield* fs.stat(file).pipe(Effect.option);
      const modified = Option.flatMap(stat, ({ mtime }) => mtime);
      if (Option.isSome(modified) && modified.value.getTime() <= cutoff) {
        yield* fs.remove(file).pipe(Effect.ignore);
      }
    }
  },
  (effect) => Effect.ignore(effect),
);

function exposesSecret(
  text: string,
  transport: McpStdioTransport,
  env: NodeJS.ProcessEnv,
  session: McpProviderSessionConfig,
) {
  const secrets = [
    ...transport.args.flatMap((arg, i, args) => {
      const header =
        arg === "--header" ? args[i + 1] : arg.startsWith("--header=") ? arg.slice(9) : undefined;
      if (header) {
        const value = header.replace(/^[^:]*:\s*/, "");
        return [value, value.replace(/^Bearer /i, "")];
      }
      const value = arg.replace(/^--?[^=]+=/, "");
      const assignment = /^([A-Za-z_][A-Za-z_0-9]*)=(.+)$/.exec(value);
      if (assignment && credentialName.test(assignment[1]!)) return [assignment[2]];
      const flag =
        /^--?(?:[^=]*(?:key|token|password|secret|auth|authorization|bearer|pat)|k)(?:=(.*))?$/i.exec(
          arg,
        );
      return flag ? [flag[1] ?? args[i + 1]] : credentialUrl.test(value) ? [value] : [];
    }),
    session.authorizationHeader.replace(/^Bearer /, ""),
    env.CLAUDE_CODE_SESSION_ID,
    ...(session.tools?.servers.flatMap((s) =>
      s.transport.type === "http"
        ? s.transport.headers.flatMap(({ value }) => [value, value.replace(/^Bearer /i, "")])
        : [],
    ) ?? []),
    ...transport.env.flatMap(({ value, sensitive }) =>
      !sensitive && (trivialEnvValue.test(value) || /^[a-z]{1,12}$/i.test(value)) ? [] : [value],
    ),
    ...Object.entries(env).flatMap(([key, s]) =>
      s && !trivialEnvValue.test(s) && (credentialName.test(key) || credentialUrl.test(s))
        ? [s]
        : [],
    ),
  ];
  return secrets.some((s) => s && text.includes(JSON.stringify(s).slice(1, -1)));
}
