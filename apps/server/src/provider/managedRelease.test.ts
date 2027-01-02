import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makeDeleteUnusedReleases } from "./managedRelease.ts";

const CODEX = ProviderDriverKind.make("codex");

const layerTest = Layer.mergeAll(
  ServerSettings.layer.pipe(
    Layer.provide(ServerSecretStore.layer),
    Layer.provide(ManagedPolicy.layerTest()),
    Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
    Layer.provideMerge(
      Layer.fresh(ServerConfig.layerTest(process.cwd(), { prefix: "managed-release-test-" })),
    ),
  ),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const settings = yield* ServerSettings.ServerSettingsService;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "managed-release-" });
  const release = path.join(root, "tools", "codex", "0.1.0");
  const executable = path.join(release, "bin", "codex");
  yield* fs.makeDirectory(path.dirname(executable), { recursive: true });
  yield* fs.writeFileString(executable, "#!/bin/sh\n", { mode: 0o755 });

  const saveCodex = (
    binaryPath: string,
    environment: ReadonlyArray<{ name: string; value: string; sensitive: boolean }> = [],
  ) =>
    settings.updateSettings({
      providerInstances: {
        [ProviderInstanceId.make("codex")]: { driver: CODEX, environment, config: { binaryPath } },
      },
    });

  /** Runs one cleanup; `processes` is the process list, or null when it cannot be read. */
  const releaseSurvives = Effect.fnUntraced(function* (
    input: { processes?: string | null; PATH?: string } = {},
  ) {
    const { processes = "n/usr/bin/true\n", PATH = "" } = input;
    const cleanup = Effect.gen(function* () {
      const deleteUnusedReleases = yield* makeDeleteUnusedReleases;
      yield* deleteUnusedReleases([release], (use) =>
        use((directory) => fs.remove(directory, { recursive: true }).pipe(Effect.orDie)),
      );
    });
    yield* cleanup.pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, {
        run: () =>
          Effect.succeed({
            stdout: processes ?? "",
            stderr: "",
            code: ChildProcessSpawner.ExitCode(processes === null ? 1 : 0),
            timedOut: false,
            stdoutTruncated: false,
            stderrTruncated: false,
            stdoutInvalidUtf8: false,
            stderrInvalidUtf8: false,
          }),
      }),
      // macOS reads the list through `ProcessRunner`, so the test controls it on every host.
      Effect.provideService(HostProcess.Platform, "darwin"),
      Effect.provideService(HostProcess.HomeDirectory, path.join(root, "home")),
      Effect.provideService(HostProcess.Environment, { PATH }),
    );
    return yield* fs.exists(release);
  });
  return { fs, path, settings, root, release, executable, saveCodex, releaseSurvives };
});

// Paths and modes here are POSIX ones.
describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("superseded releases", () => {
  it.live("deletes a superseded release that nothing uses", () =>
    Effect.gen(function* () {
      const { releaseSurvives } = yield* fixture;
      expect(yield* releaseSurvives()).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("keeps a superseded release that a running process was started from", () =>
    Effect.gen(function* () {
      const { executable, releaseSurvives } = yield* fixture;
      expect(yield* releaseSurvives({ processes: `n${executable}\n` })).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live.each(["direct", "symlink", "PATH"] as const)(
    "keeps a superseded release that settings start from (%s)",
    (reference) =>
      Effect.gen(function* () {
        const { fs, path, root, executable, saveCodex, releaseSurvives } = yield* fixture;
        const link = path.join(root, "bin", "codex");
        yield* fs.makeDirectory(path.dirname(link));
        yield* fs.symlink(executable, link);
        if (reference !== "PATH") yield* saveCodex(reference === "direct" ? executable : link);
        expect(
          yield* releaseSurvives(reference === "PATH" ? { PATH: path.dirname(link) } : {}),
        ).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live("keeps every release when the process list cannot be read", () =>
    Effect.gen(function* () {
      const { releaseSurvives } = yield* fixture;
      expect(yield* releaseSurvives({ processes: null })).toBe(true);
      expect(yield* releaseSurvives({ processes: "" })).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );

  it.live.each([
    ["cannot be parsed", '{"providerInstances": {'],
    [
      "leave out an instance with an invalid key",
      '{"providerInstances": {"not a valid key!": {"driver": "codex"}}}',
    ],
  ])("keeps every release when saved settings %s", ([, contents]) =>
    Effect.gen(function* () {
      const { fs, releaseSurvives } = yield* fixture;
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      yield* fs.writeFileString(settingsPath, contents!);
      expect(yield* releaseSurvives()).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(layerTest)),
  );
});
