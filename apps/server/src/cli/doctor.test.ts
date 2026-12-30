import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { Command } from "effect/cli";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";

import * as BootService from "../cloud/bootService.ts";
import { doctorCommand, runDoctor } from "./doctor.ts";
import { DatabaseMaintenance } from "../persistence/DatabaseMaintenance.ts";
import * as ProcessRunner from "../processRunner.ts";
import { acquireServerOwnership } from "../serverOwnership.ts";
import { makePersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { APP_NAME } from "@t3tools/shared/appIdentity";

// An empty home, so no boot service unit installed on this machine is read.
const layerHost = Layer.mergeAll(
  ProcessRunner.layer,
  Layer.effect(
    HostProcess.HomeDirectory,
    Effect.gen(function* () {
      return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    }),
  ),
  Layer.succeed(HostProcess.Environment, {}),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

it.effect("doctor --dry-run leaves the data directory and uploads alone", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-dry-run-" });
    const stateDir = path.join(baseDir, "userdata");
    const attachmentsDir = path.join(stateDir, "attachments");
    const upload = path.join(attachmentsDir, "upload.part");
    yield* fs.makeDirectory(attachmentsDir, { recursive: true });
    yield* fs.writeFileString(upload, "partial upload");
    yield* fs.utimes(upload, 0, 0);
    yield* TestClock.setTime(2 * 60 * 60 * 1_000);
    yield* SqlClient.SqlClient.pipe(
      Effect.flatMap((sql) => sql`CREATE TABLE fixture (id INTEGER)`),
      Effect.provide(NodeSqliteClient.layer({ filename: path.join(stateDir, "statev2.sqlite") })),
    );

    yield* Command.runWith(doctorCommand, { version: "0.0.0" })([
      "--base-dir",
      baseDir,
      "--fix",
      "--dry-run",
    ]).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              T3CODE_PORT: "3773",
              T3CODE_TRACE_FILE: path.join(baseDir, "trace", "trace.ndjson"),
            },
          }),
        ),
      ),
    );

    assert.isTrue(yield* fs.exists(upload));
    assert.deepEqual(yield* fs.readDirectory(baseDir), ["userdata"]);
    assert.deepEqual((yield* fs.readDirectory(stateDir)).toSorted(), [
      "attachments",
      "statev2.sqlite",
    ]);
  }).pipe(Effect.provide(Layer.mergeAll(layerHost, NetService.layer))),
);

it.effect("doctor distinguishes missing, unreadable and invalid settings files", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-settings-" });
    const stateDir = path.join(baseDir, "userdata");
    const settingsPath = path.join(stateDir, "settings.json");
    yield* fs.makeDirectory(stateDir, { recursive: true });
    yield* SqlClient.SqlClient.pipe(
      Effect.flatMap((sql) => sql`CREATE TABLE fixture (id INTEGER)`),
      Effect.provide(NodeSqliteClient.layer({ filename: path.join(stateDir, "statev2.sqlite") })),
    );

    const dryRun = Command.runWith(doctorCommand, { version: "0.0.0" })([
      "--base-dir",
      baseDir,
      "--dry-run",
    ]).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              T3CODE_PORT: "3773",
              T3CODE_TRACE_FILE: path.join(baseDir, "trace", "trace.ndjson"),
            },
          }),
        ),
      ),
    );

    yield* dryRun;
    assert.notInclude((yield* TestConsole.logLines).join("\n"), settingsPath);

    // A directory fails to read even when the test runs as root.
    yield* fs.makeDirectory(settingsPath);
    yield* dryRun;
    const unreadable = (yield* TestConsole.logLines).join("\n");
    assert.include(unreadable, `Cannot read settings file (BadResource): ${settingsPath}`);
    assert.notInclude(unreadable, "using default settings");

    yield* fs.remove(settingsPath, { recursive: true });
    yield* fs.writeFileString(settingsPath, `{ "backgroundActivityProfile": "custom" }`);
    yield* dryRun;
    const output = (yield* TestConsole.logLines).join("\n");
    assert.include(output, `Settings file rejected: ${settingsPath}`);
    assert.include(output, "backgroundActivityProfile");
    assert.equal(
      yield* fs.readFileString(settingsPath),
      `{ "backgroundActivityProfile": "custom" }`,
    );
  }).pipe(Effect.provide(Layer.mergeAll(layerHost, NetService.layer, TestConsole.layer))),
);

it.effect(
  "--fix locks the home while the service is paused, names a server that holds it, keeps the V1 database, and --dry-run changes nothing",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-" });
      const stateDir = path.join(baseDir, "userdata");
      yield* fs.makeDirectory(stateDir);
      const serverRuntimeStatePath = path.join(stateDir, "server-runtime.json");
      const dbPath = path.join(stateDir, "statev2.sqlite");
      yield* fs.writeFileString(dbPath, "");
      const file = yield* fs.stat(dbPath);
      const calls: string[] = [];
      const services =
        yield* Effect.context<Effect.Services<ReturnType<typeof acquireServerOwnership>>>();
      // Stands in for a server launched for the same home, for example over SSH.
      const startServer = Effect.scoped(acquireServerOwnership(serverRuntimeStatePath)).pipe(
        Effect.result,
        Effect.map((result) =>
          calls.push(result._tag === "Success" ? "server started" : result.failure._tag),
        ),
        Effect.provide(services),
      );
      const doctor = (dryRun: boolean) =>
        runDoctor(
          { dbPath, serverRuntimeStatePath },
          { fix: true, dryRun, interactive: false },
        ).pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(BootService.BootService)({
                withStopped: (operation) =>
                  Effect.sync(() => calls.push("pause")).pipe(
                    Effect.andThen(operation),
                    Effect.ensuring(Effect.sync(() => calls.push("resume"))),
                  ),
              }),
              Layer.succeed(DatabaseMaintenance, {
                inspect: () =>
                  Effect.succeed({
                    databaseBytes: 2000,
                    reclaimableBytes: 1000,
                    file,
                    autoVacuum: 0,
                    legacyDatabaseBytes: 4000,
                    legacyOnlyRecords: { projects: 0, threads: 0 },
                  }),
                compact: () =>
                  startServer.pipe(
                    Effect.map(() => {
                      calls.push("compact");
                      return {
                        beforeBytes: 2000,
                        afterBytes: 1000,
                        deletedEventCount: 1,
                        deletedReceiptCount: 0,
                      };
                    }),
                  ),
                removeLegacyDatabase: () => Effect.sync(() => calls.push("remove legacy")),
              }),
            ),
          ),
        );
      yield* doctor(true);
      assert.deepEqual(calls, []);

      const serviceState = path.join(baseDir, "runtime", "service-state.json");
      yield* fs.makeDirectory(path.dirname(serviceState));
      yield* fs.writeFileString(
        serviceState,
        JSON.stringify({ update: { id: "trial", status: "pending" } }),
      );
      const updating = yield* doctor(false).pipe(Effect.flip);
      assert.equal(updating._tag, "ServiceUpdateInProgressError");
      assert.deepEqual(calls, []);
      yield* fs.remove(serviceState);

      yield* doctor(false);
      yield* startServer;
      assert.deepEqual(calls, [
        "pause",
        "ServerAlreadyRunningError",
        "compact",
        "resume",
        "server started",
      ]);

      calls.length = 0;
      const state = yield* makePersistedServerRuntimeState({
        config: { host: undefined, devUrl: undefined },
        port: 3773,
      });
      const refused = yield* Effect.scoped(
        acquireServerOwnership(serverRuntimeStatePath).pipe(
          Effect.tap((owner) => owner.publish(state)),
          Effect.andThen(doctor(false)),
        ),
      ).pipe(Effect.flip);
      assert.equal(
        refused.message,
        `Stop ${APP_NAME} server process ${state.pid}, which the background service did not start, before repairing the database.`,
      );
      assert.deepEqual(calls, ["pause", "resume"]);
    }).pipe(Effect.provide(layerHost)),
);

it.effect("reports sizes just under the next unit in that unit", () =>
  Effect.gen(function* () {
    yield* runDoctor(
      { dbPath: "/test/statev2.sqlite", serverRuntimeStatePath: "/test/server-runtime.json" },
      { fix: false, dryRun: true },
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(BootService.BootService)({}),
          Layer.mock(DatabaseMaintenance)({
            inspect: () =>
              Effect.succeed({
                databaseBytes: 1024 ** 3 - 4096,
                reclaimableBytes: 1024 ** 2 - 512,
                file: {} as FileSystem.File.Info,
                autoVacuum: 2,
                legacyDatabaseBytes: null,
                legacyOnlyRecords: null,
              }),
          }),
        ),
      ),
    );
    const [summary] = yield* TestConsole.logLines;
    assert.strictEqual(summary, "Database: 1.00 GiB, 1.0 MiB reclaimable.");
  }).pipe(Effect.provide(Layer.merge(layerHost, TestConsole.layer))),
);

it.effect("warns how long reclaiming can take and reports each step with its elapsed time", () =>
  Effect.gen(function* () {
    const output: string[] = [];
    const databaseBytes = 12.8 * 1024 ** 3;
    const liveBytes = 4096;
    const steps = [
      ["prune-events", "65 seconds"],
      ["vacuum", "701 seconds"],
      ["rebuild-search", "1 second"],
      ["checkpoint", "1 second"],
    ] as const;
    const fileSystem = yield* FileSystem.FileSystem;
    const stateDir = yield* fileSystem.makeTempDirectoryScoped();
    const path = yield* Path.Path;
    // The free-space check resolves the database before the service is paused.
    yield* fileSystem.writeFileString(path.join(stateDir, "statev2.sqlite"), "");
    yield* runDoctor(
      {
        dbPath: path.join(stateDir, "statev2.sqlite"),
        serverRuntimeStatePath: path.join(stateDir, "server-runtime.json"),
      },
      { fix: true, dryRun: false, interactive: false },
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(BootService.BootService)({
            withStopped: (operation) =>
              Effect.sync(() => output.push("<pause>")).pipe(
                Effect.andThen(operation),
                Effect.ensuring(Effect.sync(() => output.push("<resume>"))),
              ),
          }),
          Layer.succeed(DatabaseMaintenance, {
            inspect: () =>
              Effect.succeed({
                databaseBytes,
                reclaimableBytes: databaseBytes - liveBytes,
                file: {} as FileSystem.File.Info,
                autoVacuum: 0,
                legacyDatabaseBytes: null,
                legacyOnlyRecords: null,
              }),
            compact: (_databasePath, _target, onStep) =>
              Effect.gen(function* () {
                for (const [step, duration] of steps) {
                  if (onStep) yield* onStep(step);
                  yield* TestClock.adjust(duration);
                }
                return {
                  beforeBytes: databaseBytes,
                  afterBytes: liveBytes,
                  deletedEventCount: 1,
                  deletedReceiptCount: 0,
                };
              }),
            removeLegacyDatabase: () => Effect.void,
          }),
        ),
      ),
      Effect.provideService(Console.Console, {
        ...globalThis.console,
        log: (...args: ReadonlyArray<unknown>) => {
          output.push(...args.join(" ").split("\n"));
        },
      }),
    );

    const paused = output.indexOf("<pause>");
    const resumed = output.indexOf("<resume>");
    assert.isAbove(paused, -1, "the repair must run with the service paused");
    const beforePause = output.slice(0, paused).join("\n");
    const description = beforePause.slice(beforePause.indexOf("Reclaim database space"));
    assert.include(description, "12.80 GiB", "the repair must state the database size up front");
    assert.match(description, /hour/, "the repair must warn it can take over an hour");
    const progress = output
      .slice(paused + 1, resumed)
      .filter((line) => line.trim() !== "" && !line.trim().startsWith("Done"))
      .map((line) => /\[(\d+:\d{2})\]/.exec(line)?.[1] ?? `unprefixed: ${line}`);
    assert.deepEqual(
      progress,
      ["0:00", "1:05", "12:46", "12:47"],
      "each compaction step must print one line with the elapsed time as it starts",
    );
    assert.match(output.join("\n"), /Done in 12:48: .*, 1 superseded event removed\./);
  }).pipe(Effect.provide(layerHost)),
);

it.effect(
  "--fix refuses to reclaim before pausing the service when free disk space is insufficient",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const stateDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-space-" });
      const dbPath = path.join(stateDir, "statev2.sqlite");
      yield* fs.writeFileString(dbPath, "");
      const file = yield* fs.stat(dbPath);
      const calls: string[] = [];
      const hugeLiveBytes = 1024 ** 5;
      const refused = yield* runDoctor(
        {
          dbPath,
          serverRuntimeStatePath: path.join(stateDir, "server-runtime.json"),
        },
        { fix: true, dryRun: false, interactive: false },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(BootService.BootService)({
              withStopped: (operation) =>
                Effect.sync(() => calls.push("pause")).pipe(
                  Effect.andThen(operation),
                  Effect.ensuring(Effect.sync(() => calls.push("resume"))),
                ),
            }),
            Layer.succeed(DatabaseMaintenance, {
              inspect: () =>
                Effect.succeed({
                  databaseBytes: hugeLiveBytes,
                  reclaimableBytes: 0,
                  file,
                  autoVacuum: 0,
                  legacyDatabaseBytes: null,
                  legacyOnlyRecords: null,
                }),
              compact: () =>
                Effect.sync(() => {
                  calls.push("compact");
                  return {
                    beforeBytes: hugeLiveBytes,
                    afterBytes: hugeLiveBytes,
                    deletedEventCount: 0,
                    deletedReceiptCount: 0,
                  };
                }),
              removeLegacyDatabase: () => Effect.void,
            }),
          ),
        ),
        Effect.flip,
      );
      assert.equal(refused._tag, "DatabaseInsufficientSpaceError");
      assert.include(refused.message, "of free disk space in ");
      assert.deepEqual(calls, []);
    }).pipe(Effect.provide(layerHost)),
);

it.effect.each([
  {
    begins: "while the service stops",
    failure: "ServiceUpdateInProgressError",
    calls: ["pause", "resume"],
  },
  {
    begins: "during compaction",
    failure: "ServiceUpdateStartedError",
    calls: ["pause", "compact", "resume"],
  },
  {
    begins: "after the service restarts",
    failure: undefined,
    calls: ["pause", "compact", "resume"],
  },
] as const)("--fix handles a service update that begins $begins", ({ begins, failure, calls }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-update-" });
    const stateDir = path.join(baseDir, "userdata");
    const dbPath = path.join(stateDir, "statev2.sqlite");
    yield* fs.makeDirectory(stateDir);
    yield* fs.makeDirectory(path.join(baseDir, "runtime"));
    yield* fs.writeFileString(dbPath, "");
    const file = yield* fs.stat(dbPath);
    const beginUpdate = (when: typeof begins) =>
      when === begins
        ? fs
            .writeFileString(
              path.join(baseDir, "runtime", "service-state.json"),
              JSON.stringify({ update: { id: "trial", status: "pending" } }),
            )
            .pipe(Effect.orDie)
        : Effect.void;
    const seen: string[] = [];
    const result = yield* runDoctor(
      { dbPath, serverRuntimeStatePath: path.join(stateDir, "server-runtime.json") },
      { fix: true, dryRun: false, interactive: false },
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(BootService.BootService)({
            withStopped: (operation) =>
              Effect.sync(() => seen.push("pause")).pipe(
                Effect.andThen(beginUpdate("while the service stops")),
                Effect.andThen(operation),
                Effect.ensuring(
                  Effect.sync(() => seen.push("resume")).pipe(
                    Effect.andThen(beginUpdate("after the service restarts")),
                  ),
                ),
              ),
          }),
          Layer.mock(DatabaseMaintenance)({
            inspect: () =>
              Effect.succeed({
                databaseBytes: 2000,
                reclaimableBytes: 1000,
                file,
                autoVacuum: 0,
                legacyDatabaseBytes: null,
                legacyOnlyRecords: null,
              }),
            compact: () =>
              Effect.sync(() => seen.push("compact")).pipe(
                Effect.andThen(beginUpdate("during compaction")),
                Effect.as({
                  beforeBytes: 2000,
                  afterBytes: 1000,
                  deletedEventCount: 0,
                  deletedReceiptCount: 0,
                }),
              ),
          }),
        ),
      ),
      Effect.result,
    );
    const done = (yield* TestConsole.logLines).filter((line) => String(line).startsWith("Done in"));

    assert.equal(result._tag === "Failure" ? result.failure._tag : undefined, failure);
    assert.deepEqual(seen, [...calls]);
    assert.lengthOf(done, failure === undefined ? 1 : 0);
  }).pipe(Effect.provide(Layer.merge(layerHost, TestConsole.layer))),
);

it.effect("doctor on a home no server has used says so and still checks the settings", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-new-home-" });
    const stateDir = path.join(baseDir, "userdata");
    const dbPath = path.join(stateDir, "statev2.sqlite");
    const doctor = Command.runWith(doctorCommand, { version: "0.0.0" })(["--base-dir", baseDir]);
    const missing = `No database to check: the ${APP_NAME} server has not created ${dbPath} yet.`;

    yield* doctor;
    assert.deepEqual(yield* TestConsole.logLines, [missing]);
    assert.isFalse(yield* fs.exists(dbPath));

    yield* fs.writeFileString(path.join(stateDir, "settings.json"), "{");
    yield* doctor;
    const lines = (yield* TestConsole.logLines).map(String);
    assert.include(lines[1], "Settings file rejected");
    assert.equal(lines[2], missing);

    // As on an unmounted disk: the database exists somewhere, so it is not a new home.
    yield* fs.symlink(path.join(baseDir, "unmounted", "statev2.sqlite"), dbPath);
    assert.propertyVal(yield* Effect.flip(doctor), "_tag", "DatabaseInspectError");
    yield* fs.remove(dbPath);
    yield* fs.writeFileString(dbPath, "not a database".repeat(100));
    assert.propertyVal(yield* Effect.flip(doctor), "_tag", "DatabaseInspectError");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        layerHost,
        NetService.layer,
        TestConsole.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
      ),
    ),
  ),
);

it.effect("doctor names a settings file the server rejects, and why", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-settings-" });
    const stateDir = path.join(baseDir, "userdata");
    const settingsPath = path.join(stateDir, "settings.json");
    yield* fs.makeDirectory(stateDir, { recursive: true });
    const settingsFile = `{ "backgroundActivityProfile": "private-value" }`;
    yield* fs.writeFileString(settingsPath, settingsFile);
    yield* SqlClient.SqlClient.pipe(
      Effect.flatMap((sql) => sql`CREATE TABLE fixture (id INTEGER)`),
      Effect.provide(NodeSqliteClient.layer({ filename: path.join(stateDir, "statev2.sqlite") })),
    );

    yield* Command.runWith(doctorCommand, { version: "0.0.0" })([
      "--base-dir",
      baseDir,
      "--dry-run",
    ]).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({
            env: {
              T3CODE_PORT: "3773",
              T3CODE_TRACE_FILE: path.join(baseDir, "trace", "trace.ndjson"),
            },
          }),
        ),
      ),
    );

    const output = (yield* TestConsole.logLines).join("\n");
    assert.include(output, `Settings file rejected: ${settingsPath}`);
    assert.include(output, "Invalid value at backgroundActivityProfile.");
    assert.notInclude(output, "private-value");
    assert.equal(yield* fs.readFileString(settingsPath), settingsFile);
  }).pipe(Effect.provide(Layer.mergeAll(layerHost, NetService.layer, TestConsole.layer))),
);
