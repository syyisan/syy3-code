// @effect-diagnostics nodeBuiltinImport:off - Lists the upstream databases before any test runs.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { updatingTroubleshootingUrl } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import packageJson from "../../package.json" with { type: "json" };
import { hostShellWord } from "../cli/invocation.ts";
import { servicePreflightCommand, trialUnderLauncher } from "../cli/servicePreflight.ts";
import { databaseMigrationHead } from "../persistence/databaseMigrationHead.ts";
import {
  BUILD_MIGRATION_HEAD,
  LATEST_DEADLINE_BREAKING_MIGRATION_ID,
  migrationManifest,
} from "../persistence/Migrations.ts";
import { upstreamHistoryTail } from "../persistence/testkit/upstreamMigrationHistory.ts";

import * as ProcessRunner from "../processRunner.ts";
import { renderBootServiceUnit } from "./bootService.ts";
import { runServicePreflight, runStagedServicePreflight } from "./servicePreflight.ts";
import { SERVICE_LAUNCHER_PROTOCOL } from "./serviceProtocol.ts";

// regression: #13239 a stale CLI shadowing the updated one kept "updating" to itself
it.each([1])("blocks legacy launcher protocol %i with exact recovery steps", (launcherProtocol) => {
  const result = runServicePreflight({
    databasePath: "/missing/state.sqlite",
    launcherProtocol,
    version: "9.8.7",
  });

  expect(result).toMatchObject({ status: "blocked", version: "9.8.7" });
  const reason = result.status === "blocked" ? result.reason : "";
  expect(reason).toMatch(new RegExp(`\\b${launcherProtocol}\\b`));
  expect(reason).toMatch(new RegExp(`\\b${SERVICE_LAUNCHER_PROTOCOL}\\b`));
  expect(reason).toContain("install syy3code 9.8.7");
  expect(reason).toContain("~/.local/bin/syy3code service install");
  expect(reason).toContain("syy3code --version");
  expect(reason).toContain("which -a syy3code");
});

// regression: #34502 every installed launcher was protocol 3, so protocol 4 blocked every remote update
it.each([3, SERVICE_LAUNCHER_PROTOCOL])(
  "is ready under launcher protocol %i and reports it back",
  (launcherProtocol) => {
    // A released server accepts a ready result only when it names that server's own protocol.
    expect(
      runServicePreflight({
        databasePath: "/missing/state.sqlite",
        launcherProtocol,
        version: "9.8.7",
      }),
    ).toEqual({ status: "ready", version: "9.8.7", launcherProtocol });
  },
);

const GiB = 1024 ** 3;
const noMemory = { cacheBytes: 0, updateCommand: "syy3code update --yes" };
const timedOut = {
  id: "update-1",
  fromVersion: "0.1.16",
  targetVersion: "0.1.17",
  status: "rolled-back",
  reason: "prepared-timeout",
} as const;

// regression: upstream issue `38526`, a launcher that allows 2 minutes rolled back every update that had to migrate
// regression: upstream issue `59919`, a trial on a large database outlasted the launcher's 30 minutes, every retry
it.each([
  [
    "a launcher from before 0.0.46-nightly.20261014.3105",
    "blocked",
    3,
    { launcherVersion: "0.0.46-nightly.20261014.3093" },
  ],
  [
    "the first launcher that allows 30 minutes",
    "ready",
    3,
    { launcherVersion: "0.0.46-nightly.20261014.3105" },
  ],
  ["a rollback after prepared-timeout", "blocked", 4, { lastUpdate: timedOut }],
  [
    "a large database that does not fit in memory",
    "blocked",
    4,
    { liveBytes: 40 * GiB, cacheBytes: 30 * GiB },
  ],
  [
    "a large database that fits in memory",
    "ready",
    4,
    { liveBytes: 40 * GiB, cacheBytes: 48 * GiB },
  ],
] as const)("a trial that migrates after %s is %s", (_, status, launcherProtocol, trial) => {
  const result = runServicePreflight({
    databasePath: "/missing/state.sqlite",
    launcherProtocol,
    trial: { ...noMemory, ...trial },
    version: "9.8.7",
  });

  expect(result.status).toBe(status);
  if (result.status === "blocked") expect(result.reason).toContain("`syy3code update --yes`");
});

it.each([
  [
    "an old launcher whose installed service already starts a safe one",
    {
      runningLauncherVersion: "1.2.0-rc.3",
      nextLauncherVersion: "1.2.0-rc.4",
      restartCommand: "syy3code service restart --base-dir /home/me/.syy3code",
    },
    "Run `syy3code service restart --base-dir /home/me/.syy3code`",
  ],
  [
    "an old launcher whose service would start an old launcher again",
    {
      runningLauncherVersion: "1.2.0-rc.3",
      nextLauncherVersion: "1.2.0-rc.3",
      restartCommand: "syy3code service restart --base-dir /home/me/.syy3code",
    },
    "The running syy3code@1.2.0-rc.3 service launcher cannot update safely.",
  ],
  [
    "an unverified running launcher",
    { runningLauncherVersion: null },
    "Could not verify that the running service launcher can update safely.",
  ],
] as const)("blocks %s with short copy and a More info link", (_, trial, prefix) => {
  const result = runServicePreflight({
    databasePath: "/missing/statev2.sqlite",
    launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
    trial: { ...noMemory, ...trial },
    version: "9.8.7",
  });

  expect(result.status).toBe("blocked");
  if (result.status !== "blocked") return;
  const moreInfo = `More info: ${updatingTroubleshootingUrl("update-refused-old-service-launcher")}`;
  expect(result.reason.startsWith(prefix)).toBe(true);
  expect(result.reason).toContain("nothing was changed");
  expect(result.reason.endsWith(moreInfo)).toBe(true);
});

it.each([
  ["1.1.0", "blocked"],
  ["1.2.0-rc.3", "blocked"],
  ["1.2.0-rc.4", "ready"],
  ["1.2.0-rc.10", "ready"],
  ["1.2.0", "ready"],
  ["1.2.1-rc.1", "ready"],
  ["1.2.2-test.1", "ready"],
  // These sort after rc.4 by name, whenever they were built.
  ["1.2.0-test.1", "blocked"],
  ["1.2.0-rc.4.local", "blocked"],
  ["1.2.0-nightly.20261218.1", "blocked"],
  ["1.3.0-nightly.20270101.1", "ready"],
  // Upstream T3 Code's numbers, even of builds that have the fixes there.
  ["0.1.18-nightly.20261223.6656", "blocked"],
  ["not-a-version", "blocked"],
  [null, "blocked"],
  // A local update from a shell, which has no launcher to roll back.
  [undefined, "ready"],
] as const)(
  "an update asked for under the launcher of %s is %s",
  (runningLauncherVersion, status) => {
    expect(
      runServicePreflight({
        databasePath: "/missing/statev2.sqlite",
        launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        trial: { ...noMemory, runningLauncherVersion },
        version: "9.8.7",
      }).status,
    ).toBe(status);
  },
);

/** The empty databases that upstream T3 Code's releases, and its newest checked build, create. */
const UPSTREAM_DATABASES = NodePath.join(
  import.meta.dirname,
  "../persistence/testkit/upstreamDatabases",
);
const upstreamVersions = NodeFS.readdirSync(UPSTREAM_DATABASES)
  .filter((name) => name.endsWith(".sql"))
  .map((name) => name.slice(0, -".sql".length));

const makeDatabase = Effect.fn("makeDatabase")(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const databasePath = path.join(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-" }),
    "statev2.sqlite",
  );
  const db = new NodeSqlite.DatabaseSync(databasePath);
  db.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)");
  db.close();
  return databasePath;
});

/** What the real command prints for a caller with this launcher context and environment. */
const askPreflight = (
  databasePath: string,
  context: string | undefined,
  env: Record<string, string>,
) =>
  Effect.gen(function* () {
    yield* Command.runWith(servicePreflightCommand, { version: "9.8.7" })([
      "--database-path",
      databasePath,
      "--launcher-protocol",
      String(SERVICE_LAUNCHER_PROTOCOL),
    ]);
    return JSON.parse((yield* TestConsole.logLines).join(""));
  }).pipe(
    Effect.provideService(HostProcess.Environment, {
      ...env,
      ...(context === undefined ? {} : { T3_SERVICE_LAUNCHER_CONTEXT: context }),
    }),
    Effect.provide(Layer.fresh(TestConsole.layer)),
  );

it.layer(NodeServices.layer)("service preflight database", (it) => {
  const launcher = { protocol: SERVICE_LAUNCHER_PROTOCOL, childVersion: "0.1.16" };
  // A running launcher outlives updates and keeps its protocol, so only its context tells them apart.
  it.effect.each([
    ["the server, under an older launcher", "ready", launcher, {}],
    [
      "the server, after an older launcher timed out",
      "blocked",
      { ...launcher, update: timedOut },
      {},
    ],
    [
      "the server, after a timeout under a launcher that waits for migrations",
      "ready",
      { ...launcher, update: timedOut, waitsForMigrations: true },
      {},
    ],
    [
      "`syy3code update` in a T3 terminal, after an older launcher timed out",
      "ready",
      { ...launcher, update: timedOut },
      { T3CODE_THREAD_ID: "thread-1" },
    ],
    ["`syy3code update` in a plain shell", "ready", undefined, {}],
  ] as const)("an update of a small database asked for by %s is %s", ([, status, context, env]) =>
    Effect.gen(function* () {
      const databasePath = yield* makeDatabase();
      expect(
        yield* askPreflight(databasePath, context && JSON.stringify(context), env),
      ).toMatchObject({ status });
    }),
  );

  it.effect.each([
    ["an older launcher's context", true, JSON.stringify(launcher)],
    ["a blank context", false, ""],
    ["a malformed context", false, '{"protocol":4'],
  ] as const)("a caller with %s asks for a trial: %s", ([, expected, context]) =>
    Effect.gen(function* () {
      const trial = yield* trialUnderLauncher("/missing/statev2.sqlite", SERVICE_LAUNCHER_PROTOCOL);
      expect(trial !== undefined).toBe(expected);
    }).pipe(
      Effect.provideService(HostProcess.Environment, { T3_SERVICE_LAUNCHER_CONTEXT: context }),
    ),
  );

  describe.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "under a systemd launcher",
    () => {
      // The server asks from a child of its process helper, and systemd starts the launcher.
      const processes = (launcherExe: string, launchedAs = "t3") => {
        const running: Record<string, { cmdline: string; parent: number; exe: string }> = {
          [process.ppid]: { cmdline: "t3\0__process-launcher\0", parent: 900_002, exe: "" },
          900_002: { cmdline: "t3\0serve\0", parent: 900_001, exe: "" },
          900_001: { cmdline: `${launchedAs}\0__service-launcher\0`, parent: 1, exe: launcherExe },
        };
        return (file: string) => {
          const [, pid = "", entry] = /^\/proc\/(\d+)\/(cmdline|status|exe)$/.exec(file) ?? [];
          const found = running[pid];
          if (found === undefined) return undefined;
          if (entry === "status") return `Name:\tt3\nPPid:\t${found.parent}\n`;
          return entry === "exe" ? found.exe : found.cmdline;
        };
      };

      const askUnderLauncher = Effect.fn("askUnderLauncher")(function* (input: {
        readonly launcherExe: string;
        readonly launchedAs?: string;
        readonly launcherImage?: string;
        readonly installed: string;
        readonly env?: Record<string, string>;
        readonly context?: Record<string, unknown>;
      }) {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const databasePath = yield* makeDatabase();
        const config = path.dirname(databasePath);
        const baseDir = path.dirname(config);
        const unitDir = path.join(config, "systemd", "user");
        yield* fs.makeDirectory(unitDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(unitDir, "syy3code.service"),
          renderBootServiceUnit({
            program: [`/srv/runtime/versions/${input.installed}/t3`, "__service-launcher"],
            baseDir,
            logPath: "/srv/boot-service.log",
            unitPath: "/srv/syy3code.service",
          }),
        );
        const read = processes(input.launcherExe, input.launchedAs);
        const { status, reason } = yield* askPreflight(
          databasePath,
          JSON.stringify({ ...launcher, ...input.context }),
          { XDG_CONFIG_HOME: config, ...input.env },
        ).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            // No user bus, so the unit directory falls back to XDG_CONFIG_HOME.
            ChildProcessSpawner.make(() => Effect.die("no bus")),
          ),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFileString: (file, encoding) => {
              const contents = read(file);
              return contents === undefined
                ? fs.readFileString(file, encoding)
                : Effect.succeed(contents);
            },
            readLink: (file) => {
              const target = read(file);
              return target === undefined ? fs.readLink(file) : Effect.succeed(target);
            },
            stat: (file) =>
              fs.stat(file === "/proc/900001/exe" ? (input.launcherImage ?? file) : file),
          }),
        );
        return { status, reason: String(reason), baseDir };
      });

      const runtime = (version: string) => `/srv/runtime/versions/${version}/t3`;
      it.effect.each([
        ["1.2.0-rc.4", runtime("1.2.0-rc.4"), {}, {}, "ready"],
        ["1.2.0-rc.3", runtime("1.2.0-rc.3"), {}, {}, "blocked"],
        ["a pruned 1.2.0-rc.3", `${runtime("1.2.0-rc.3")} (deleted)`, {}, {}, "blocked"],
        ["an unknown program", "/usr/bin/node", {}, {}, "blocked"],
        // The server can inherit a thread id from the shell that installed the service.
        [
          "1.2.0-rc.3 with a thread id",
          runtime("1.2.0-rc.3"),
          { T3CODE_THREAD_ID: "1" },
          {},
          "blocked",
        ],
        // Only launchers from after rc.4 say this.
        ["one that waits", "/usr/bin/node", {}, { waitsForMigrations: true }, "ready"],
      ] as const)(
        "the server's request under a launcher from %s is answered",
        ([, exe, env, context, status]) =>
          Effect.gen(function* () {
            const result = yield* askUnderLauncher({
              launcherExe: exe,
              installed: "1.2.0-rc.3",
              env,
              context,
            });
            expect(result.status).toBe(status);
            if (status === "blocked") {
              expect(result.reason).toContain(
                `\`syy3code update ${packageJson.version} --yes --base-dir ${result.baseDir}\``,
              );
            }
          }),
      );

      it.effect.each([
        ["the running image", "ready"],
        ["a retargeted link", "blocked"],
        ["a replaced image", "blocked"],
        ["a deleted image", "blocked"],
        ["a relative command", "blocked"],
      ] as const)(
        "checks the launch path for %s under a linked versions directory",
        ([kind, status]) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped());
            const store = path.join(root, "store");
            const version = "1.2.0-rc.4";
            const executable = path.join(store, version, "t3");
            const other = path.join(root, "other", version, "t3");
            for (const file of [executable, other]) {
              yield* fs.makeDirectory(path.dirname(file), { recursive: true });
              yield* fs.writeFileString(file, "launcher");
            }
            const versions = path.join(root, "versions");
            yield* fs.symlink(
              kind === "a retargeted link" ? path.join(root, "other") : store,
              versions,
            );
            const result = yield* askUnderLauncher({
              launcherExe: kind === "a deleted image" ? `${executable} (deleted)` : executable,
              launchedAs:
                kind === "a relative command"
                  ? `versions/${version}/t3`
                  : path.join(versions, version, "t3"),
              launcherImage: kind === "a replaced image" ? other : executable,
              installed: "1.2.0-rc.3",
            });
            expect(result.status).toBe(status);
          }),
      );

      it.effect("names a restart when the service already starts a safe launcher", () =>
        Effect.gen(function* () {
          const { reason, baseDir } = yield* askUnderLauncher({
            launcherExe: runtime("1.2.0-rc.3"),
            installed: "1.2.1",
          });
          expect(reason).toContain(`Run \`syy3code service restart --base-dir ${baseDir}\``);
        }),
      );
    },
  );

  // The steps must back up and update the home the service serves, not the shell's default.
  it.effect.each([
    ["a V1 server in the default home", ".syy3code", "state.sqlite"],
    ["a V2 server in another home", "t3-work", "statev2.sqlite"],
  ] as const)("the steps for %s name its database and home", ([, directory, file]) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const home = path.resolve("/home/me");
      const baseDir = path.join(home, directory);
      const databasePath = path.join(baseDir, "userdata", file);
      const { reason, version } = yield* askPreflight(
        databasePath,
        JSON.stringify({ ...launcher, update: timedOut }),
        {},
      ).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
      const word = hostShellWord(yield* HostProcess.Platform, baseDir);
      expect(reason).toContain(`copy ${databasePath} and any -wal and -shm files`);
      expect(reason).toContain(`\`syy3code update ${version} --yes --base-dir ${word}\``);
    }),
  );

  it.effect.each([
    ["a local update", undefined, { T3_SERVICE_LAUNCHER_CONTEXT: "" }],
    ["the server's request", SERVICE_LAUNCHER_PROTOCOL, undefined],
  ] as const)("the staged preflight of %s gets the right context", ([, protocol, expected]) =>
    Effect.gen(function* () {
      const environments: Array<NodeJS.ProcessEnv | undefined> = [];
      yield* runStagedServicePreflight({
        runner: ProcessRunner.ProcessRunner.of({
          run: ({ env }) =>
            Effect.sync(() => {
              environments.push(env);
              return {
                stdout: JSON.stringify({
                  status: "ready",
                  version: "9.8.7",
                  launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
                }),
                stderr: "",
                code: ChildProcessSpawner.ExitCode(0),
                timedOut: false,
                stdoutTruncated: false,
                stderrTruncated: false,
                stdoutInvalidUtf8: false,
                stderrInvalidUtf8: false,
              };
            }),
        }),
        runtime: { versionDir: "/t3", entryPath: "/t3/t3", sentinelPath: "/t3/.install-complete" },
        targetVersion: "9.8.7",
        databasePath: "/missing/statev2.sqlite",
        ...(protocol === undefined ? {} : { launcherProtocol: protocol }),
      });
      expect(environments).toEqual([expected]);
    }),
  );

  it.effect("counts what an adopted upstream history lacks as migrations to run", () =>
    Effect.gen(function* () {
      const databasePath = yield* makeDatabase();
      const db = new NodeSqlite.DatabaseSync(databasePath);
      const insert = db.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
      for (const [id, name] of migrationManifest.filter(([id]) => id <= 80)) insert.run(id, name);
      // Adoption moves this row to the build's head, and the gap below it still has to run.
      insert.run(999, migrationManifest.at(-1)![1]);
      db.close();
      expect(
        runServicePreflight({
          databasePath,
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
          trial: { ...noMemory, lastUpdate: timedOut },
        }),
      ).toMatchObject({ status: "blocked", reason: expect.stringContaining("rolled back") });
    }),
  );

  it.effect.each(upstreamVersions)(
    "accepts the database T3 Code %s creates until it has a migration this build lacks",
    (version) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const databasePath = path.join(
          yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-" }),
          "statev2.sqlite",
        );
        const db = new NodeSqlite.DatabaseSync(databasePath);
        const schema = yield* fs.readFileString(path.join(UPSTREAM_DATABASES, `${version}.sql`));
        db.exec(`BEGIN;${schema}COMMIT;`);
        const preflight = () =>
          runServicePreflight({ databasePath, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL });
        expect(preflight()).toMatchObject({ status: "ready" });

        db.prepare(
          "INSERT INTO effect_sql_migrations (migration_id, name) SELECT MAX(migration_id) + 1, ? FROM effect_sql_migrations",
        ).run("UnregisteredUpstreamMigration");
        db.close();
        expect(preflight().status).toBe("blocked");
      }),
  );

  it.effect("blocks a database with an unknown V2 migration at an id this build has none for", () =>
    Effect.gen(function* () {
      const databasePath = yield* makeDatabase();
      const db = new NodeSqlite.DatabaseSync(databasePath);
      const insert = db.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
      for (const [id, name] of migrationManifest) insert.run(id, name);
      const known = new Set<number>(migrationManifest.map(([id]) => id));
      const gapId = [...Array(BUILD_MIGRATION_HEAD - 55).keys()]
        .map((offset) => 55 + offset)
        .find((id) => !known.has(id));
      expect(gapId).toBeDefined();
      insert.run(gapId!, "OtherBuildMigration");
      db.close();
      expect(
        runServicePreflight({ databasePath, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL }),
      ).toMatchObject({
        status: "blocked",
        reason: expect.stringContaining(`${gapId}_OtherBuildMigration`),
      });
    }),
  );

  it.effect("blocks a database that a newer build migrated", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const databasePath = path.join(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-preflight-" }),
        "state.sqlite",
      );
      const db = new NodeSqlite.DatabaseSync(databasePath);
      db.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)");
      const insert = db.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
      for (const [id, name] of migrationManifest) insert.run(id, name);
      const preflight = () =>
        runServicePreflight({ databasePath, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL });

      expect(preflight().status).toBe("ready");
      expect(databaseMigrationHead(databasePath)).toBe(BUILD_MIGRATION_HEAD);
      // Nothing to migrate, so the launcher's deadline is no risk.
      expect(
        runServicePreflight({
          databasePath,
          launcherProtocol: 3,
          trial: { ...noMemory, launcherVersion: "0.0.45", liveBytes: 64 * GiB },
        }).status,
      ).toBe("ready");

      // The fork numbers this migration differently from upstream.
      expect(new Map(migrationManifest).get(LATEST_DEADLINE_BREAKING_MIGRATION_ID)).toBe(
        "TimelineHistoryReadIndexes",
      );
      // The migrations after it fit the deadline on a large database.
      const largeTrial = (latest: number) => {
        db.prepare("DELETE FROM effect_sql_migrations WHERE migration_id > ?").run(latest);
        return runServicePreflight({
          databasePath,
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
          trial: { ...noMemory, liveBytes: 64 * GiB },
        }).status;
      };
      expect(largeTrial(LATEST_DEADLINE_BREAKING_MIGRATION_ID)).toBe("ready");
      expect(largeTrial(LATEST_DEADLINE_BREAKING_MIGRATION_ID - 1)).toBe("blocked");
      for (const [id, name] of migrationManifest.filter(
        ([id]) => id >= LATEST_DEADLINE_BREAKING_MIGRATION_ID,
      )) {
        insert.run(id, name);
      }

      db.prepare("UPDATE effect_sql_migrations SET name = ? WHERE migration_id = ?").run(
        "ForkMigration",
        BUILD_MIGRATION_HEAD,
      );
      const conflict = preflight();
      expect(conflict.status).toBe("blocked");
      expect(conflict.status === "blocked" ? conflict.reason : "").toContain("ForkMigration");
      db.prepare("UPDATE effect_sql_migrations SET name = ? WHERE migration_id = ?").run(
        migrationManifest.at(-1)![1],
        BUILD_MIGRATION_HEAD,
      );

      // Startup reconciles this V2 preview history, so it must not block an update.
      const preview = path.join(path.dirname(databasePath), "preview.sqlite");
      const previewDb = new NodeSqlite.DatabaseSync(preview);
      previewDb.exec(
        "CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)",
      );
      const insertPreview = previewDb.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
      for (const [id, name] of migrationManifest.filter(([id]) => id < 53)) {
        insertPreview.run(id, name);
      }
      insertPreview.run(53, "PullRequestFilesViewed");
      insertPreview.run(54, "OrchestrationV2");
      insertPreview.run(55, "RemoveRedundantProjectionIndexes");
      previewDb.close();
      expect(
        runServicePreflight({ databasePath: preview, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL })
          .status,
      ).toBe("ready");

      // Startup adopts an upstream T3 Code history too.
      const upstream = path.join(path.dirname(databasePath), "upstream.sqlite");
      const upstreamDb = new NodeSqlite.DatabaseSync(upstream);
      upstreamDb.exec(
        "CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)",
      );
      const insertUpstream = upstreamDb.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
      for (const [id, name] of migrationManifest.filter(([id]) => id <= 80)) {
        insertUpstream.run(id, name);
      }
      for (const [id, name] of upstreamHistoryTail) insertUpstream.run(id, name);
      const upstreamStatus = () =>
        runServicePreflight({ databasePath: upstream, launcherProtocol: SERVICE_LAUNCHER_PROTOCOL })
          .status;
      expect(upstreamStatus()).toBe("ready");
      // An upstream migration this build lacks is refused even below this build's head.
      insertUpstream.run(120, "FutureUpstream");
      upstreamDb.close();
      expect(upstreamStatus()).toBe("blocked");

      const newerId = Math.max(...migrationManifest.map(([id]) => id)) + 1;
      insert.run(newerId, "FromNightly");
      db.close();
      const result = preflight();
      expect(result.status).toBe("blocked");
      expect(result.status === "blocked" ? result.reason : "").toContain(`${newerId}_FromNightly`);
      // Servers report this head, so clients see a database a newer build migrated.
      expect(databaseMigrationHead(databasePath)).toBe(newerId);

      // A database that exists but cannot be read has an unknown history, so it blocks.
      const unreadable = path.join(path.dirname(databasePath), "unreadable.sqlite");
      yield* fs.writeFileString(unreadable, "not a database");
      expect(databaseMigrationHead(unreadable)).toBeUndefined();
      expect(
        runServicePreflight({
          databasePath: unreadable,
          launcherProtocol: SERVICE_LAUNCHER_PROTOCOL,
        }).status,
      ).toBe("blocked");
      // A missing database is a fresh install.
      expect(databaseMigrationHead(path.join(path.dirname(databasePath), "missing.sqlite"))).toBe(
        BUILD_MIGRATION_HEAD,
      );
    }),
  );
});
