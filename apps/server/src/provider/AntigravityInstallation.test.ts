import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { vi } from "vite-plus/test";

import * as AntigravityInstallation from "./AntigravityInstallation.ts";
import * as ModelManifest from "./ModelManifest.ts";
import { type AntigravityCliReleaseAsset } from "./antigravityCliRelease.ts";

const managedLock = vi.hoisted(() => ({ lose: async () => {} }));
vi.mock("proper-lockfile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("proper-lockfile")>();
  return {
    ...actual,
    lock: async (file: string, options: Parameters<typeof actual.lock>[1]) => {
      const release = await actual.lock(file, options);
      managedLock.lose = async () => {
        await release();
        options?.onCompromised?.(new Error("lock lost"));
      };
      return release;
    },
  };
});

const serverContents = "antigravity runtime\n";
const previousReleaseId = "1".repeat(64);
const previousVersion = "1.5.3";
const assetVersion = "1.5.5";
const encodeJsonString = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
// One regular member, `antigravity`, holding serverContents.
const cliTarball = Buffer.from(
  "H4sIAAAAAAACE+3RMQ7CQAwEQNe8Ik8wgYj3XIFQCiiOCxK/56CJRA9CYqZZrxsXLpc2n2q5ze0en5LdYZpe2b1n5rhf5+d+m+MuY8j4guXaSu3n4z+V9f9DXXo5HzcBAAAAAAAAAADAz3sA56lbdQAoAAA=",
  "base64",
);

// Linux platform mocks cannot enforce POSIX exec bits on NTFS; use the host platform.
const hostPlatform: NodeJS.Platform =
  HostProcess.Platform.defaultValue() === "win32" ? "win32" : "linux";
const completeArchive = hostPlatform === "win32" ? Buffer.from(serverContents) : cliTarball;
const executableName = hostPlatform === "win32" ? "agy.exe" : "antigravity";

const releaseAsset = Effect.fn("test.antigravityReleaseAsset")(function* (
  archive: Uint8Array = completeArchive,
  platform: NodeJS.Platform = hostPlatform,
) {
  const digest = yield* Digest.Digest;
  return {
    version: assetVersion,
    url: "https://storage.googleapis.com/antigravity-test",
    sha512: Hex.encode(yield* digest.digest(Digest.sha512, archive).pipe(Effect.orDie)),
    executable: { name: platform === "win32" ? "agy.exe" : "antigravity" },
    format: platform === "win32" ? "executable" : "tar.gz",
  } satisfies AntigravityCliReleaseAsset;
});

const writeRelease = Effect.fn("test.writeAntigravityRelease")(function* (
  managedDirectory: string,
  release: { readonly releaseId: string; readonly version: string; readonly name: string },
  active = true,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = path.join(managedDirectory, "versions", release.releaseId);
  yield* fs.makeDirectory(directory, { recursive: true });
  yield* fs.writeFileString(path.join(directory, release.name), serverContents, { mode: 0o755 });
  yield* fs.writeFileString(
    path.join(directory, ".install-complete.json"),
    encodeJsonString({
      releaseId: release.releaseId,
      version: release.version,
      executable: { name: release.name, bytes: Buffer.byteLength(serverContents) },
    }),
  );
  if (active) {
    yield* fs.writeFileString(
      path.join(managedDirectory, "active.json"),
      encodeJsonString({ releaseId: release.releaseId }),
    );
  }
});

const assetRelease = (asset: AntigravityCliReleaseAsset) => ({
  releaseId: asset.sha512.slice(0, 64),
  version: asset.version,
  name: asset.executable.name,
});

interface HarnessOptions {
  readonly baseDir?: string;
  readonly asset?: AntigravityCliReleaseAsset | null;
  readonly archive?: Buffer;
  readonly body?: Stream.Stream<Uint8Array> | undefined;
  readonly download?: (
    request: HttpClientRequest.HttpClientRequest,
  ) => HttpClientResponse.HttpClientResponse;
  readonly platform?: NodeJS.Platform;
  readonly arch?: NodeJS.Architecture;
  readonly path?: string;
  readonly previous?: boolean;
  readonly fileSystem?: FileSystem.FileSystem;
  readonly spawner?: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly validate?: AntigravityInstallation.AntigravityInstallationOptions["validate"];
  readonly useDefaultValidation?: boolean;
  readonly connectTimeout?: boolean;
  readonly manifest?: Effect.Effect<ModelManifest.ModelManifestData>;
  readonly native?: boolean;
  readonly nativeVersion?: string;
  readonly nativeManifest?: (manifest: { version: string; url: string; sha512: string }) => unknown;
  readonly beforeManifest?: Effect.Effect<void>;
  readonly updateChecksEnabled?: Effect.Effect<boolean>;
}

const makeHarness = Effect.fn("test.makeAntigravityInstallation")(function* (
  options: HarnessOptions = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;
  const baseDir =
    options.baseDir ?? (yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-test-" }));
  const platform = options.platform ?? hostPlatform;
  const arch = options.arch ?? "x64";
  const archive = options.archive ?? completeArchive;
  const asset =
    options.asset === undefined ? yield* releaseAsset(archive, platform) : options.asset;
  const managedDirectory = path.join(baseDir, "tools", "antigravity-acp", `${platform}-${arch}`);
  if (options.baseDir === undefined && HostProcess.Platform.defaultValue() !== "win32") {
    const versionsDir = path.join(managedDirectory, "versions");
    yield* Effect.addFinalizer(() =>
      fs.readDirectory(versionsDir).pipe(
        Effect.flatMap((entries) =>
          Effect.forEach(entries, (entry) =>
            fs.chmod(path.join(versionsDir, entry), 0o700).pipe(Effect.ignore),
          ),
        ),
        Effect.ignore,
      ),
    );
  }
  if (options.previous) {
    yield* writeRelease(managedDirectory, {
      releaseId: previousReleaseId,
      version: previousVersion,
      name: platform === "win32" ? "agy.exe" : "antigravity",
    });
  }
  const stagingReleased = yield* Deferred.make<void>();
  const requests: string[] = [];
  const validations: Array<{
    executable: AntigravityInstallation.AntigravityExecutable;
    version: string;
  }> = [];
  const installationFs = options.fileSystem ?? fs;
  const trackedFs = FileSystem.FileSystem.of({
    ...installationFs,
    makeTempDirectoryScoped: (settings) =>
      settings?.prefix === ".install-"
        ? Effect.acquireRelease(installationFs.makeTempDirectory(settings), (directory) =>
            fs
              .remove(directory, { recursive: true, force: true })
              .pipe(Effect.orDie, Effect.andThen(Deferred.succeed(stagingReleased, undefined))),
          )
        : installationFs.makeTempDirectoryScoped(settings),
  });
  const installation = yield* AntigravityInstallation.makeAntigravityInstallation({
    baseDir,
    ...(options.native ? {} : { releaseAsset: asset }),
    ...(options.updateChecksEnabled === undefined
      ? {}
      : { updateChecksEnabled: options.updateChecksEnabled }),
    ...(options.useDefaultValidation
      ? {}
      : {
          validate: (executable: AntigravityInstallation.AntigravityExecutable, version: string) =>
            Effect.sync(() => validations.push({ executable, version })).pipe(
              Effect.andThen(options.validate?.(executable, version) ?? Effect.void),
            ),
        }),
  }).pipe(
    options.spawner
      ? Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, options.spawner)
      : (effect) => effect,
    Effect.provideService(FileSystem.FileSystem, trackedFs),
    Effect.provideService(HostProcess.Platform, platform),
    Effect.provideService(HostProcess.Architecture, arch),
    Effect.provideService(HostProcess.Environment, { PATH: options.path ?? "" }),
    Effect.provideService(ModelManifest.ModelManifest, {
      current: options.manifest ?? Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      refresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      forceRefresh: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      refreshOnDemand: Effect.succeed(ModelManifest.BUNDLED_MODEL_MANIFEST),
      refreshInBackground: Effect.void,
    }),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.suspend(() => {
          requests.push(request.url);
          if (request.url.includes("/manifests/")) {
            return Effect.gen(function* () {
              yield* options.beforeManifest ?? Effect.void;
              const version = options.nativeVersion ?? "1.5.7";
              const folder = platform === "win32" ? "windows-x64" : "linux-x64";
              const manifest = {
                version,
                url: `https://storage.googleapis.com/antigravity-public/antigravity-cli/${version}-123/${folder}/cli_${platform === "win32" ? "windows_x64.exe" : "linux_x64.tar.gz"}`,
                sha512: Hex.encode(yield* digest.digest(Digest.sha512, archive).pipe(Effect.orDie)),
              };
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify(options.nativeManifest?.(manifest) ?? manifest)),
              );
            });
          }
          if (options.connectTimeout) {
            return Effect.fail(
              new HttpClientError.HttpClientError({
                reason: new HttpClientError.TransportError({
                  request,
                  cause: new Error("Connect Timeout Error (attempted address: dl.google.com:443)"),
                }),
              }),
            );
          }
          if (options.download) return Effect.succeed(options.download(request));
          const response = HttpClientResponse.fromWeb(
            request,
            new Response(null, { headers: { "content-length": String(archive.byteLength) } }),
          );
          return Effect.succeed(
            Object.defineProperty(response, "stream", {
              value:
                options.body ??
                Stream.make(
                  archive.subarray(0, 31),
                  archive.subarray(31, 149),
                  archive.subarray(149),
                ),
            }),
          );
        }),
      ),
    ),
  );
  return { installation, fs, path, baseDir, requests, validations, stagingReleased };
});

const terminalState = (installation: AntigravityInstallation.AntigravityInstallation["Service"]) =>
  installation.changes.pipe(
    Stream.filter((state) => ["succeeded", "failed", "cancelled"].includes(state.phase)),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const expectPreviousRelease = Effect.fn("test.expectPreviousAntigravityRelease")(function* (
  installation: AntigravityInstallation.AntigravityInstallation["Service"],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const resolved = yield* installation.resolve();
  expect(resolved.version).toBe(previousVersion);
  expect(resolved.managedVersionDirectory).toBe(
    path.join(installation.managedDirectory, "versions", previousReleaseId),
  );
  expect(yield* fs.readFileString(resolved.executablePath)).toBe(serverContents);
  expect((yield* installation.state).installedVersion).toBe(previousVersion);
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("Antigravity installation", (it) => {
  it.effect.each([...new Set(["win32", hostPlatform])] as NodeJS.Platform[])(
    "replaces a managed runtime from before the Antigravity CLI on %s",
    (platform) =>
      Effect.gen(function* () {
        const archive = platform === "win32" ? Buffer.from(serverContents) : cliTarball;
        const { installation, validations, requests, fs, path, baseDir, stagingReleased } =
          yield* makeHarness({ native: true, archive, platform });
        // A 1.4.x install recorded agy_acp_server with its localharness_external sibling.
        const legacyId = "2".repeat(64);
        const legacyDirectory = path.join(installation.managedDirectory, "versions", legacyId);
        yield* fs.makeDirectory(legacyDirectory, { recursive: true });
        yield* fs.writeFileString(
          path.join(legacyDirectory, "agy_acp_server.par"),
          serverContents,
          {
            mode: 0o755,
          },
        );
        yield* fs.writeFileString(
          path.join(legacyDirectory, ".install-complete.json"),
          encodeJsonString({
            releaseId: legacyId,
            version: "1.4.5",
            executable: { name: "agy_acp_server.par", bytes: Buffer.byteLength(serverContents) },
            harness: { name: "localharness_external", bytes: 1 },
          }),
        );
        yield* fs.writeFileString(
          path.join(installation.managedDirectory, "active.json"),
          encodeJsonString({ releaseId: legacyId }),
        );
        expect(yield* installation.resolve().pipe(Effect.flip)).toMatchObject({
          operation: "resolve",
          detail: expect.stringContaining("Antigravity 1.4.5 predates the Antigravity CLI"),
        });
        // A restart keeps a valid legacy version, so the shared update flow can offer its replacement.
        const outdated = yield* makeHarness({ baseDir, native: true, archive, platform });
        expect(yield* outdated.installation.state).toMatchObject({
          phase: "failed",
          installedVersion: "1.4.5",
        });
        // Blank legacy metadata must not violate ProviderInstallState's non-empty version contract.
        const blankRecord = yield* makeHarness({ native: true, archive, platform });
        const blankDirectory = path.join(
          blankRecord.installation.managedDirectory,
          "versions",
          legacyId,
        );
        yield* fs.makeDirectory(blankDirectory, { recursive: true });
        yield* fs.writeFileString(
          path.join(blankDirectory, ".install-complete.json"),
          encodeJsonString({
            releaseId: legacyId,
            version: "   ",
            executable: { name: "agy_acp_server.par", bytes: Buffer.byteLength(serverContents) },
          }),
        );
        yield* fs.writeFileString(
          path.join(blankRecord.installation.managedDirectory, "active.json"),
          encodeJsonString({ releaseId: legacyId }),
        );
        const blankRestarted = yield* makeHarness({
          baseDir: blankRecord.baseDir,
          native: true,
          archive,
          platform,
        });
        expect(yield* blankRestarted.installation.state).toMatchObject({
          phase: "failed",
          installedVersion: null,
        });
        yield* installation.start;
        expect(yield* terminalState(installation)).toMatchObject({
          phase: "succeeded",
          installedVersion: "1.5.7",
        });
        yield* Deferred.await(stagingReleased);
        const resolved = yield* installation.resolve();
        expect(resolved).toMatchObject({ source: "managed", version: "1.5.7" });
        expect(validations).toHaveLength(1);
        expect(yield* fs.exists(legacyDirectory)).toBe(false);
        expect(yield* fs.readFileString(resolved.executablePath)).toBe(serverContents);
        expect(requests.some((url) => url.includes("/manifests/"))).toBe(true);
        const restarted = yield* makeHarness({
          baseDir,
          native: true,
          archive,
          platform,
          nativeVersion: "1.5.6",
        });
        expect(yield* restarted.installation.start).toMatchObject({
          phase: "verifying",
          message: "Checking the installed runtime.",
        });
        expect(yield* terminalState(restarted.installation)).toMatchObject({
          phase: "succeeded",
          installedVersion: "1.5.7",
        });
        expect(restarted.requests.filter((url) => url.includes("storage.googleapis.com"))).toEqual(
          [],
        );
        expect((yield* restarted.installation.resolve()).executablePath).toBe(
          resolved.executablePath,
        );
      }),
  );

  // These tar fixtures exercise the POSIX extraction path; Windows downloads one executable.
  it.effect.skipIf(hostPlatform === "win32")(
    "rejects unsafe native tar members before activation",
    () =>
      Effect.gen(function* () {
        for (const archive of [
          "H4sIAAAAAAACE+3OMQqDQBAFUI/iCYxZJPdZMIRtFHQN5PYOKbW2EN5j4P9iYCZPtXyW/C3111ylD69h+Gc45rk/U4r1NnXdI2be6lrG90XPbWvNS5xvAAAAAAAAAAAA4D523kNDtgAoAAA=",
          "H4sIAAAAAAACE+3RMQ7CMBAEQNe8Ii8IBhzxHhcIpYDCcSLxewwNiJ4IiZlmb6+54vp+m691PJe8jPUWviI2x2F4ZvOZMe7Ta37sdzGlQ+hiWME81Vza+fCf3p7flbmVy2kTAAAAAAAAAAAA+Hl3jhn2/wAoAAA=",
          "H4sIAAAAAAACE+3TPQrCQBAG0K09RY4wRoPn2UJCClOsG8Hbu6YJ2CtI3mvmp5li+PJcp7Hkx1Sf6VuiuQzDWpvPGtGft/69P0Z/itRF+oHlXnNp59M+5e3/XVnacLseEnv8v/zLv/wDAAAAAAAAAPyZF/c+VksAKAAA",
        ]) {
          const { installation, validations } = yield* makeHarness({
            native: true,
            archive: Buffer.from(archive, "base64"),
            platform: "linux",
            previous: true,
          });
          yield* installation.start;
          expect((yield* terminalState(installation)).phase).toBe("failed");
          expect(validations).toEqual([]);
          yield* expectPreviousRelease(installation);
        }
      }),
  );

  it.effect.each([true, false])(
    "respects background update checks (%s) while allowing explicit installation",
    (enabled) =>
      Effect.gen(function* () {
        const { installation, requests } = yield* makeHarness({
          native: true,
          archive: Buffer.from(serverContents),
          platform: "win32",
          updateChecksEnabled: Effect.succeed(enabled),
        });
        yield* installation.checkForUpdate;
        if (enabled) {
          yield* installation.changes.pipe(
            Stream.filter((value) => value.version === "1.5.7"),
            Stream.runHead,
          );
          yield* installation.state;
          expect(requests).toHaveLength(1);
          yield* installation.checkForUpdate;
          expect(requests).toHaveLength(1);
          yield* installation.invalidateUpdateCheck;
          yield* installation.checkForUpdate;
          expect(requests).toHaveLength(2);
        } else {
          yield* installation.changes.pipe(Stream.runHead);
          expect(requests).toEqual([]);
        }
        yield* installation.start;
        expect((yield* terminalState(installation)).phase).toBe("succeeded");
      }),
  );

  it.effect(
    "offers no removal when the managed directory holds only an empty versions folder",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-test-" });
        yield* fs.makeDirectory(
          path.join(baseDir, "tools", "antigravity-acp", `${hostPlatform}-x64`, "versions"),
          { recursive: true },
        );
        const { installation } = yield* makeHarness({ baseDir });
        expect((yield* installation.state).canRemove).toBe(false);
      }),
  );

  it.effect.skipIf(hostPlatform === "win32" || process.getuid?.() === 0)(
    "still offers removal when a nonempty versions folder cannot be listed",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-test-" });
        const versionsDir = path.join(
          baseDir,
          "tools",
          "antigravity-acp",
          `${hostPlatform}-x64`,
          "versions",
        );
        yield* fs.makeDirectory(path.join(versionsDir, ".install-partial"), { recursive: true });
        yield* fs.chmod(versionsDir, 0o300);
        yield* Effect.addFinalizer(() => fs.chmod(versionsDir, 0o700).pipe(Effect.ignore));
        const { installation } = yield* makeHarness({ baseDir });
        expect((yield* installation.state).canRemove).toBe(true);
      }),
  );

  it.effect("keeps withdrawn native releases from activating or launching", () =>
    Effect.gen(function* () {
      let withdrawn = false;
      const manifest = Effect.sync(() =>
        withdrawn
          ? ({
              ...ModelManifest.BUNDLED_MODEL_MANIFEST,
              compatibility: [
                {
                  driver: "antigravity",
                  t3CodeRange: ">=0.0.42",
                  ranges: [{ range: ">=1.5.7", status: "broken" }],
                },
              ],
            } satisfies ModelManifest.ModelManifestData)
          : ModelManifest.BUNDLED_MODEL_MANIFEST,
      );
      const first = yield* makeHarness({
        native: true,
        archive: Buffer.from(serverContents),
        platform: "win32",
        previous: true,
        manifest,
        validate: () =>
          Effect.sync(() => {
            withdrawn = true;
          }),
      });
      const beforeFailed = yield* first.installation.state;
      yield* first.installation.start;
      expect(yield* terminalState(first.installation)).toMatchObject({
        phase: "failed",
        source: beforeFailed.source,
        installedVersion: beforeFailed.installedVersion,
        executablePath: beforeFailed.executablePath,
        // The withdrawn release is no longer offered once its install fails.
        version: beforeFailed.installedVersion,
      });
      yield* expectPreviousRelease(first.installation);
      withdrawn = false;
      const retry = yield* makeHarness({
        baseDir: first.baseDir,
        native: true,
        archive: Buffer.from(serverContents),
        platform: "win32",
        manifest,
      });
      yield* retry.installation.start;
      expect((yield* terminalState(retry.installation)).phase).toBe("succeeded");
      withdrawn = true;
      expect(yield* retry.installation.fetchChannelVersion).toBe("1.5.7");
      expect(yield* retry.installation.latestVersion).toBeNull();
      expect((yield* retry.installation.state).version).toBeNull();
      expect(yield* retry.installation.resolve().pipe(Effect.flip)).toMatchObject({
        operation: "resolve",
      });
      expect(yield* retry.installation.start.pipe(Effect.flip)).toMatchObject({
        operation: "start",
      });
      const recovery = yield* makeHarness({
        baseDir: first.baseDir,
        native: true,
        nativeVersion: "1.5.6",
        archive: Buffer.from("recovery runtime"),
        platform: "win32",
        manifest,
      });
      yield* recovery.installation.checkForUpdate;
      expect(yield* recovery.installation.state).toMatchObject({
        installedVersion: "1.5.7",
        version: "1.5.6",
      });
      yield* recovery.installation.start;
      expect(yield* terminalState(recovery.installation)).toMatchObject({
        phase: "succeeded",
        installedVersion: "1.5.6",
      });
    }),
  );

  it.effect("syncs managed state when active.json changes outside the process", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const asset = yield* releaseAsset();
      const { installation } = yield* makeHarness({
        previous: true,
        asset: { ...asset, version: previousVersion },
      });
      expect(yield* installation.state).toMatchObject({
        source: "managed",
        installedVersion: previousVersion,
        version: previousVersion,
        canRemove: true,
      });
      const nextReleaseId = "3".repeat(64);
      const nextVersion = "1.5.4";
      yield* writeRelease(installation.managedDirectory, {
        releaseId: nextReleaseId,
        version: nextVersion,
        name: executableName,
      });
      const nextExecutablePath = path.join(
        installation.managedDirectory,
        "versions",
        nextReleaseId,
        executableName,
      );
      // An update check reads active.json and raises the offered version to the newer install.
      yield* installation.checkForUpdate;
      expect(yield* installation.state).toMatchObject({
        source: "managed",
        installedVersion: nextVersion,
        executablePath: nextExecutablePath,
        version: nextVersion,
        canRemove: true,
      });
      const resolved = yield* installation.resolve();
      expect(resolved).toMatchObject({
        source: "managed",
        version: nextVersion,
        executablePath: nextExecutablePath,
      });
      // An older active release is reported as installed while the eligible release stays offered.
      const olderReleaseId = "4".repeat(64);
      yield* writeRelease(installation.managedDirectory, {
        releaseId: olderReleaseId,
        version: "1.5.2",
        name: executableName,
      });
      const older = yield* installation.resolve();
      expect(older.version).toBe("1.5.2");
      expect(yield* installation.state).toMatchObject({
        source: "managed",
        installedVersion: "1.5.2",
        executablePath: older.executablePath,
        version: previousVersion,
        canRemove: true,
      });
      // Removing the active pointer externally clears the installed state but keeps removal
      // available while the versions directory still holds runtimes.
      yield* fs.remove(path.join(installation.managedDirectory, "active.json"), { force: true });
      expect(yield* installation.resolve().pipe(Effect.option)).toEqual(Option.none());
      expect(yield* installation.state).toMatchObject({
        source: null,
        installedVersion: null,
        executablePath: null,
        version: previousVersion,
        canRemove: true,
      });
      const versionsDirectory = path.join(installation.managedDirectory, "versions");
      for (const entry of yield* fs.readDirectory(versionsDirectory)) {
        yield* fs.chmod(path.join(versionsDirectory, entry), 0o700);
      }
      yield* fs.remove(installation.managedDirectory, { recursive: true, force: true });
      expect(yield* installation.resolve().pipe(Effect.option)).toEqual(Option.none());
      expect(yield* installation.state).toMatchObject({
        source: null,
        installedVersion: null,
        executablePath: null,
        version: previousVersion,
        canRemove: false,
      });
    }),
  );

  it.effect("discovers subsequent native releases from Google's CLI channel", () =>
    Effect.gen(function* () {
      const first = yield* makeHarness({
        native: true,
        archive: Buffer.from(serverContents),
        platform: "win32",
      });
      yield* first.installation.start;
      expect((yield* terminalState(first.installation)).phase).toBe("succeeded");
      const initialPath = (yield* first.installation.resolve()).executablePath;
      const next = yield* makeHarness({
        baseDir: first.baseDir,
        native: true,
        nativeVersion: "1.5.8",
        archive: Buffer.from("next runtime"),
        platform: "win32",
      });
      yield* next.installation.start;
      expect(yield* terminalState(next.installation)).toMatchObject({
        phase: "succeeded",
        installedVersion: "1.5.8",
      });
      const nextPath = (yield* next.installation.resolve()).executablePath;
      expect(nextPath).not.toBe(initialPath);
      const republished = yield* makeHarness({
        baseDir: first.baseDir,
        native: true,
        nativeVersion: "1.5.8",
        archive: Buffer.from("republished runtime"),
        platform: "win32",
      });
      yield* republished.installation.start;
      expect((yield* terminalState(republished.installation)).phase).toBe("succeeded");
      expect((yield* republished.installation.resolve()).executablePath).not.toBe(nextPath);
      const offline = yield* makeHarness({
        baseDir: first.baseDir,
        native: true,
        nativeManifest: () => ({}),
        archive: Buffer.from("unused"),
        platform: "win32",
      });
      yield* offline.installation.start;
      expect(yield* terminalState(offline.installation)).toMatchObject({
        phase: "succeeded",
        installedVersion: "1.5.8",
      });
      expect(offline.requests.filter((url) => url.includes("storage.googleapis.com"))).toEqual([]);
    }),
  );

  it.effect.each([
    {
      name: "invalid checksum",
      change: (manifest: { version: string; url: string; sha512: string }) => ({
        ...manifest,
        sha512: "0".repeat(128),
      }),
    },
    {
      name: "foreign download",
      change: (manifest: { version: string; url: string; sha512: string }) => ({
        ...manifest,
        url: "https://example.com/agy.exe",
      }),
    },
  ])("rejects a native $name and preserves the previous release", ({ change }) =>
    Effect.gen(function* () {
      const { installation, validations, requests } = yield* makeHarness({
        native: true,
        nativeManifest: change,
        archive: Buffer.from(serverContents),
        platform: "win32",
        previous: true,
      });
      const result = yield* Effect.result(installation.start);
      // Without an acceptable release, start re-verifies the installed one.
      if (result._tag === "Success") yield* terminalState(installation);
      expect(validations.map(({ version }) => version)).not.toContain("1.5.7");
      expect(requests.some((url) => url.startsWith("https://example.com"))).toBe(false);
      yield* expectPreviousRelease(installation);
    }),
  );

  // Real .cmd shims through cmd.exe, so only a Windows host can run it.
  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "runs a Windows PATH agy.cmd for its version and passes over an antigravity launcher",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-agy-cmd-test-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const launcherDirectory = path.join(baseDir, "IDE bin");
        const cliDirectory = path.join(baseDir, "cli bin");
        yield* fs.makeDirectory(launcherDirectory);
        yield* fs.makeDirectory(cliDirectory);
        yield* fs.writeFileString(
          path.join(launcherDirectory, "antigravity.cmd"),
          "@echo off\r\nexit /b 0\r\n",
        );
        yield* fs.writeFileString(
          path.join(cliDirectory, "agy.cmd"),
          '@echo off\r\nif "%~1"=="--version" echo 1.5.18\r\nexit /b 0\r\n',
        );
        const hostEnvironment = HostProcess.Environment.defaultValue();
        const environment = (...directories: ReadonlyArray<string>): NodeJS.ProcessEnv => ({
          SystemRoot: hostEnvironment.SystemRoot,
          ComSpec: hostEnvironment.ComSpec,
          PATHEXT: ".EXE;.CMD",
          PATH: directories.join(";"),
        });
        const { installation } = yield* makeHarness({ baseDir, previous: true });

        const fromPath = yield* installation.resolve(
          undefined,
          environment(launcherDirectory, cliDirectory),
        );
        expect(fromPath).toMatchObject({ source: "path", version: "1.5.18" });
        expect(fromPath.executablePath.toLowerCase()).toBe(
          path.join(cliDirectory, "agy.cmd").toLowerCase(),
        );
        expect(
          yield* installation.resolve(undefined, environment(launcherDirectory)),
        ).toMatchObject({ source: "managed", version: previousVersion });
      }),
  );

  it.effect("keeps the managed runtime over a PATH agy that is older or not recommended", () =>
    Effect.gen(function* () {
      const { installation, baseDir, fs, path } = yield* makeHarness();
      const binDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-version-test-" });
      const onWindows = hostPlatform === "win32";
      yield* fs.writeFileString(
        path.join(binDirectory, onWindows ? "agy.cmd" : "agy"),
        onWindows
          ? '@echo off\r\nif "%~1"=="--version" echo %FAKE_AGY_VERSION%\r\nexit /b 0\r\n'
          : '#!/bin/sh\nif [ "$1" = --version ]; then printf \'%s\\n\' "$FAKE_AGY_VERSION"; fi\n',
        { mode: 0o755 },
      );
      const hostEnvironment = HostProcess.Environment.defaultValue();
      const resolveWithPathAgy = (version: string) =>
        installation.resolve(undefined, {
          ...(onWindows
            ? {
                SystemRoot: hostEnvironment.SystemRoot,
                ComSpec: hostEnvironment.ComSpec,
                PATHEXT: ".CMD",
              }
            : {}),
          PATH: binDirectory,
          FAKE_AGY_VERSION: version,
        });
      const installManaged = (releaseId: string, version: string) =>
        writeRelease(path.join(baseDir, "tools", "antigravity-acp", `${hostPlatform}-x64`), {
          releaseId: releaseId.repeat(64),
          version,
          name: executableName,
        });

      expect(yield* resolveWithPathAgy("1.5.5")).toMatchObject({ source: "path" });

      yield* installManaged("1", "1.5.26");
      for (const older of ["1.5.5", "1.5.18"]) {
        expect(yield* resolveWithPathAgy(older)).toMatchObject({
          source: "managed",
          version: "1.5.26",
        });
      }
      for (const current of ["1.5.26", "1.5.27"]) {
        expect(yield* resolveWithPathAgy(current)).toMatchObject({
          source: "path",
          version: current,
        });
      }

      // Below the recommended 1.5.12, even an older managed runtime wins: it can be updated here.
      yield* installManaged("2", "1.5.3");
      expect(yield* resolveWithPathAgy("1.5.5")).toMatchObject({
        source: "managed",
        version: "1.5.3",
      });

      // A withdrawn managed install must not block a working PATH CLI.
      yield* installManaged("3", "1.5.0");
      expect(yield* resolveWithPathAgy("1.5.5")).toMatchObject({ source: "path" });
    }),
  );

  it.effect("reports missing Node before downloading the standalone provider runtime", () =>
    Effect.gen(function* () {
      const { installation, requests, validations } = yield* makeHarness();
      yield* installation.start;
      expect(yield* terminalState(installation)).toMatchObject({
        phase: "failed",
        message: expect.stringContaining("Install Node.js"),
      });
      expect(requests).toEqual([]);
      expect(validations).toEqual([]);
    }).pipe(Effect.provideService(HostProcess.IsExecutable, true)),
  );

  it.effect("verifies the executable before activating a streamed download", () =>
    Effect.gen(function* () {
      const enteredValidation = yield* Deferred.make<void>();
      const finishValidation = yield* Deferred.make<void>();
      const { installation, fs, path, validations, requests, stagingReleased } = yield* makeHarness(
        {
          previous: true,
          validate: () =>
            Deferred.succeed(enteredValidation, undefined).pipe(
              Effect.andThen(Deferred.await(finishValidation)),
            ),
        },
      );
      const initial = yield* installation.changes.pipe(
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      expect(initial).toMatchObject({ phase: "idle", installedVersion: previousVersion });
      const started = yield* installation.start;
      expect(started).toMatchObject({ phase: "downloading", downloadedBytes: 0 });
      yield* Deferred.await(enteredValidation);
      yield* expectPreviousRelease(installation);
      const validation = validations[0];
      expect(validation?.version).toBe(assetVersion);
      if (!validation) return yield* Effect.die("Expected runtime validation.");
      expect(yield* fs.readFileString(validation.executable.executablePath)).toBe(serverContents);

      yield* Deferred.succeed(finishValidation, undefined);
      expect(yield* terminalState(installation)).toMatchObject({
        phase: "succeeded",
        operationId: started.operationId,
        source: "managed",
        installedVersion: assetVersion,
        totalBytes: expect.any(Number),
      });
      yield* Deferred.await(stagingReleased);
      const selected = yield* installation.resolve();
      expect(selected).toMatchObject({ source: "managed", version: assetVersion });
      expect(yield* fs.readFileString(selected.executablePath)).toBe(serverContents);
      expect(yield* fs.readDirectory(path.join(installation.managedDirectory, "versions"))).toEqual(
        [assetRelease(yield* releaseAsset()).releaseId],
      );
      expect(requests).toEqual([(yield* releaseAsset()).url]);
    }),
  );

  it.effect.each([
    { name: "mid-stream", dropAfter: 10, resumeStatus: 206 },
    { name: "after the last byte", dropAfter: completeArchive.byteLength, resumeStatus: 416 },
  ])("resumes a download after the connection drops $name", ({ dropAfter, resumeStatus }) =>
    Effect.gen(function* () {
      const archive = completeArchive;
      const asset = yield* releaseAsset(archive);
      let attempts = 0;
      const { installation } = yield* makeHarness({
        archive,
        asset,
        previous: true,
        download: (request) => {
          attempts += 1;
          const range = /^bytes=(\d+)-$/u.exec(request.headers["range"] ?? "");
          const start = range ? Number(range[1]) : 0;
          const body = archive.subarray(start);
          const response = HttpClientResponse.fromWeb(
            request,
            new Response(null, {
              status: range ? resumeStatus : 200,
              headers: {
                "accept-ranges": "bytes",
                etag: '"antigravity-test"',
                "content-length": String(body.byteLength),
                ...(range
                  ? {
                      "content-range": `bytes ${start}-${archive.byteLength - 1}/${archive.byteLength}`,
                    }
                  : {}),
              },
            }),
          );
          const stream =
            attempts === 1
              ? Stream.make(body.subarray(0, dropAfter)).pipe(
                  Stream.concat(
                    Stream.fail(
                      new HttpClientError.HttpClientError({
                        reason: new HttpClientError.DecodeError({
                          request,
                          response,
                          cause: new TypeError("terminated"),
                        }),
                      }),
                    ),
                  ),
                )
              : Stream.make(body);
          return Object.defineProperty(response, "stream", { value: stream });
        },
      });
      yield* installation.start;
      expect(yield* terminalState(installation)).toMatchObject({
        phase: "succeeded",
        installedVersion: assetVersion,
      });
      expect(attempts).toBe(2);
    }),
  );

  it.effect.each([
    { name: "checksum mismatch", completeAsset: { sha512: "2".repeat(128) } },
    { name: "short download", archive: completeArchive.subarray(0, -1), completeAsset: {} },
    {
      name: "oversized download",
      archive: Buffer.concat([completeArchive, Buffer.from("extra")]),
      completeAsset: {},
    },
  ])("rejects $name before runtime validation", ({ completeAsset, ...options }) =>
    Effect.gen(function* () {
      const asset =
        completeAsset === undefined ? undefined : { ...(yield* releaseAsset()), ...completeAsset };
      const { installation, validations, stagingReleased, fs, path } = yield* makeHarness({
        ...options,
        ...(asset === undefined ? {} : { asset }),
        previous: true,
      });
      yield* installation.start;
      const state = yield* terminalState(installation);
      expect(state.phase).toBe("failed");
      expect(state.message).toBeTruthy();
      expect(validations).toEqual([]);
      yield* Deferred.await(stagingReleased);
      yield* expectPreviousRelease(installation);
      expect(yield* fs.readDirectory(path.join(installation.managedDirectory, "versions"))).toEqual(
        [previousReleaseId],
      );
    }),
  );

  it.effect(
    "names the connection failure instead of disk space when the download cannot connect",
    () =>
      Effect.gen(function* () {
        const { installation, validations } = yield* makeHarness({ connectTimeout: true });
        yield* installation.start;
        // Each failed attempt waits before the next one, so keep the clock moving.
        const state = yield* terminalState(installation).pipe(
          Effect.raceFirst(Effect.forever(TestClock.adjust("1 second"))),
        );
        expect(state.phase).toBe("failed");
        expect(state.message).not.toMatch(/disk space/i);
        expect(state.message).toMatch(/connect|network|download/i);
        expect(validations).toEqual([]);
      }),
  );

  // The runtime's own abort is a real process; Windows has no POSIX sh.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "explains that the linux-arm64 runtime needs 4 KiB pages when it aborts on a 16 KiB kernel",
    () =>
      Effect.gen(function* () {
        const realSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        // Google's linux-arm64 build aborts like this on Asahi and Raspberry Pi 5 kernels.
        const spawner = ChildProcessSpawner.make((command) =>
          ChildProcess.isStandardCommand(command) &&
          String(command.command).endsWith(executableName)
            ? realSpawner.spawn(
                ChildProcess.make(
                  "sh",
                  [
                    "-c",
                    "echo 'F1111 11:50:12.383176 page-size.cc:19] Check failed: sysconf(_SC_PAGE_SIZE) == kPageSize (16384 vs. 4096) Compile-time page size does not match runtime page size' >&2; kill -ABRT $$",
                  ],
                  { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
                ),
              )
            : realSpawner.spawn(command),
        );
        const { installation } = yield* makeHarness({
          arch: "arm64",
          useDefaultValidation: true,
          spawner,
        });
        yield* installation.start;
        const state = yield* terminalState(installation);
        expect(state.phase).toBe("failed");
        expect(state.message).toMatch(/page/i);
      }),
  );

  it.effect.each(["downloaded", "existing", "concurrent"] as const)(
    "reports a verification timeout for a %s runtime without changing the active release",
    (source) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const asset = yield* releaseAsset();
        const entered = yield* Deferred.make<void>();
        let verificationCount = 0;
        const { installation, stagingReleased, requests, validations } = yield* makeHarness({
          previous: true,
          asset,
          fileSystem: FileSystem.FileSystem.of({
            ...fs,
            rename: (from, to) =>
              source === "concurrent" && path.basename(path.dirname(to)) === "versions"
                ? writeRelease(path.dirname(path.dirname(to)), assetRelease(asset), false).pipe(
                    Effect.provideService(FileSystem.FileSystem, fs),
                    Effect.provideService(Path.Path, path),
                    Effect.andThen(
                      Effect.fail(
                        PlatformError.systemError({
                          _tag: "AlreadyExists",
                          module: "FileSystem",
                          method: "rename",
                          pathOrDescriptor: to,
                        }),
                      ),
                    ),
                  )
                : fs.rename(from, to),
          }),
          validate: () =>
            Effect.suspend(() =>
              source === "concurrent" && verificationCount++ === 0
                ? Effect.void
                : Deferred.succeed(entered, undefined).pipe(Effect.andThen(Effect.never)),
            ),
        });
        if (source === "existing") {
          yield* writeRelease(installation.managedDirectory, assetRelease(asset), false);
        }
        yield* installation.start;
        yield* Deferred.await(entered);
        yield* TestClock.adjust("90 seconds");
        expect(yield* terminalState(installation)).toMatchObject({
          phase: "failed",
          message:
            "Antigravity runtime verification timed out after 90 seconds. Check this environment's server logs for startup errors, then retry installation.",
        });
        if (source !== "existing") yield* Deferred.await(stagingReleased);
        yield* expectPreviousRelease(installation);
        expect(requests).toHaveLength(source === "existing" ? 0 : 1);
        expect(validations).toHaveLength(source === "concurrent" ? 2 : 1);
      }),
  );

  // Windows hosts copy the downloaded executable, so no extraction stream exists there.
  it.effect.each(
    hostPlatform === "win32"
      ? (["download", "active pointer"] as const)
      : (["download", "extract", "active pointer"] as const),
  )("preserves the old runtime after an ENOSPC error during %s", (stage) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const noSpace = PlatformError.systemError({
        _tag: "Unknown",
        module: "FileSystem",
        method: "write",
        description: "ENOSPC: no space left on device",
      });
      const fileSystem = FileSystem.FileSystem.of({
        ...fs,
        sink: (target, options) =>
          (stage === "download" && target.endsWith("download")) ||
          (stage === "extract" && target.endsWith(executableName))
            ? fs.sink(target, options).pipe(Sink.mapInputEffect(() => Effect.fail(noSpace)))
            : fs.sink(target, options),
        writeFileString: (target, content, options) =>
          stage === "active pointer" && target.endsWith("contents.tmp")
            ? Effect.fail(noSpace)
            : fs.writeFileString(target, content, options),
      });
      const { installation, stagingReleased, path } = yield* makeHarness({
        previous: true,
        fileSystem,
      });
      yield* installation.start;
      expect((yield* terminalState(installation)).phase).toBe("failed");
      yield* Deferred.await(stagingReleased);
      yield* expectPreviousRelease(installation);
      expect(
        (yield* fs.readDirectory(path.join(installation.managedDirectory, "versions"))).some(
          (name) => name.startsWith(".install-"),
        ),
      ).toBe(false);
      expect(yield* fs.readDirectory(installation.managedDirectory)).toEqual([
        "active.json",
        "versions",
      ]);
    }),
  );

  it.effect.each(
    hostPlatform === "win32"
      ? (["downloading", "verifying"] as const)
      : (["downloading", "extracting", "verifying"] as const),
  )("cancels during %s and waits for open resources to close", (phase) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const entered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      const barrier = Deferred.succeed(entered, undefined).pipe(
        Effect.andThen(Deferred.await(release)),
        Effect.onInterrupt(() => Deferred.succeed(interrupted, undefined)),
      );
      const { installation, stagingReleased, path, validations } = yield* makeHarness({
        previous: true,
        body:
          phase === "downloading"
            ? Stream.concat(
                Stream.make(completeArchive.subarray(0, 31)),
                Stream.fromEffect(barrier.pipe(Effect.as(completeArchive.subarray(31)))),
              )
            : undefined,
        validate: phase === "verifying" ? () => barrier : undefined,
        fileSystem: FileSystem.FileSystem.of({
          ...fs,
          sink: (target, options) =>
            phase === "extracting" && target.endsWith(executableName)
              ? fs
                  .sink(target, options)
                  .pipe(Sink.mapInputEffect((chunk: Uint8Array) => barrier.pipe(Effect.as(chunk))))
              : fs.sink(target, options),
        }),
      });
      const started = yield* installation.start;
      yield* Deferred.await(entered);
      expect((yield* installation.state).phase).toBe(phase);
      expect(
        (yield* installation.cancel(started.operationId ?? "missing-operation-id")).phase,
      ).toBe("cancelled");
      yield* Deferred.await(interrupted);
      yield* Deferred.await(stagingReleased);
      yield* expectPreviousRelease(installation);
      expect(validations).toHaveLength(phase === "verifying" ? 1 : 0);
      expect(yield* fs.readDirectory(path.join(installation.managedDirectory, "versions"))).toEqual(
        [previousReleaseId],
      );
    }),
  );

  it.effect.each([
    { name: "the committed install", restart: false },
    { name: "a newer install", restart: true },
  ])("does not fail $name when old pointer cleanup fails", (testCase) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cleanupStarted = yield* Deferred.make<void>();
      const releaseCleanup = yield* Deferred.make<void>();
      const nextValidationStarted = yield* Deferred.make<void>();
      const releaseNextValidation = yield* Deferred.make<void>();
      const firstWorker = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const cleanupError = PlatformError.systemError({
        _tag: "PermissionDenied",
        module: "FileSystem",
        method: "remove",
        description: "EPERM: pointer temp directory is in use",
      });
      let firstPointer = true;
      let validationCount = 0;
      const { installation, stagingReleased } = yield* makeHarness({
        previous: true,
        validate: () => {
          validationCount += 1;
          return validationCount === 2
            ? Deferred.succeed(nextValidationStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseNextValidation)),
              )
            : Effect.void;
        },
        fileSystem: FileSystem.FileSystem.of({
          ...fs,
          makeTempDirectoryScoped: (settings) => {
            if (settings?.prefix !== "active.json." || !firstPointer) {
              return fs.makeTempDirectoryScoped(settings);
            }
            firstPointer = false;
            return Effect.fiber.pipe(
              Effect.tap((worker) => Deferred.succeed(firstWorker, worker)),
              Effect.andThen(
                Effect.acquireRelease(fs.makeTempDirectory(settings), () =>
                  Deferred.succeed(cleanupStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseCleanup)),
                    Effect.andThen(Effect.die(cleanupError)),
                  ),
                ),
              ),
            );
          },
        }),
      });
      yield* Effect.gen(function* () {
        const first = yield* installation.start;
        yield* Deferred.await(cleanupStarted);
        expect(yield* installation.state).toMatchObject({
          operationId: first.operationId,
          phase: "succeeded",
          installedVersion: assetVersion,
        });
        const current = testCase.restart ? yield* installation.start : first;
        if (testCase.restart) yield* Deferred.await(nextValidationStarted);

        yield* Deferred.succeed(releaseCleanup, undefined);
        yield* Fiber.await(yield* Deferred.await(firstWorker));
        yield* Deferred.await(stagingReleased);
        expect(yield* installation.state).toMatchObject({
          operationId: current.operationId,
          phase: testCase.restart ? "verifying" : "succeeded",
          installedVersion: assetVersion,
        });
        expect((yield* installation.resolve()).version).toBe(assetVersion);

        yield* Deferred.succeed(releaseNextValidation, undefined);
        expect(yield* terminalState(installation)).toMatchObject({
          operationId: current.operationId,
          phase: "succeeded",
          installedVersion: assetVersion,
        });
      }).pipe(
        Effect.ensuring(
          Deferred.succeed(releaseCleanup, undefined).pipe(
            Effect.andThen(Deferred.succeed(releaseNextValidation, undefined)),
          ),
        ),
      );
    }),
  );

  it.effect(
    "shares one install across callers and keeps it alive after the caller scope closes",
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const { installation, requests, stagingReleased } = yield* makeHarness({
          body: Stream.fromEffect(
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(completeArchive),
            ),
          ),
        });
        const callerScope = yield* Scope.make();
        const started = yield* installation.start.pipe(Scope.provide(callerScope));
        yield* Deferred.await(entered);
        yield* Scope.close(callerScope, Exit.void);
        const concurrent = yield* Effect.all([installation.start, installation.start], {
          concurrency: "unbounded",
        });
        expect(concurrent.map((state) => state.operationId)).toEqual([
          started.operationId,
          started.operationId,
        ]);
        expect(
          yield* installation.changes.pipe(Stream.runHead, Effect.map(Option.getOrThrow)),
        ).toMatchObject({ phase: "downloading", operationId: started.operationId });
        yield* Deferred.succeed(release, undefined);
        expect((yield* terminalState(installation)).phase).toBe("succeeded");
        yield* Deferred.await(stagingReleased);

        const next = yield* installation.start;
        expect(next.operationId).not.toBe(started.operationId);
        expect(
          yield* installation
            .cancel(started.operationId ?? "missing-operation-id")
            .pipe(Effect.flip),
        ).toMatchObject({ operation: "cancel" });
        expect((yield* terminalState(installation)).phase).toBe("succeeded");
        expect(requests).toHaveLength(1);
      }),
  );

  // The mocked Linux PATH walk needs POSIX paths; Windows temp paths contain colons.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "accepts only the agy CLI as a custom or PATH executable",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-agy-cli-test-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const cliDirectory = path.join(baseDir, 'cli" ');
        yield* fs.makeDirectory(cliDirectory);
        const siblingDirectory = path.join(baseDir, 'cli"');
        yield* fs.makeDirectory(siblingDirectory);
        yield* fs.writeFileString(path.join(siblingDirectory, "agy"), "other cli", { mode: 0o755 });
        const cli = path.join(cliDirectory, "antigravity");
        const alias = path.join(cliDirectory, "agy");
        const other = path.join(cliDirectory, "custom-acp");
        yield* fs.writeFileString(
          cli,
          "#!/bin/sh\ncase \"$1\" in\n--version) printf '1.5.18\\n';;\nacp) exit 0;;\n*) exit 1;;\nesac\n",
          { mode: 0o755 },
        );
        yield* fs.symlink(cli, alias);
        yield* fs.writeFileString(other, "other", { mode: 0o755 });
        const { installation } = yield* makeHarness({ baseDir });

        expect(yield* installation.resolve(cli)).toMatchObject({
          executablePath: cli,
          source: "override",
          version: null,
        });
        expect(yield* installation.resolve(alias)).toMatchObject({
          executablePath: alias,
          source: "override",
          version: null,
        });
        expect(yield* installation.resolve("agy", { PATH: cliDirectory })).toMatchObject({
          executablePath: alias,
          source: "override",
          version: null,
        });
        expect(
          yield* installation.resolve(undefined, {
            PATH: `${siblingDirectory}:${cliDirectory}`,
          }),
        ).toMatchObject({
          executablePath: alias,
          source: "path",
          version: "1.5.18",
        });
        // An explicit binaryPath may point at a wrapper script; PATH lookup still wants agy.
        expect(yield* installation.resolve(other)).toMatchObject({
          executablePath: other,
          source: "override",
        });

        // Version-manager shims dispatch by their invoked name, so the shim path is what runs.
        const shims = path.join(baseDir, "shims");
        const mise = path.join(baseDir, "mise");
        yield* fs.makeDirectory(shims);
        yield* fs.writeFileString(mise, "mise", { mode: 0o755 });
        yield* fs.symlink(mise, path.join(shims, "agy"));
        expect(yield* installation.resolve("agy", { PATH: shims })).toMatchObject({
          executablePath: path.join(shims, "agy"),
          version: null,
        });

        // A synchronous spawn ENOEXEC defect on a non-ELF decoy file must not abort resolution.
        const enoexecSpawner = ChildProcessSpawner.make(() =>
          Effect.die(Object.assign(new Error("spawn ENOEXEC"), { code: "ENOEXEC" })),
        );
        const { installation: enoexecInstallation } = yield* makeHarness({
          baseDir,
          spawner: enoexecSpawner,
        });
        expect(yield* enoexecInstallation.resolve(path.join(shims, "agy"))).toMatchObject({
          executablePath: path.join(shims, "agy"),
          source: "override",
          version: null,
        });
        // An unprobeable PATH agy stays usable as an unversioned fallback, as before probing.
        expect(yield* enoexecInstallation.resolve(undefined, { PATH: shims })).toMatchObject({
          executablePath: path.join(shims, "agy"),
          source: "path",
          version: null,
        });

        const { installation: windows } = yield* makeHarness({ baseDir, platform: "win32" });
        for (const name of ["agy.EXE", "agy.cmd"]) {
          const windowsDirectory = path.join(baseDir, `windows-${name}`);
          yield* fs.makeDirectory(windowsDirectory);
          yield* fs.writeFileString(path.join(windowsDirectory, name), "cli");
          const selected = yield* windows.resolve("agy", { PATH: `"${windowsDirectory}"` });
          expect((yield* fs.realPath(selected.executablePath)).toLowerCase()).toBe(
            (yield* fs.realPath(path.join(windowsDirectory, name))).toLowerCase(),
          );
        }
      }),
  );

  // The mocked Linux PATH walk needs POSIX paths; Windows temp paths contain colons.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "honors explicit paths, prefers compatible PATH agy over managed, and falls back when PATH agy is incompatible",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-agy-path-test-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const externalDirectory = path.join(baseDir, "external");
        const externalExecutable = path.join(externalDirectory, "agy");
        const probeLog = path.join(baseDir, "agy-probes.txt");
        yield* fs.makeDirectory(externalDirectory);
        const writeFakeAgy = (target: string, version: string) =>
          fs.writeFileString(
            target,
            `#!/bin/sh\nprintf '%s|%s\\n' "$*" "$AGY_CLI_DISABLE_AUTO_UPDATE" >> '${probeLog}'\ncase "$1" in\n--version) printf '%s\\n' '${version}';;\nacp) exit 0;;\n*) exit 1;;\nesac\n`,
            { mode: 0o755 },
          );
        yield* writeFakeAgy(externalExecutable, "1.5.18");
        const { installation } = yield* makeHarness({
          baseDir,
          path: externalDirectory,
          previous: true,
        });
        expect(yield* installation.resolve(undefined, { PATH: externalDirectory })).toMatchObject({
          source: "path",
          executablePath: externalExecutable,
          version: "1.5.18",
          managedVersionDirectory: null,
        });
        // Repeated resolution uses the fingerprinted cache without re-spawning.
        expect(yield* installation.resolve(undefined, { PATH: externalDirectory })).toMatchObject({
          source: "path",
          version: "1.5.18",
        });
        expect((yield* fs.readFileString(probeLog)).trim().split("\n")).toEqual([
          "--version|true",
          "acp --help|true",
        ]);
        expect(yield* installation.resolve(externalExecutable)).toMatchObject({
          executablePath: externalExecutable,
          source: "override",
          version: null,
          managedVersionDirectory: null,
        });
        expect(yield* installation.resolve("agy")).toMatchObject({ source: "override" });
        expect(
          yield* installation
            .resolve("~/external/agy")
            .pipe(Effect.provideService(HostProcess.HomeDirectory, baseDir)),
        ).toMatchObject({ source: "override", executablePath: externalExecutable });
        expect(
          yield* installation.resolve(path.join(baseDir, "missing")).pipe(Effect.flip),
        ).toMatchObject({
          operation: "resolve",
        });

        // An incompatible PATH agy (1.4.5 or 1.5.0) falls back to the managed runtime when present.
        const staleDirectory = path.join(baseDir, "stale");
        const staleExecutable = path.join(staleDirectory, "agy");
        yield* fs.makeDirectory(staleDirectory);
        for (const staleVersion of ["1.4.5", "1.5.0"]) {
          yield* writeFakeAgy(staleExecutable, staleVersion);
          yield* installation.invalidateUpdateCheck;
          expect(yield* installation.resolve(undefined, { PATH: staleDirectory })).toMatchObject({
            source: "managed",
            version: previousVersion,
          });
        }

        // Removing the managed runtime leaves PATH resolution working, including surfacing an
        // incompatible PATH agy (even one that predates `acp --help`) so setup can offer `agy update`.
        yield* installation.remove();
        expect(yield* installation.resolve()).toMatchObject({
          source: "path",
          executablePath: externalExecutable,
          version: "1.5.18",
        });
        expect((yield* installation.state).canRemove).toBe(false);
        expect(yield* installation.resolve(undefined, { PATH: staleDirectory })).toMatchObject({
          source: "path",
          executablePath: staleExecutable,
          version: "1.5.0",
        });

        const preAcpDirectory = path.join(baseDir, "pre-acp");
        const preAcpExecutable = path.join(preAcpDirectory, "agy");
        yield* fs.makeDirectory(preAcpDirectory);
        yield* fs.writeFileString(
          preAcpExecutable,
          "#!/bin/sh\ncase \"$1\" in\n--version) printf '1.4.5\\n';;\n*) exit 1;;\nesac\n",
          { mode: 0o755 },
        );
        expect(yield* installation.resolve(undefined, { PATH: preAcpDirectory })).toMatchObject({
          source: "path",
          executablePath: preAcpExecutable,
          version: "1.4.5",
        });

        // Launcher shims cache per effective environment so two instances do not share one payload.
        const envShimDirectory = path.join(baseDir, "env-shim");
        const envShimExecutable = path.join(envShimDirectory, "agy");
        yield* fs.makeDirectory(envShimDirectory);
        yield* fs.writeFileString(
          envShimExecutable,
          '#!/bin/sh\ncase "$1" in\n--version) printf \'%s\\n\' "$FAKE_AGY_VERSION";;\nacp) exit 0;;\n*) exit 1;;\nesac\n',
          { mode: 0o755 },
        );
        expect(
          yield* installation.resolve(undefined, {
            PATH: envShimDirectory,
            FAKE_AGY_VERSION: "1.5.11",
          }),
        ).toMatchObject({ source: "path", executablePath: envShimExecutable, version: "1.5.11" });
        expect(
          yield* installation.resolve(undefined, {
            PATH: envShimDirectory,
            FAKE_AGY_VERSION: "1.5.18",
          }),
        ).toMatchObject({ source: "path", executablePath: envShimExecutable, version: "1.5.18" });

        // Invalidating caches re-probes a launcher script whose payload changed in place.
        yield* writeFakeAgy(externalExecutable, "1.5.19");
        yield* installation.invalidateUpdateCheck;
        expect(yield* installation.resolve(undefined, { PATH: externalDirectory })).toMatchObject({
          source: "path",
          executablePath: externalExecutable,
          version: "1.5.19",
        });

        const isolated = yield* makeHarness({ baseDir });
        expect(yield* isolated.installation.resolve().pipe(Effect.flip)).toMatchObject({
          operation: "resolve",
        });
        expect(
          yield* isolated.installation.resolve(undefined, { PATH: externalDirectory }),
        ).toMatchObject({
          source: "path",
          executablePath: externalExecutable,
          version: "1.5.19",
        });
        expect(
          yield* isolated.installation.resolve("agy", { PATH: externalDirectory }),
        ).toMatchObject({
          source: "override",
          executablePath: externalExecutable,
          version: null,
        });

        // A timed-out probe must escalate past SIGTERM and retry after the bounded cooldown.
        let timeoutAttempts = 0;
        const slowBinDir = path.join(baseDir, "slow-bin");
        const slowAgy = path.join(slowBinDir, "agy");
        yield* fs.makeDirectory(slowBinDir);
        yield* fs.writeFileString(slowAgy, "\x7fELF-fake-agy", { mode: 0o755 });
        const hungSpawned = yield* Deferred.make<void>();
        const observedForceKillAfter: Array<unknown> = [];
        const retryingSpawner = ChildProcessSpawner.make((command) =>
          Effect.gen(function* () {
            if (command._tag !== "StandardCommand") {
              return yield* Effect.die("unexpected command");
            }
            observedForceKillAfter.push(command.options.forceKillAfter);
            timeoutAttempts += 1;
            const isVersion = command.args[0] === "--version";
            const shouldHang = timeoutAttempts === 1;
            if (shouldHang) {
              yield* Deferred.succeed(hungSpawned, undefined);
            }
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(999),
              stdin: Sink.drain,
              stdout: shouldHang
                ? Stream.never
                : Stream.fromIterable([new TextEncoder().encode(isVersion ? "1.5.18\n" : "acp\n")]),
              stderr: Stream.empty,
              all: Stream.empty,
              exitCode: shouldHang ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.map(
                shouldHang ? Effect.never : Effect.succeed(ChildProcessSpawner.ExitCode(0)),
                (code) => ({ _tag: "Exited", code }),
              ),
              isRunning: Effect.succeed(shouldHang),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            });
          }),
        );
        const { installation: retryInstallation } = yield* makeHarness({
          baseDir,
          spawner: retryingSpawner,
        });
        const unversioned = { source: "path", executablePath: slowAgy, version: null };
        const firstAttempt = yield* retryInstallation
          .resolve(undefined, { PATH: slowBinDir })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(hungSpawned);
        yield* Effect.yieldNow;
        yield* TestClock.adjust("5 seconds");
        // A slow probe keeps the PATH CLI as an unversioned fallback instead of "not installed".
        expect(yield* Fiber.join(firstAttempt)).toMatchObject(unversioned);
        expect(timeoutAttempts).toBe(1);
        // Within the cooldown, passive lookups reuse the cached miss without respawning.
        expect(yield* retryInstallation.resolve(undefined, { PATH: slowBinDir })).toMatchObject(
          unversioned,
        );
        expect(timeoutAttempts).toBe(1);
        // Once the cooldown elapses, the next lookup re-probes and succeeds.
        yield* TestClock.adjust("60 seconds");
        expect(yield* retryInstallation.resolve(undefined, { PATH: slowBinDir })).toMatchObject({
          source: "path",
          executablePath: slowAgy,
          version: "1.5.18",
        });
        expect(timeoutAttempts).toBe(3);
        expect(observedForceKillAfter).toEqual(["1 second", "1 second", "1 second"]);

        // Launcher shims expire in memory so upgrading the underlying tool does not stay stale.
        const launcherDir = path.join(baseDir, "launcher-ttl-bin");
        const launcherAgy = path.join(launcherDir, "agy");
        yield* fs.makeDirectory(launcherDir);
        yield* fs.writeFileString(launcherAgy, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        let launcherVersion = "1.5.11";
        const launcherSpawner = ChildProcessSpawner.make((command) => {
          if (command._tag !== "StandardCommand") return Effect.die("unexpected command");
          const isVersion = command.args[0] === "--version";
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1000),
              stdin: Sink.drain,
              stdout: Stream.fromIterable([
                new TextEncoder().encode(isVersion ? `${launcherVersion}\n` : "acp\n"),
              ]),
              stderr: Stream.empty,
              all: Stream.empty,
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        });
        const { installation: launcherInstallation } = yield* makeHarness({
          baseDir,
          spawner: launcherSpawner,
        });
        expect(yield* launcherInstallation.resolve(undefined, { PATH: launcherDir })).toMatchObject(
          { source: "path", executablePath: launcherAgy, version: "1.5.11" },
        );
        launcherVersion = "1.5.22";
        yield* TestClock.adjust("5 minutes");
        expect(yield* launcherInstallation.resolve(undefined, { PATH: launcherDir })).toMatchObject(
          { source: "path", executablePath: launcherAgy, version: "1.5.22" },
        );
      }),
  );

  // process.env enumeration costs O(N) getenv scans per key, so each copy is O(N²) in its size.
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "does not copy the process environment once per PATH entry when resolving PATH agy",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const baseDir = yield* fs
          .makeTempDirectoryScoped({ prefix: "t3-agy-env-test-" })
          .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
        const emptyDirectories = ["a", "b", "c", "d", "e"].map((name) => path.join(baseDir, name));
        for (const directory of emptyDirectories) yield* fs.makeDirectory(directory);
        const agyDirectory = path.join(baseDir, "bin");
        yield* fs.makeDirectory(agyDirectory);
        yield* fs.writeFileString(
          path.join(agyDirectory, "agy"),
          `#!/bin/sh\ncase "$1" in\n--version) printf '%s\\n' '1.5.18';;\nacp) exit 0;;\n*) exit 1;;\nesac\n`,
          { mode: 0o755 },
        );
        let enumerations = 0;
        const environment = new Proxy<NodeJS.ProcessEnv>(
          { PATH: [...emptyDirectories, agyDirectory].join(":"), HOME: baseDir },
          {
            ownKeys: (target) => {
              enumerations += 1;
              return Reflect.ownKeys(target);
            },
          },
        );
        const { installation } = yield* makeHarness({ baseDir });
        expect(yield* installation.resolve(undefined, environment)).toMatchObject({
          source: "path",
          version: "1.5.18",
        });
        // The script is a launcher: a cached resolution reads PATH and reuses its env hash.
        enumerations = 0;
        expect(yield* installation.resolve(undefined, environment)).toMatchObject({
          source: "path",
          version: "1.5.18",
        });
        expect(enumerations).toBe(0);
      }),
  );

  it.effect("keeps leased releases available while new sessions resolve the new release", () =>
    Effect.gen(function* () {
      const manifestEntered = yield* Deferred.make<void>();
      const releaseManifest = yield* Deferred.make<void>();
      const { installation, fs, baseDir, stagingReleased } = yield* makeHarness({
        native: true,
        platform: "win32",
        archive: Buffer.from(serverContents),
        previous: true,
        beforeManifest: Deferred.succeed(manifestEntered, undefined).pipe(
          Effect.andThen(Deferred.await(releaseManifest)),
        ),
      });
      const processScope = yield* Scope.make();
      const oldExecutable = yield* installation.acquire().pipe(Scope.provide(processScope));
      const starting = yield* installation.start.pipe(Effect.forkScoped);
      yield* Deferred.await(manifestEntered);
      const concurrent = yield* installation.acquire().pipe(Scope.provide(processScope));
      expect(concurrent.executablePath).toBe(oldExecutable.executablePath);
      yield* Deferred.succeed(releaseManifest, undefined);
      yield* Fiber.join(starting);
      expect((yield* terminalState(installation)).phase).toBe("succeeded");
      yield* Deferred.await(stagingReleased);
      const current = yield* installation.resolve();
      expect(current.version).toBe("1.5.7");
      expect(current.executablePath).not.toBe(oldExecutable.executablePath);
      expect(yield* fs.readFileString(oldExecutable.executablePath)).toBe(serverContents);
      expect(yield* installation.remove().pipe(Effect.flip)).toMatchObject({ operation: "remove" });
      yield* Scope.close(processScope, Exit.void);
      yield* makeHarness({ native: true, platform: "win32", baseDir });
      expect(yield* fs.exists(oldExecutable.managedVersionDirectory!)).toBe(false);
      expect(yield* fs.readFileString(current.executablePath)).toBe(serverContents);
      yield* installation.remove();
      expect(yield* fs.exists(installation.managedDirectory)).toBe(false);
    }),
  );

  it.effect(
    "removes an incomplete active release before reinstalling without a PATH fallback",
    () =>
      Effect.gen(function* () {
        const { installation, baseDir, fs, path } = yield* makeHarness({ previous: true });
        const previous = yield* installation.resolve();
        if (hostPlatform !== "win32") {
          yield* fs.chmod(previous.managedVersionDirectory!, 0o700);
        }
        yield* fs.remove(previous.executablePath);
        const externalDirectory = path.join(baseDir, "external");
        yield* fs.makeDirectory(externalDirectory);
        yield* fs.writeFileString(path.join(externalDirectory, "agy"), "external cli", {
          mode: 0o755,
        });
        const restarted = yield* makeHarness({ baseDir, path: externalDirectory });
        expect(yield* restarted.installation.state).toMatchObject({
          phase: "failed",
          installedVersion: null,
          canRemove: true,
        });
        expect(yield* restarted.installation.resolve().pipe(Effect.flip)).toMatchObject({
          operation: "resolve",
        });
        yield* restarted.installation.remove();
        expect(yield* restarted.installation.state).toMatchObject({
          phase: "idle",
          canRemove: false,
        });
        expect(yield* fs.exists(installation.managedDirectory)).toBe(false);
        yield* restarted.installation.start;
        expect(yield* terminalState(restarted.installation)).toMatchObject({
          phase: "succeeded",
          installedVersion: assetVersion,
          canRemove: true,
        });
        yield* Deferred.await(restarted.stagingReleased);
        expect((yield* restarted.installation.resolve()).source).toBe("managed");
      }),
  );

  it.effect(
    "blocks removal of custom managed paths and leaves external executables and profiles intact",
    () =>
      Effect.gen(function* () {
        let externalSpawns = 0;
        const trackingSpawner = ChildProcessSpawner.make(() => {
          externalSpawns += 1;
          return Effect.die("remove() must not spawn external CLIs while checking protected paths");
        });
        const { installation, fs, path, baseDir } = yield* makeHarness({
          previous: true,
          spawner: trackingSpawner,
        });
        const managed = yield* installation.resolve();
        const externalDirectory = path.join(baseDir, "external");
        const profileDirectory = path.join(baseDir, "providers", "antigravity", "profile");
        yield* fs.makeDirectory(externalDirectory);
        yield* fs.makeDirectory(profileDirectory, { recursive: true });
        const externalExecutable = path.join(externalDirectory, "agy");
        const profilePath = path.join(profileDirectory, "preferences.json");
        yield* fs.writeFileString(externalExecutable, "external cli", { mode: 0o755 });
        yield* fs.writeFileString(profilePath, "{}");
        expect(
          yield* installation.remove([managed.executablePath]).pipe(Effect.flip),
        ).toMatchObject({
          operation: "remove",
        });
        yield* expectPreviousRelease(installation);
        yield* installation.remove([externalExecutable]);
        expect(externalSpawns).toBe(0);
        expect(yield* installation.state).toMatchObject({
          phase: "idle",
          operationId: null,
          installedVersion: null,
        });
        expect(yield* fs.readFileString(externalExecutable)).toBe("external cli");
        expect(yield* fs.readFileString(profilePath)).toBe("{}");
      }),
  );

  it.effect("installs on Windows when the validation process exits during cleanup", () =>
    Effect.gen(function* () {
      const nodeSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const initializeResult = {
        protocolVersion: 1,
        agentInfo: { name: "Antigravity ACP Server", version: assetVersion },
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: { resume: {} },
          auth: { logout: {} },
        },
        authMethods: [{ id: "oauth-personal", name: "Google" }],
      };
      const agent = `
        const result = ${JSON.stringify(initializeResult)};
        require("node:readline")
          .createInterface({ input: process.stdin })
          .once("line", (line) => {
            const { id } = JSON.parse(line);
            const response = JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n";
            process.stdout.write(response);
          });
      `;
      const node = yield* HostProcess.ExecutablePath;
      const { installation } = yield* makeHarness({
        platform: "win32",
        archive: Buffer.from(serverContents),
        useDefaultValidation: true,
        spawner: ChildProcessSpawner.make((command) => {
          if (!ChildProcess.isStandardCommand(command) || !command.command.endsWith("agy.exe")) {
            return nodeSpawner.spawn(command);
          }
          return nodeSpawner.spawn(ChildProcess.make(node, ["-e", agent])).pipe(
            Effect.map((child) =>
              ChildProcessSpawner.makeHandle({
                ...child,
                // The process exits while taskkill is running, so the fallback kill fails.
                kill: () =>
                  Effect.fail(
                    PlatformError.systemError({
                      _tag: "Unknown",
                      module: "ChildProcess",
                      method: "kill",
                      description: "Failed to kill child process",
                    }),
                  ),
              }),
            ),
          );
        }),
      });
      yield* installation.start;
      expect(yield* terminalState(installation)).toMatchObject({
        phase: "succeeded",
        installedVersion: assetVersion,
      });
    }),
  );

  it.effect("an install that loses its lock leaves the active runtime in place", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { installation } = yield* makeHarness({
        previous: true,
        fileSystem: FileSystem.FileSystem.of({
          ...fs,
          rename: (source, target) =>
            fs
              .rename(source, target)
              .pipe(
                Effect.tap(() =>
                  path.basename(path.dirname(target)) === "versions"
                    ? Effect.promise(() => managedLock.lose())
                    : Effect.void,
                ),
              ),
        }),
      });
      yield* installation.start;
      expect(yield* terminalState(installation)).toMatchObject({
        phase: "failed",
        message: "Lost the lock on the managed Antigravity directory. Try again.",
      });
      yield* expectPreviousRelease(installation);
    }),
  );

  it.effect.each(["before", "after"] as const)(
    "a repair that loses its lock %s publishing settles on the next locked operation",
    (moment) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const asset = yield* releaseAsset();
        const { installation, baseDir } = yield* makeHarness();
        const release = assetRelease(asset);
        yield* writeRelease(installation.managedDirectory, release);
        const versions = path.join(installation.managedDirectory, "versions");
        const directory = path.join(versions, release.releaseId);
        const executablePath = path.join(directory, release.name);
        const damagedContents = `${serverContents}damaged\n`;
        yield* fs.writeFileString(executablePath, damagedContents, { mode: 0o755 });

        const isLosingRename = (source: string, target: string) =>
          moment === "before" ? source === directory : target === directory;
        const repair = yield* makeHarness({
          baseDir,
          fileSystem: FileSystem.FileSystem.of({
            ...fs,
            rename: (source, target) =>
              fs
                .rename(source, target)
                .pipe(
                  Effect.tap(() =>
                    isLosingRename(source, target)
                      ? Effect.promise(() => managedLock.lose())
                      : Effect.void,
                  ),
                ),
          }),
        });
        yield* repair.installation.start;
        expect(yield* terminalState(repair.installation)).toMatchObject({ phase: "failed" });
        yield* Deferred.await(repair.stagingReleased);

        yield* installation.resolve().pipe(Effect.exit);
        expect(yield* fs.readFileString(executablePath)).toBe(
          moment === "before" ? damagedContents : serverContents,
        );
        expect(yield* fs.readDirectory(versions)).toEqual([release.releaseId]);

        const retried = yield* makeHarness({ baseDir });
        yield* retried.installation.start;
        expect((yield* terminalState(retried.installation)).phase).toBe("succeeded");
        expect((yield* retried.installation.resolve()).version).toBe(assetVersion);
      }),
  );

  it.effect("startup deletes only its own leftovers of a removal that never finished", () =>
    Effect.gen(function* () {
      const { installation, fs, path, baseDir } = yield* makeHarness();
      const parent = path.dirname(installation.managedDirectory);
      const platformName = path.basename(installation.managedDirectory);
      const id = "0b5a3c1e-7d2f-4c8a-9e6b-1f2d3c4b5a69";
      const otherPlatform = `.remove-other-${platformName}-${id}`;
      yield* fs.makeDirectory(path.join(parent, `.remove-${platformName}-${id}`, "versions"), {
        recursive: true,
      });
      yield* fs.makeDirectory(path.join(parent, otherPlatform), { recursive: true });
      yield* makeHarness({ baseDir });
      expect(yield* fs.readDirectory(parent)).toEqual([otherPlatform]);

      yield* writeRelease(installation.managedDirectory, {
        releaseId: previousReleaseId,
        version: previousVersion,
        name: executableName,
      });
      const versions = path.join(installation.managedDirectory, "versions");
      yield* fs.makeDirectory(path.join(versions, `.remove-${id}`));
      yield* fs.makeDirectory(path.join(versions, ".remove-me-not"));
      yield* makeHarness({ baseDir });
      expect((yield* fs.readDirectory(versions)).toSorted()).toEqual([
        ".remove-me-not",
        previousReleaseId,
      ]);
    }),
  );

  it.effect("startup finishes a removal left behind before any release was active", () =>
    Effect.gen(function* () {
      const { installation, fs, path, baseDir } = yield* makeHarness();
      const versions = path.join(installation.managedDirectory, "versions");
      const id = "0b5a3c1e-7d2f-4c8a-9e6b-1f2d3c4b5a69";
      yield* fs.makeDirectory(path.join(versions, `.remove-${id}`, "bin"), { recursive: true });
      yield* fs.makeDirectory(path.join(versions, ".remove-me-not"));
      yield* makeHarness({ baseDir });
      expect(yield* fs.readDirectory(versions)).toEqual([".remove-me-not"]);
    }),
  );

  it.effect("startup offers no removal once it has cleared the only leftovers", () =>
    Effect.gen(function* () {
      const { installation, fs, path, baseDir } = yield* makeHarness();
      const versions = path.join(installation.managedDirectory, "versions");
      const id = "0b5a3c1e-7d2f-4c8a-9e6b-1f2d3c4b5a69";
      yield* fs.makeDirectory(path.join(versions, `.remove-${id}`), { recursive: true });
      const restarted = yield* makeHarness({ baseDir });
      expect(yield* fs.readDirectory(versions)).toEqual([]);
      expect((yield* restarted.installation.state).canRemove).toBe(false);
    }),
  );

  it.effect("startup leaves an unnamed detached root while another platform is locked", () =>
    Effect.gen(function* () {
      const { installation, fs, path, baseDir } = yield* makeHarness();
      const parent = path.dirname(installation.managedDirectory);
      const platformName = path.basename(installation.managedDirectory);
      const id = "0b5a3c1e-7d2f-4c8a-9e6b-1f2d3c4b5a69";
      const otherLock = path.join(parent, "other-x64.lock");
      yield* fs.makeDirectory(path.join(parent, `.remove-${id}`), { recursive: true });
      yield* fs.makeDirectory(path.join(parent, `.remove-${platformName}-${id}`));
      yield* fs.makeDirectory(otherLock);
      yield* makeHarness({ baseDir });
      expect((yield* fs.readDirectory(parent)).toSorted()).toEqual([
        `.remove-${id}`,
        "other-x64.lock",
      ]);

      // A lock that stopped being refreshed no longer defers the cleanup.
      yield* fs.utimes(otherLock, 0, 0);
      yield* makeHarness({ baseDir });
      expect(yield* fs.readDirectory(parent)).toEqual(["other-x64.lock"]);
    }),
  );

  it.effect("startup deletes a root an earlier build detached without its platform", () =>
    Effect.gen(function* () {
      const { installation, fs, path, baseDir } = yield* makeHarness();
      const parent = path.dirname(installation.managedDirectory);
      const id = "0b5a3c1e-7d2f-4c8a-9e6b-1f2d3c4b5a69";
      yield* fs.makeDirectory(path.join(parent, `.remove-${id}`, "versions"), { recursive: true });
      yield* fs.makeDirectory(path.join(parent, ".remove-me-not"));
      yield* makeHarness({ baseDir });
      expect(yield* fs.readDirectory(parent)).toEqual([".remove-me-not"]);
    }),
  );

  it.effect("a removal that loses its lock deletes nothing and can be retried", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      let loseLock = false;
      const { installation } = yield* makeHarness({
        previous: true,
        fileSystem: FileSystem.FileSystem.of({
          ...fs,
          realPath: (target) =>
            fs.realPath(target).pipe(
              Effect.tap(() => {
                if (!loseLock) return Effect.void;
                loseLock = false;
                return Effect.promise(() => managedLock.lose());
              }),
            ),
        }),
      });
      loseLock = true;
      expect(yield* installation.remove().pipe(Effect.flip)).toMatchObject({
        operation: "remove",
        message: "Lost the lock on the managed Antigravity directory. Try again.",
      });
      yield* expectPreviousRelease(installation);
      yield* installation.remove();
      expect(yield* fs.exists(installation.managedDirectory)).toBe(false);
    }),
  );

  it.effect(
    "reuses an immutable Windows release and preserves the pointer when rename is denied",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const archive = Buffer.from(serverContents);
        const asset = yield* releaseAsset(archive, "win32");
        let denyPointerRename = true;
        const renameTargets: string[] = [];
        const { installation, requests, validations } = yield* makeHarness({
          previous: true,
          platform: "win32",
          archive,
          fileSystem: FileSystem.FileSystem.of({
            ...fs,
            rename: (source, target) => {
              // Pruning the replaced release moves it aside first; only publishing renames count.
              if (!path.basename(target).startsWith(".remove-")) renameTargets.push(target);
              return denyPointerRename
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "rename",
                      pathOrDescriptor: target,
                      description: "EPERM: file is in use",
                    }),
                  )
                : fs.rename(source, target);
            },
          }),
        });
        yield* writeRelease(installation.managedDirectory, assetRelease(asset), false);
        yield* installation.start;
        expect((yield* terminalState(installation)).phase).toBe("failed");
        yield* expectPreviousRelease(installation);
        expect(renameTargets).toEqual([path.join(installation.managedDirectory, "active.json")]);

        denyPointerRename = false;
        yield* installation.start;
        expect((yield* terminalState(installation)).phase).toBe("succeeded");
        expect((yield* installation.resolve()).version).toBe(assetVersion);
        expect(requests).toEqual([]);
        expect(validations).toHaveLength(2);
        expect(renameTargets).toEqual([
          path.join(installation.managedDirectory, "active.json"),
          path.join(installation.managedDirectory, "active.json"),
        ]);
      }),
  );

  it.effect("publishes a Windows release once a transient EPERM on the release rename clears", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const archive = Buffer.from(serverContents);
      const releaseRenameDenied = yield* Deferred.make<void>();
      let releaseRenameDenials = 3;
      const { installation } = yield* makeHarness({
        platform: "win32",
        archive,
        fileSystem: FileSystem.FileSystem.of({
          ...fs,
          rename: (source, target) =>
            Effect.suspend(() => {
              if (
                path.basename(path.dirname(target)) !== "versions" ||
                releaseRenameDenials === 0
              ) {
                return fs.rename(source, target);
              }
              releaseRenameDenials -= 1;
              return Deferred.succeed(releaseRenameDenied, undefined).pipe(
                Effect.andThen(
                  Effect.fail(
                    PlatformError.systemError({
                      _tag: "Unknown",
                      module: "FileSystem",
                      method: "rename",
                      pathOrDescriptor: source,
                      description: "EPERM: operation not permitted, rename",
                    }),
                  ),
                ),
              );
            }),
        }),
      });
      yield* installation.start;
      const terminal = yield* terminalState(installation).pipe(Effect.forkChild);
      yield* Deferred.await(releaseRenameDenied);
      yield* TestClock.adjust("30 seconds");
      expect(yield* Fiber.join(terminal)).toMatchObject({
        phase: "succeeded",
        installedVersion: assetVersion,
      });
      expect((yield* installation.resolve()).version).toBe(assetVersion);
    }),
  );

  it.effect("reports unsupported hosts without downloading or changing state", () =>
    Effect.gen(function* () {
      const { installation, requests } = yield* makeHarness({ asset: null, platform: "darwin" });
      expect(yield* installation.start.pipe(Effect.flip)).toMatchObject({ operation: "start" });
      expect(yield* installation.resolve().pipe(Effect.flip)).toMatchObject({
        operation: "resolve",
      });
      expect(yield* installation.state).toMatchObject({ phase: "idle", operationId: null });
      expect(requests).toEqual([]);
    }),
  );

  it.effect(
    "locks CLI releases on POSIX, detects on-disk changes, and recovers on same-releaseId reinstall",
    () =>
      Effect.gen(function* () {
        const { installation, fs, path, baseDir, stagingReleased } = yield* makeHarness({
          native: true,
        });
        yield* installation.start;
        expect(yield* terminalState(installation)).toMatchObject({
          phase: "succeeded",
          installedVersion: "1.5.7",
        });
        yield* Deferred.await(stagingReleased);

        const installed = yield* installation.resolve();
        const releaseDir = installed.managedVersionDirectory!;
        const recordPath = path.join(releaseDir, ".install-complete.json");

        if (hostPlatform !== "win32") {
          expect((yield* fs.stat(releaseDir)).mode & 0o777).toBe(0o500);
          expect((yield* fs.stat(installed.executablePath)).mode & 0o777).toBe(0o555);
          expect((yield* fs.stat(recordPath)).mode & 0o777).toBe(0o400);
          if (process.getuid?.() !== 0) {
            const stagingAttempt = yield* fs
              .makeDirectory(path.join(releaseDir, "auto-update-staging"))
              .pipe(Effect.exit);
            expect(Exit.isFailure(stagingAttempt)).toBe(true);
          }

          // Existing writable CLI releases are re-locked on startup.
          yield* fs.chmod(releaseDir, 0o700);
          yield* fs.chmod(installed.executablePath, 0o755);
          yield* fs.chmod(recordPath, 0o600);
          const relocked = yield* makeHarness({ baseDir, native: true });
          expect(yield* relocked.installation.state).toMatchObject({
            phase: "idle",
            installedVersion: "1.5.7",
          });
          expect((yield* fs.stat(releaseDir)).mode & 0o777).toBe(0o500);
          expect((yield* fs.stat(installed.executablePath)).mode & 0o777).toBe(0o555);
          expect((yield* fs.stat(recordPath)).mode & 0o777).toBe(0o400);
        }

        // Simulate an external self-update mutating the managed binary in place.
        if (hostPlatform !== "win32") {
          yield* fs.chmod(releaseDir, 0o700);
          yield* fs.chmod(installed.executablePath, 0o755);
        }
        yield* fs.writeFileString(installed.executablePath, `${serverContents}self-updated\n`, {
          mode: 0o755,
        });

        const resolveError = yield* installation.resolve().pipe(Effect.flip);
        expect(resolveError.detail).toContain("changed on disk");

        const restarted = yield* makeHarness({ baseDir, native: true });
        expect(yield* restarted.installation.state).toMatchObject({
          phase: "failed",
          installedVersion: null,
        });
        expect((yield* restarted.installation.state).message).toContain("changed on disk");

        // Reinstalling the same releaseId replaces the damaged directory cleanly.
        yield* restarted.installation.start;
        expect(yield* terminalState(restarted.installation)).toMatchObject({
          phase: "succeeded",
          installedVersion: "1.5.7",
        });
        yield* Deferred.await(restarted.stagingReleased);

        const repaired = yield* restarted.installation.resolve();
        expect(repaired.version).toBe("1.5.7");
        expect(yield* fs.readFileString(repaired.executablePath)).toBe(serverContents);
        if (hostPlatform !== "win32") {
          expect((yield* fs.stat(releaseDir)).mode & 0o777).toBe(0o500);
          expect((yield* fs.stat(repaired.executablePath)).mode & 0o777).toBe(0o555);
        }

        // remove() unlocks and deletes read-only CLI releases cleanly.
        yield* restarted.installation.remove();
        expect(yield* fs.exists(restarted.installation.managedDirectory)).toBe(false);
      }),
  );

  it.effect(
    "restores displaced files on repair publish failure and rejects symlinked managed binaries",
    () =>
      Effect.gen(function* () {
        const { installation, fs, path, baseDir, stagingReleased } = yield* makeHarness({
          native: true,
        });
        yield* installation.start;
        expect((yield* terminalState(installation)).phase).toBe("succeeded");
        yield* Deferred.await(stagingReleased);
        const installed = yield* installation.resolve();
        const releaseDir = installed.managedVersionDirectory!;
        const recordPath = path.join(releaseDir, ".install-complete.json");
        const damagedContents = `${serverContents}damaged\n`;

        if (hostPlatform !== "win32") {
          yield* fs.chmod(releaseDir, 0o700);
          yield* fs.chmod(installed.executablePath, 0o755);
        }
        yield* fs.writeFileString(installed.executablePath, damagedContents, { mode: 0o755 });

        // Fail the publish rename (staged -> destination) after moving the damaged release aside.
        let renameToDestinationCount = 0;
        const failingRepair = yield* makeHarness({
          baseDir,
          native: true,
          fileSystem: FileSystem.FileSystem.of({
            ...fs,
            rename: (from, to) => {
              if (to === releaseDir && ++renameToDestinationCount === 1) {
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "AlreadyExists",
                    module: "FileSystem",
                    method: "rename",
                    pathOrDescriptor: to,
                    description: "EEXIST: simulated publish failure",
                  }),
                );
              }
              return fs.rename(from, to);
            },
          }),
        });
        yield* failingRepair.installation.start;
        expect(yield* terminalState(failingRepair.installation)).toMatchObject({
          phase: "failed",
        });
        yield* Deferred.await(failingRepair.stagingReleased);
        // The damaged directory was rolled back instead of being left missing.
        expect(yield* fs.readFileString(installed.executablePath)).toBe(damagedContents);

        // If pointer write fails (e.g. ENOSPC) after repair swapped files in, rollback restores the displaced copy.
        const failingPointerWrite = yield* makeHarness({
          baseDir,
          native: true,
          fileSystem: FileSystem.FileSystem.of({
            ...fs,
            writeFileString: (target, content, options) =>
              path.basename(target) === "contents.tmp"
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "Unknown",
                      module: "FileSystem",
                      method: "writeFileString",
                      pathOrDescriptor: target,
                      description: "ENOSPC: no space left on device",
                    }),
                  )
                : fs.writeFileString(target, content, options),
          }),
        });
        yield* failingPointerWrite.installation.start;
        expect(yield* terminalState(failingPointerWrite.installation)).toMatchObject({
          phase: "failed",
        });
        yield* Deferred.await(failingPointerWrite.stagingReleased);
        expect(yield* fs.readFileString(installed.executablePath)).toBe(damagedContents);

        // A symlinked executable is rejected and startup does not chmod its target.
        if (hostPlatform !== "win32") {
          const outsideTarget = path.join(baseDir, "outside-target");
          yield* fs.writeFileString(outsideTarget, serverContents, { mode: 0o755 });
          yield* fs.remove(installed.executablePath);
          yield* fs.symlink(outsideTarget, installed.executablePath);
          const symlinked = yield* makeHarness({ baseDir, native: true });
          expect((yield* symlinked.installation.state).phase).toBe("failed");
          expect(yield* symlinked.installation.resolve().pipe(Effect.flip)).toMatchObject({
            operation: "resolve",
          });
          expect((yield* fs.stat(outsideTarget)).mode & 0o777).toBe(0o755);

          // An unreadable completion record is repairable on reinstall.
          if (process.getuid?.() !== 0) {
            yield* fs.remove(installed.executablePath);
            yield* fs.writeFileString(installed.executablePath, serverContents, { mode: 0o755 });
            yield* fs.chmod(recordPath, 0o000);
            const unreadableRecord = yield* makeHarness({ baseDir, native: true });
            expect((yield* unreadableRecord.installation.state).phase).toBe("failed");
            yield* unreadableRecord.installation.start;
            expect(yield* terminalState(unreadableRecord.installation)).toMatchObject({
              phase: "succeeded",
              installedVersion: "1.5.7",
            });
            yield* Deferred.await(unreadableRecord.stagingReleased);
          }
        }

        // A regular file occupying the release directory path is classified as incomplete and replaced on reinstall.
        if (hostPlatform !== "win32") {
          yield* fs.chmod(releaseDir, 0o700);
        }
        yield* fs.remove(releaseDir, { recursive: true, force: true });
        yield* fs.writeFileString(releaseDir, "not a directory");
        expect(yield* installation.resolve().pipe(Effect.flip)).toMatchObject({
          operation: "resolve",
        });
        const repairedFromFile = yield* makeHarness({ baseDir, native: true });
        yield* repairedFromFile.installation.start;
        expect(yield* terminalState(repairedFromFile.installation)).toMatchObject({
          phase: "succeeded",
          installedVersion: "1.5.7",
        });
        yield* Deferred.await(repairedFromFile.stagingReleased);
        expect(yield* fs.readFileString(installed.executablePath)).toBe(serverContents);

        // A second service acquiring a custom binaryPath (or external symlink to it) during a
        // repair swap waits for the managed lock instead of missing the briefly displaced binary.
        if (hostPlatform !== "win32") {
          yield* fs.chmod(releaseDir, 0o700);
          yield* fs.chmod(installed.executablePath, 0o755);
        }
        yield* fs.writeFileString(installed.executablePath, damagedContents, { mode: 0o755 });
        const externalSymlink = path.join(baseDir, "external-agy-link");
        if (hostPlatform !== "win32") {
          yield* fs.symlink(installed.executablePath, externalSymlink);
          // Even when the release is broken, remove() expands `~` and blocks deletion of a protected symlink.
          expect(
            yield* installation
              .remove(["~/external-agy-link"])
              .pipe(Effect.provideService(HostProcess.HomeDirectory, baseDir), Effect.flip),
          ).toMatchObject({ operation: "remove" });
        }
        const displacedPaused = yield* Deferred.make<void>();
        const resumeSwap = yield* Deferred.make<void>();
        const pausedRepair = yield* makeHarness({
          baseDir,
          native: true,
          fileSystem: FileSystem.FileSystem.of({
            ...fs,
            rename: (from, to) =>
              from === releaseDir && path.basename(to).startsWith(".displaced-")
                ? fs
                    .rename(from, to)
                    .pipe(
                      Effect.andThen(Deferred.succeed(displacedPaused, undefined)),
                      Effect.andThen(Deferred.await(resumeSwap)),
                    )
                : fs.rename(from, to),
          }),
        });
        const managedDir = pausedRepair.installation.managedDirectory;
        let watchResolveExists = false;
        const expectedResolves = hostPlatform !== "win32" ? 2 : 1;
        let seenResolves = 0;
        const resolversEntered = yield* Deferred.make<void>();
        const secondServer = yield* makeHarness({
          baseDir,
          native: true,
          fileSystem: FileSystem.FileSystem.of({
            ...fs,
            exists: (target) =>
              watchResolveExists && target === managedDir
                ? Effect.suspend(() => {
                    seenResolves += 1;
                    return seenResolves >= expectedResolves
                      ? Deferred.succeed(resolversEntered, undefined).pipe(
                          Effect.andThen(fs.exists(target)),
                        )
                      : fs.exists(target);
                  })
                : fs.exists(target),
          }),
        });
        yield* Effect.gen(function* () {
          yield* pausedRepair.installation.start;
          yield* Deferred.await(displacedPaused);
          expect(yield* fs.exists(releaseDir)).toBe(false);
          watchResolveExists = true;
          const acquireFiber = yield* secondServer.installation
            .acquire(installed.executablePath)
            .pipe(Effect.scoped, Effect.forkScoped);
          const symlinkResolveFiber =
            hostPlatform !== "win32"
              ? yield* secondServer.installation.resolve(externalSymlink).pipe(Effect.forkScoped)
              : null;
          yield* Deferred.await(resolversEntered);
          expect(yield* fs.exists(`${managedDir}.lock`)).toBe(true);
          expect(yield* fs.exists(releaseDir)).toBe(false);
          expect(acquireFiber.pollUnsafe()).toBeUndefined();
          if (symlinkResolveFiber !== null) {
            expect(symlinkResolveFiber.pollUnsafe()).toBeUndefined();
          }
          yield* Deferred.succeed(resumeSwap, undefined);
          expect(yield* terminalState(pausedRepair.installation)).toMatchObject({
            phase: "succeeded",
          });
          const acquired = yield* Fiber.join(acquireFiber);
          expect(acquired).toMatchObject({
            source: "override",
            executablePath: installed.executablePath,
            version: "1.5.7",
          });
          if (symlinkResolveFiber !== null) {
            expect(yield* Fiber.join(symlinkResolveFiber)).toMatchObject({
              source: "override",
              executablePath: installed.executablePath,
              version: "1.5.7",
            });
          }
          expect(yield* fs.readFileString(acquired.executablePath)).toBe(serverContents);
          yield* Deferred.await(pausedRepair.stagingReleased);
        }).pipe(Effect.ensuring(Deferred.succeed(resumeSwap, undefined).pipe(Effect.asVoid)));

        if (hostPlatform !== "win32" && process.getuid?.() !== 0) {
          // A valid external CLI override resolves even when the managed directory's parent is read-only.
          const externalCli = path.join(baseDir, "agy");
          yield* fs.writeFileString(externalCli, "external cli", { mode: 0o755 });
          const managedParent = path.dirname(managedDir);
          yield* fs.chmod(managedParent, 0o500);
          yield* Effect.gen(function* () {
            expect(yield* installation.resolve(externalCli)).toMatchObject({
              executablePath: externalCli,
              source: "override",
              managedVersionDirectory: null,
            });
          }).pipe(Effect.ensuring(fs.chmod(managedParent, 0o700).pipe(Effect.ignore)));

          // A symlinked versions/ root is rejected on startup without chmodding outside targets,
          // and a dangling managedDirectory symlink can still be removed.
          const outsideVersions = path.join(baseDir, "outside-versions");
          const outsideReleaseDir = path.join(outsideVersions, path.basename(releaseDir));
          const outsideBinary = path.join(outsideReleaseDir, executableName);
          yield* fs.makeDirectory(outsideReleaseDir, { recursive: true });
          yield* fs.writeFileString(outsideBinary, serverContents, { mode: 0o755 });
          yield* fs.writeFileString(
            path.join(outsideReleaseDir, ".install-complete.json"),
            encodeJsonString({
              releaseId: path.basename(releaseDir),
              version: "1.5.7",
              executable: { name: executableName, bytes: Buffer.byteLength(serverContents) },
            }),
          );
          yield* fs.chmod(releaseDir, 0o700);
          yield* fs.remove(path.dirname(releaseDir), { recursive: true, force: true });
          yield* fs.symlink(outsideVersions, path.dirname(releaseDir));

          const symlinkedRoot = yield* makeHarness({ baseDir, native: true });
          expect((yield* symlinkedRoot.installation.state).phase).toBe("failed");
          expect((yield* fs.stat(outsideBinary)).mode & 0o777).toBe(0o755);

          yield* symlinkedRoot.installation.remove();
          expect(yield* fs.exists(managedDir)).toBe(false);
          expect(yield* fs.readFileString(outsideBinary)).toBe(serverContents);

          yield* fs.symlink(path.join(baseDir, "nonexistent-target"), managedDir);
          const danglingManaged = yield* makeHarness({ baseDir, native: true });
          expect((yield* danglingManaged.installation.state).canRemove).toBe(true);
          yield* danglingManaged.installation.remove();
          expect(
            yield* fs.readLink(managedDir).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            ),
          ).toBe(false);
        }
      }),
  );
});
