// @effect-diagnostics nodeBuiltinImport:off processEnvInEffect:off -- Compares a real home byte for byte around real CLI processes.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeURL from "node:url";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE } from "@t3tools/contracts";
import { migrationManifest } from "@t3tools/shared/databaseMigrationHistory";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ProcessRunner from "./processRunner.ts";
import * as ServerOwnership from "./serverOwnership.ts";

type History = ReadonlyArray<readonly [number, string]>;
// M3 Code gives its migrations through 138 the number and name they have here.
const m3History: History = migrationManifest.filter(([id]) => id <= 138);
const upstreamHistory: History = [
  ...migrationManifest.filter(([id]) => id <= 80),
  [81, "ProjectionMessageSearchText"],
];

function writeUpstreamState(stateDir: string, history: History) {
  NodeFS.mkdirSync(stateDir, { recursive: true });
  using database = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "statev2.sqlite"));
  database.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)");
  const insert = database.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
  for (const [id, name] of history) insert.run(id, name);
}

const snapshot = (root: string) =>
  NodeFS.readdirSync(root, { recursive: true, withFileTypes: true })
    .map((entry) => {
      const file = NodePath.join(entry.parentPath, entry.name);
      return entry.isFile() ? [file, NodeFS.readFileSync(file, "base64")] : [file];
    })
    .toSorted();

const tempHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-upstream-home-" }));
});

it.live.each([
  { app: "T3 Code", args: ["serve"], history: upstreamHistory },
  { app: "M3 Code", args: ["serve"], history: m3History },
  { app: "T3 Code", args: ["start", "--no-browser"], history: upstreamHistory },
  { app: "T3 Code", args: ["service", "install"], history: upstreamHistory },
  { app: "T3 Code", args: ["theme", "clear"], history: upstreamHistory },
  { app: "T3 Code", args: ["pair"], history: upstreamHistory },
])("$args refuses $app's own home and changes nothing in it", ({ args, history }) =>
  Effect.gen(function* () {
    const home = yield* tempHome;
    const upstream = NodePath.join(home, ".t3");
    writeUpstreamState(NodePath.join(upstream, "userdata"), history);
    const before = snapshot(upstream);

    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const child = yield* spawner.spawn(
      ChildProcess.make(
        process.execPath,
        [NodeURL.fileURLToPath(new URL("./bin.ts", import.meta.url)), ...args],
        {
          cwd: home,
          env: {
            HOME: home,
            USERPROFILE: home,
            PATH: process.env.PATH,
            SystemRoot: process.env.SystemRoot,
            T3CODE_HOME: upstream,
          },
          extendEnv: false,
        },
      ),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        child.stdout.pipe(Stream.decodeText(), Stream.mkString),
        child.stderr.pipe(Stream.decodeText(), Stream.mkString),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );

    assert.strictEqual(Number(exitCode), SERVER_EXIT_CODE_INCOMPATIBLE_DATABASE, stdout);
    assert.include(stderr, "T3 Code or M3 Code keeps its data");
    assert.include(stderr, "Unset T3CODE_HOME");
    assert.deepStrictEqual(snapshot(upstream), before);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { app: "T3 Code", history: upstreamHistory },
  { app: "M3 Code", history: m3History },
])("names $app, not this app, when its server holds a shared custom home", ({ history }) =>
  Effect.gen(function* () {
    const home = yield* tempHome;
    const stateDir = NodePath.join(home, "custom", "userdata");
    writeUpstreamState(stateDir, history);
    using lock = new NodeSqlite.DatabaseSync(NodePath.join(stateDir, "server-owner.sqlite"));
    lock.exec("BEGIN EXCLUSIVE");

    const error = yield* ServerOwnership.acquireServerOwnership(
      NodePath.join(stateDir, "server-runtime.json"),
    ).pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.flip,
    );

    assert.strictEqual(error._tag, "ServerAlreadyRunningError");
    assert.include(error.message, "T3 Code or M3 Code is running");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(ProcessRunner.layer, NodeCrypto.layer).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
