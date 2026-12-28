import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import * as DesktopConfig from "./DesktopConfig.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopObservability from "./DesktopObservability.ts";

const DesktopBackendChildLogRecord = Schema.Struct({
  message: Schema.String,
  level: Schema.Literals(["INFO", "ERROR"]),
  timestamp: Schema.String,
  annotations: Schema.Record(Schema.String, Schema.Unknown),
  spans: Schema.Record(Schema.String, Schema.Unknown),
  fiberId: Schema.String,
});

const decodeDesktopBackendChildLogRecord = Schema.decodeEffect(
  Schema.fromJsonString(DesktopBackendChildLogRecord),
);

const environmentInput = (baseDir: string) =>
  ({
    dirname: "/repo/apps/desktop/dist-electron",
    homeDirectory: baseDir,
    platform: "darwin",
    processArch: "arm64",
    appVersion: "1.2.3",
    appPath: "/repo",
    isPackaged: false,
    resourcesPath: "/repo/resources",
    runningUnderArm64Translation: false,
  }) satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironmentFor = (
  baseDir: string,
  isDevelopment = true,
  env: Readonly<Record<string, string | undefined>> = {},
) =>
  DesktopEnvironment.layer(environmentInput(baseDir)).pipe(
    Layer.provide(
      Layer.mergeAll(
        NodeServices.layer,
        DesktopConfig.layerTest({
          T3CODE_HOME: baseDir,
          VITE_DEV_SERVER_URL: isDevelopment ? "http://127.0.0.1:5733" : undefined,
          ...env,
        }),
      ),
    ),
  );

describe("DesktopObservability", () => {
  it.effect("buffers backend child output and persists it only when a failure is reported", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-backend-output-log-test-",
      });
      const layerEnvironment = layerEnvironmentFor(baseDir, false);
      const logPath = yield* Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        return environment.path.join(environment.logDir, "server-child.log");
      }).pipe(Effect.provide(layerEnvironment));
      yield* Effect.gen(function* () {
        const factory = yield* DesktopObservability.DesktopBackendOutputLogFactory;
        const outputLog = yield* factory.forInstance("primary");
        yield* outputLog.beginSession({
          details: "pid=123 port=3773 cwd=/repo",
        });
        yield* outputLog.writeOutputChunk("stdout", new TextEncoder().encode("hello server\n"));
        assert.isFalse(yield* fileSystem.exists(logPath));
        yield* outputLog.persistFailure({ details: "code=1" });
        yield* outputLog.beginSession({ details: "pid=456" });
        yield* outputLog.writeOutputChunk("stderr", new TextEncoder().encode("normal shutdown\n"));
        yield* outputLog.discardSession;
      }).pipe(
        Effect.annotateLogs({ runId: "test-run" }),
        Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(layerEnvironment))),
      );

      const log = yield* fileSystem.readFileString(logPath);
      const lines = log.trimEnd().split("\n");
      const start = yield* decodeDesktopBackendChildLogRecord(lines[0] ?? "");
      const output = yield* decodeDesktopBackendChildLogRecord(lines[1] ?? "");
      const end = yield* decodeDesktopBackendChildLogRecord(lines[2] ?? "");

      assert.equal(lines.length, 3);
      assert.equal(start.message, "backend child process failure output start");
      assert.equal(start.level, "ERROR");
      assert.equal(start.annotations.component, "desktop-backend-child");
      assert.equal(start.annotations.runId, "test-run");
      assert.equal(start.annotations.instanceId, "primary");
      assert.equal(start.annotations.phase, "START");
      assert.equal(start.annotations.details, "pid=123 port=3773 cwd=/repo");

      assert.equal(output.message, "backend child process output");
      assert.equal(output.level, "INFO");
      assert.equal(output.annotations.component, "desktop-backend-child");
      assert.equal(output.annotations.runId, "test-run");
      assert.equal(output.annotations.instanceId, "primary");
      assert.equal(output.annotations.stream, "stdout");
      assert.equal(output.annotations.text, "hello server\n");

      assert.equal(end.message, "backend child process failure output end");
      assert.equal(end.level, "ERROR");
      assert.equal(end.annotations.instanceId, "primary");
      assert.equal(end.annotations.phase, "END");
      assert.equal(end.annotations.details, "code=1");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps buffering output after a non-terminal failure snapshot", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-backend-output-snapshot-test-",
      });
      const layerEnvironment = layerEnvironmentFor(baseDir, false);
      const logPath = yield* Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        return environment.path.join(environment.logDir, "server-child.log");
      }).pipe(Effect.provide(layerEnvironment));

      yield* Effect.gen(function* () {
        const factory = yield* DesktopObservability.DesktopBackendOutputLogFactory;
        const outputLog = yield* factory.forInstance("primary");
        yield* outputLog.beginSession({ details: "pid=123" });
        yield* outputLog.writeOutputChunk("stdout", new TextEncoder().encode("before timeout\n"));
        yield* outputLog.persistFailureSnapshot({ details: "readiness timeout" });
        const prefix = "after timeout: ";
        const message = new TextEncoder().encode(`${prefix}échec\n`);
        const split = prefix.length + 1;
        yield* outputLog.writeOutputChunk("stderr", message.subarray(0, split));
        yield* outputLog.writeOutputChunk("stdout", new TextEncoder().encode("interleaved\n"));
        yield* outputLog.persistFailureSnapshot({ details: "mid-character snapshot" });
        yield* outputLog.writeOutputChunk("stderr", message.subarray(split));
        yield* outputLog.persistFailure({ details: "code=1" });
      }).pipe(
        Effect.annotateLogs({ runId: "test-run" }),
        Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(layerEnvironment))),
      );

      const records = yield* Effect.forEach(
        (yield* fileSystem.readFileString(logPath)).trimEnd().split("\n"),
        (line) => decodeDesktopBackendChildLogRecord(line),
      );
      const stderrBySession: Array<string> = [];
      for (const record of records) {
        if (record.annotations.phase === "START") stderrBySession.push("");
        if (record.annotations.stream === "stderr") {
          stderrBySession[stderrBySession.length - 1] += String(record.annotations.text);
        }
      }
      assert.equal(stderrBySession.at(-1), "after timeout: échec\n");
      assert.deepEqual(stderrBySession.slice(0, -1), ["", "after timeout: "]);
      assert.equal(records.at(-1)?.annotations.details, "code=1");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("retains only the last mebibyte of backend child output", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const baseDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-backend-output-bound-test-",
      });
      const layerEnvironment = layerEnvironmentFor(baseDir, false);
      const logPath = yield* Effect.gen(function* () {
        const environment = yield* DesktopEnvironment.DesktopEnvironment;
        return environment.path.join(environment.logDir, "server-child.log");
      }).pipe(Effect.provide(layerEnvironment));
      const maxBufferedBytes = 1024 * 1024;
      const discardedPrefixBytes = 128;
      const output = new Uint8Array(maxBufferedBytes + discardedPrefixBytes);
      output.fill("x".charCodeAt(0));
      output.fill("y".charCodeAt(0), 0, discardedPrefixBytes);
      output.set(new TextEncoder().encode("échec\n"), discardedPrefixBytes - 1);

      yield* Effect.scoped(
        Effect.gen(function* () {
          const factory = yield* DesktopObservability.DesktopBackendOutputLogFactory;
          const outputLog = yield* factory.forInstance("primary");
          yield* outputLog.beginSession({ details: "pid=123" });
          const pipeReadBytes = 64 * 1024;
          for (let offset = 0; offset < output.length; offset += pipeReadBytes) {
            yield* outputLog.writeOutputChunk(
              "stderr",
              output.subarray(offset, offset + pipeReadBytes),
            );
          }
          yield* outputLog.persistFailure({ details: "code=1" });
          yield* outputLog.beginSession({ details: "pid=456" });
          yield* outputLog.writeOutputChunk("stderr", output);
          yield* outputLog.persistFailure({ details: "code=1" });
          const err = (...bytes: Array<number>) =>
            outputLog.writeOutputChunk("stderr", Uint8Array.of(...bytes));
          const out = (reads: number) =>
            outputLog
              .writeOutputChunk("stdout", Uint8Array.of(0x7a))
              .pipe(Effect.repeat({ times: reads - 1 }));
          yield* outputLog.beginSession({ details: "pid=789" });
          yield* Effect.all([err(0xf0), err(0x9f), out(254), err(0x98, 0x80, 0x6f, 0x6b)]);
          yield* outputLog.persistFailureSnapshot({ details: "evicted lead byte" });
          yield* Effect.all([err(0xc3), out(256), err(0xa9, 0x6f, 0x6b)]);
          yield* outputLog.persistFailure({ details: "code=1" });
        }).pipe(
          Effect.provide(DesktopObservability.layer.pipe(Layer.provideMerge(layerEnvironment))),
        ),
      );

      const records = yield* Effect.forEach(
        (yield* fileSystem.readFileString(logPath)).trimEnd().split("\n"),
        (line) => decodeDesktopBackendChildLogRecord(line),
      );
      const text = records
        .filter((record) => record.annotations.stream === "stderr")
        .map((record) => String(record.annotations.text))
        .join("");
      assert.equal(text.split("\n", 1)[0], "chec");
      assert.equal(new TextEncoder().encode(text).byteLength, 2 * (maxBufferedBytes - 1) + 4);
      assert.isFalse(text.includes("y"));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("startup prunes only canonical rotation suffixes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-rotating-prune-test-",
      });
      const filePath = `${directory}/server-child.log`;
      const retained = ["1", "3", "04", "4.0", "4e0", "0x4", "+4", "notes"];
      for (const suffix of [...retained, "4", "50"]) {
        yield* fileSystem.writeFileString(`${filePath}.${suffix}`, suffix);
      }

      yield* DesktopObservability.makeRotatingLogFileWriter({ filePath, maxFiles: 3 });

      assert.deepEqual(
        (yield* fileSystem.readDirectory(directory)).sort(),
        retained.map((suffix) => `server-child.log.${suffix}`).sort(),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
  it.effect("keeps earlier backups while the active log cannot be renamed", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-rotating-locked-test-",
      });
      const filePath = `${directory}/server-child.log`;
      yield* fileSystem.writeFileString(`${filePath}.1`, "previous");
      yield* fileSystem.writeFileString(`${filePath}.2`, "oldest");
      const writer = yield* DesktopObservability.makeRotatingLogFileWriter({
        filePath,
        maxBytes: 4,
        maxFiles: 2,
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          rename: (source, target) =>
            source === filePath
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: source,
                  }),
                )
              : fileSystem.rename(source, target),
        }),
      );

      for (let attempt = 0; attempt < 3; attempt += 1) {
        yield* writer.writeText("12345\n");
      }

      assert.deepEqual(
        [
          yield* fileSystem.readFileString(`${filePath}.1`),
          yield* fileSystem.readFileString(`${filePath}.2`),
        ],
        ["previous", "oldest"],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps a log left staged by an interrupted rotation as a backup", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const directory = yield* fileSystem.makeTempDirectoryScoped({
        prefix: "t3-desktop-rotating-staged-test-",
      });
      const filePath = `${directory}/server-child.log`;
      yield* fileSystem.writeFileString(filePath, "active");
      yield* fileSystem.writeFileString(`${filePath}.rotating`, "staged");
      yield* fileSystem.writeFileString(`${filePath}.1`, "previous");
      const writer = yield* DesktopObservability.makeRotatingLogFileWriter({
        filePath,
        maxBytes: 8,
        maxFiles: 3,
      });

      yield* writer.writeText("12345\n");

      assert.deepEqual(
        [
          yield* fileSystem.readFileString(`${filePath}.1`),
          yield* fileSystem.readFileString(`${filePath}.2`),
          yield* fileSystem.readFileString(`${filePath}.3`),
          yield* fileSystem.exists(`${filePath}.rotating`),
        ],
        ["active", "staged", "previous", false],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
