// @effect-diagnostics-next-line nodeBuiltinImport:off - creates a real stale junction for the Windows regression test.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { vi } from "vite-plus/test";

import { CodexSettings } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  CodexShadowHomeEntryConflictError,
  CodexShadowHomeFileSystemError,
  CodexShadowHomePathConflictError,
  CodexShadowHomeSessionsConflictError,
  CodexShadowHomeSharedReferenceError,
  codexHomeEnvironment,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
} from "./CodexHomeLayout.ts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

vi.mock("node:fs/promises", { spy: true });

const decodeCodexSettingsValue = Schema.decodeSync(CodexSettings);

const decodeCodexSettings = (input: {
  readonly enabled?: boolean;
  readonly homePath?: string;
  readonly shadowHomePath?: string;
  readonly customModels?: readonly string[];
  readonly binaryPath?: string;
}): CodexSettings => decodeCodexSettingsValue(input);

const makeTempDir = Effect.fn("CodexHomeLayout.test.makeTempDir")(function* (prefix: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix });
});

const writeTextFile = Effect.fn("CodexHomeLayout.test.writeTextFile")(function* (
  filePath: string,
  contents: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fileSystem.writeFileString(filePath, contents);
});

/** Stands in for the operating system's path resolution while a faked filesystem is in use. */
const withRealPaths =
  (resolve: (target: string) => string | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      vi.mocked(NodeFSP.realpath).mockImplementation((async (target: string) => {
        const resolved = resolve(target);
        if (resolved !== undefined) return resolved;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      }) as typeof NodeFSP.realpath);
      return effect;
    }).pipe(Effect.ensuring(Effect.sync(() => void vi.mocked(NodeFSP.realpath).mockReset())));

const makeShadowLayout = Effect.fn("CodexHomeLayout.test.makeShadowLayout")(function* () {
  const sharedHome = yield* makeTempDir("t3code-codex-shared-");
  const shadowHome = yield* makeTempDir("t3code-codex-shadow-");
  const layout = yield* resolveCodexHomeLayout(
    decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
  );
  return { sharedHome, shadowHome, layout };
});

/** Each SQLite file in a home, with its link target or its contents. */
const readSqliteEntries = Effect.fn("CodexHomeLayout.test.readSqliteEntries")(function* (
  home: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = (yield* fileSystem.readDirectory(home)).filter((name) =>
    /\.sqlite(-(shm|wal|journal))?$/i.test(name),
  );
  return yield* Effect.forEach(names.toSorted(), (name) =>
    fileSystem.readLink(path.join(home, name)).pipe(
      Effect.map((target) => [name, { link: target }] as const),
      Effect.catch(() =>
        fileSystem
          .readFileString(path.join(home, name))
          .pipe(Effect.map((contents) => [name, { contents }] as const)),
      ),
    ),
  );
});
// Windows without Developer Mode: every symlink fails with EPERM, as Effect reports it there.
const onWindowsWithoutSymlinks = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const refusingFileSystem = FileSystem.FileSystem.of({
      ...fileSystem,
      symlink: (_target, link) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "Unknown",
            module: "FileSystem",
            method: "symlink",
            pathOrDescriptor: link,
            cause: Object.assign(new Error("EPERM: operation not permitted, symlink"), {
              code: "EPERM",
            }),
          }),
        ),
    });
    return yield* effect.pipe(
      Effect.provideService(FileSystem.FileSystem, refusingFileSystem),
      Effect.provideService(HostProcess.Platform, "win32"),
    );
  });

it.layer(NodeServices.layer)("CodexHomeLayout", (it) => {
  describe("resolveCodexHomeLayout", () => {
    it.effect("uses the shared home for continuation and the shadow home for runtime", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          }),
        );

        expect(layout).toMatchObject({
          mode: "authOverlay",
          sharedHomePath: sharedHome,
          effectiveHomePath: shadowHome,
          continuationKey: `codex:home:${sharedHome}`,
        });
      }),
    );
  });

  describe("materializeCodexShadowHome", () => {
    it.effect.runIf(HostProcess.Platform.defaultValue() === "win32")(
      "replaces a stale junction safely and leaves the new junction in place on restart",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowHome = yield* makeTempDir("t3code-codex-shadow-");
          const oldTarget = yield* makeTempDir("t3code-codex-old-sessions-");
          const sessionsLink = path.join(shadowHome, "sessions");
          const oldSession = path.join(oldTarget, "session.jsonl");
          yield* writeTextFile(oldSession, "old session");
          yield* writeTextFile(
            path.join(sharedHome, "Sessions", "session.jsonl"),
            "shared session",
          );
          yield* writeTextFile(path.join(sharedHome, "Auth.json"), "shared credentials");
          yield* Effect.promise(() => NodeFSP.symlink(oldTarget, sessionsLink, "junction"));

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );
          const materialize = materializeCodexShadowHome(layout, {}).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fileSystem,
              symlink: () => Effect.die("Windows local directories must use junctions"),
              remove: () => Effect.die("Windows stale junctions must be unlinked"),
            }),
          );
          yield* materialize;
          const sessionsTarget = path.join(sharedHome, "Sessions");
          expect(NodeFSP.symlink).toHaveBeenCalledWith(
            sessionsTarget,
            path.join(shadowHome, "Sessions"),
            "junction",
          );
          expect(yield* fileSystem.readLink(sessionsLink)).toBe(sessionsTarget);
          expect(yield* fileSystem.readFileString(path.join(sessionsLink, "session.jsonl"))).toBe(
            "shared session",
          );
          expect(yield* fileSystem.readFileString(oldSession)).toBe("old session");
          expect(yield* fileSystem.exists(path.join(shadowHome, "Auth.json"))).toBe(false);

          yield* materialize;
          expect(NodeFSP.unlink).toHaveBeenCalledExactlyOnceWith(path.join(shadowHome, "Sessions"));
        }),
    );

    it.effect.each([
      { platform: "win32", sharedHome: "\\\\server\\share\\codex", shadowHome: "C:\\shadow" },
      {
        platform: "win32",
        sharedHome: "\\\\?\\uNc\\server\\share\\codex",
        shadowHome: "C:\\shadow",
      },
      { platform: "linux", sharedHome: "/shared/codex", shadowHome: "/shadow" },
    ] as const)(
      "uses the existing directory symlink on $platform for $sharedHome",
      ({ platform, sharedHome, shadowHome }) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );
          const links = new Map<string, string>();
          yield* materializeCodexShadowHome(layout, {}).pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.makeNoop({
                makeDirectory: () => Effect.void,
                readDirectory: () => Effect.succeed(["Auth.json"]),
                // Comparing the homes may look them up; nothing inside them is.
                stat: (statPath) =>
                  statPath.startsWith(path.join(sharedHome, path.sep))
                    ? Effect.die("Symlink creation must not classify target types")
                    : Effect.fail(
                        PlatformError.systemError({
                          _tag: "NotFound",
                          module: "FileSystem",
                          method: "stat",
                          pathOrDescriptor: statPath,
                        }),
                      ),
                symlink: (target, link) =>
                  Effect.sync(() => {
                    links.set(link, target);
                  }),
              }),
            ),
            Effect.provideService(HostProcess.Platform, platform),
            // A server that does not exist must not be looked up.
            withRealPaths(() => undefined),
          );
          expect(links.get(path.join(shadowHome, "sessions"))).toBe(
            path.join(sharedHome, "sessions"),
          );
          expect(links.has(path.join(shadowHome, "Auth.json"))).toBe(platform === "linux");
        }).pipe(Effect.provide(platform === "win32" ? NodePath.layerWin32 : NodePath.layerPosix)),
    );

    it.effect.each([
      { code: "EPERM", entryName: "CONFIG.TOML" },
      { code: "EACCES", entryName: ".SQLITE-MAINTENANCE.LOCK" },
    ])(
      "keeps $entryName local when Windows refuses its file symlink with $code",
      ({ code, entryName }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowHome = yield* makeTempDir("t3code-codex-shadow-");
          const source = path.join(sharedHome, entryName);
          const link = path.join(shadowHome, entryName);
          yield* writeTextFile(source, "shared data");
          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );

          yield* materializeCodexShadowHome(layout, {}).pipe(
            Effect.provideService(FileSystem.FileSystem, {
              ...fileSystem,
              symlink: (target, destination) => {
                expect(target).toBe(source);
                expect(destination).toBe(link);
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "symlink",
                    pathOrDescriptor: target,
                    cause: Object.assign(new Error(code), { code }),
                  }),
                );
              },
            }),
            Effect.provideService(HostProcess.Platform, "win32"),
          );

          expect(yield* fileSystem.exists(link)).toBe(false);
          expect(yield* fileSystem.readFileString(source)).toBe("shared data");
        }),
    );

    // Only a shared directory that no junction can link (a network path) still stops setup.
    it("tells the user to enable Developer Mode when Windows denies a symlink", () => {
      const error = new CodexShadowHomeFileSystemError({
        sharedHomePath: "\\\\server\\share\\codex",
        effectiveHomePath: "C:\\shadow",
        operation: "symlink",
        path: "C:\\shadow\\sessions",
        targetPath: "\\\\server\\share\\codex\\sessions",
        windowsSymlinkPermissionDenied: true,
        cause: new Error("EPERM"),
      });

      expect(error.message).toContain("Enable Windows Developer Mode");
    });

    it.effect.skipIf(!symlinksSupported)(
      "keeps Finder metadata local across repeated shadow home setup",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowHome = yield* makeTempDir("t3code-codex-shadow-");
          const sharedMetadata = path.join(sharedHome, ".DS_Store");
          const shadowMetadata = path.join(shadowHome, ".DS_Store");

          yield* writeTextFile(sharedMetadata, "shared Finder metadata");
          yield* writeTextFile(shadowMetadata, "shadow Finder metadata");
          yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadow":true}\n');
          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );

          yield* materializeCodexShadowHome(layout, {});
          expect(yield* fileSystem.readFileString(shadowMetadata)).toBe("shadow Finder metadata");
          yield* fileSystem.remove(shadowMetadata);
          yield* materializeCodexShadowHome(layout, {});
          expect(yield* fileSystem.exists(shadowMetadata)).toBe(false);

          yield* writeTextFile(shadowMetadata, "shadow Finder metadata");
          yield* materializeCodexShadowHome(layout, {});
          yield* materializeCodexShadowHome(layout, {});

          expect(yield* fileSystem.readFileString(sharedMetadata)).toBe("shared Finder metadata");
          expect(yield* fileSystem.readFileString(shadowMetadata)).toBe("shadow Finder metadata");
          expect(yield* fileSystem.readFileString(path.join(shadowHome, "auth.json"))).toBe(
            '{"shadow":true}\n',
          );
          expect(yield* fileSystem.readLink(path.join(shadowHome, "sessions"))).toBe(
            path.join(sharedHome, "sessions"),
          );
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "materializes a shadow home with shared state links and private auth",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* fileSystem.makeDirectory(path.join(sharedHome, "sessions"));
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
          yield* writeTextFile(
            path.join(sharedHome, "models_cache.json"),
            '{"models":["shared"]}\n',
          );
          yield* writeTextFile(path.join(sharedHome, "auth.json"), '{"shared":true}\n');
          yield* writeTextFile(path.join(sharedHome, "auth.lock"), "");
          yield* fileSystem.makeDirectory(shadowHome, { recursive: true });
          yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadow":true}\n');
          yield* writeTextFile(path.join(shadowHome, "auth.lock"), "");
          yield* fileSystem.symlink(
            path.join(sharedHome, "models_cache.json"),
            path.join(shadowHome, "models_cache.json"),
          );

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout, {});

          const sessionsTarget = yield* fileSystem.readLink(path.join(shadowHome, "sessions"));
          const configTarget = yield* fileSystem.readLink(path.join(shadowHome, "config.toml"));
          const mcpOauthLocksTarget = yield* fileSystem.readLink(
            path.join(shadowHome, "mcp-oauth-locks"),
          );
          const modelsCacheExists = yield* fileSystem.exists(
            path.join(shadowHome, "models_cache.json"),
          );
          const authLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "auth.json"))
            .pipe(Effect.result);
          const authContents = yield* fileSystem.readFileString(path.join(shadowHome, "auth.json"));
          const authLockLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "auth.lock"))
            .pipe(Effect.result);

          expect(sessionsTarget).toBe(path.join(sharedHome, "sessions"));
          expect(configTarget).toBe(path.join(sharedHome, "config.toml"));
          expect(mcpOauthLocksTarget).toBe(path.join(sharedHome, "mcp-oauth-locks"));
          expect(modelsCacheExists).toBe(false);
          expect(authLinkResult._tag).toBe("Failure");
          expect(authContents).toContain("shadow");
          expect(authLockLinkResult._tag).toBe("Failure");
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "keeps originator-partitioned models cache files private to each home",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const sharedDesktopCache = path.join(sharedHome, "models_cache.codex_work_desktop.json");
          const shadowDesktopCache = path.join(shadowHome, "models_cache.codex_work_desktop.json");
          const sharedWorkCache = path.join(sharedHome, "models_cache.codex_work_cca.json");
          const shadowWorkCache = path.join(shadowHome, "models_cache.codex_work_cca.json");
          const sharedOrbitCache = path.join(sharedHome, "models_cache.orbit_cca_desktop.json");
          const shadowOrbitCache = path.join(shadowHome, "models_cache.orbit_cca_desktop.json");

          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
          yield* writeTextFile(sharedDesktopCache, '{"owner":"shared-desktop"}\n');
          yield* writeTextFile(shadowDesktopCache, '{"owner":"shadow-desktop"}\n');
          yield* writeTextFile(sharedWorkCache, '{"owner":"shared-work"}\n');
          yield* writeTextFile(sharedOrbitCache, '{"owner":"shared-orbit"}\n');
          yield* fileSystem.symlink(sharedWorkCache, shadowWorkCache);

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout, {});
          yield* materializeCodexShadowHome(layout, {});

          const desktopCacheLinkResult = yield* fileSystem
            .readLink(shadowDesktopCache)
            .pipe(Effect.result);

          expect(yield* fileSystem.readFileString(sharedDesktopCache)).toBe(
            '{"owner":"shared-desktop"}\n',
          );
          expect(yield* fileSystem.readFileString(shadowDesktopCache)).toBe(
            '{"owner":"shadow-desktop"}\n',
          );
          expect(desktopCacheLinkResult._tag).toBe("Failure");
          expect(yield* fileSystem.exists(shadowWorkCache)).toBe(false);
          expect(yield* fileSystem.readFileString(sharedWorkCache)).toBe(
            '{"owner":"shared-work"}\n',
          );
          expect(yield* fileSystem.exists(shadowOrbitCache)).toBe(false);
          expect(yield* fileSystem.readLink(path.join(shadowHome, "config.toml"))).toBe(
            path.join(sharedHome, "config.toml"),
          );
        }),
    );

    it.effect.each([
      { platform: "linux", name: "auth.json.lock" },
      { platform: "linux", name: "cloud-config-bundle-cache.json" },
      { platform: "win32", name: "AUTH.JSON.LOCK" },
      { platform: "win32", name: "Cloud-Config-Bundle-Cache.json" },
    ] as const)(
      "keeps $name private and only removes an existing link on $platform",
      ({ platform, name }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedHome, shadowHome, layout } = yield* makeShadowLayout();
          const source = path.join(sharedHome, name);
          const destination = path.join(shadowHome, name);
          yield* writeTextFile(source, "shared");

          yield* materializeCodexShadowHome(layout, {});
          expect(yield* fileSystem.exists(destination)).toBe(false);

          yield* fileSystem.symlink(source, destination);
          yield* materializeCodexShadowHome(layout, {});
          expect((yield* fileSystem.readLink(destination).pipe(Effect.flip)).reason._tag).toBe(
            "NotFound",
          );

          yield* writeTextFile(destination, "local");
          yield* materializeCodexShadowHome(layout, {});
          expect(yield* fileSystem.readFileString(destination)).toBe("local");
          expect(yield* fileSystem.readFileString(source)).toBe("shared");
        }).pipe(Effect.provideService(HostProcess.Platform, platform)),
      { skip: !symlinksSupported },
    );

    it.effect.skipIf(!symlinksSupported)(
      "replaces a Codex-created local sqlite maintenance lock with the shared lock",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const sharedLock = path.join(sharedHome, ".sqlite-maintenance.lock");
          const shadowLock = path.join(shadowHome, ".sqlite-maintenance.lock");

          yield* writeTextFile(sharedLock, "");
          yield* writeTextFile(shadowLock, "");

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout, {});

          expect(yield* fileSystem.readLink(shadowLock)).toBe(sharedLock);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "replaces Codex-created local MCP OAuth locks with the shared lock directory",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const sharedLocks = path.join(sharedHome, "mcp-oauth-locks");
          const shadowLocks = path.join(shadowHome, "mcp-oauth-locks");

          yield* writeTextFile(path.join(sharedLocks, "file-store.lock"), "");
          yield* writeTextFile(path.join(shadowLocks, "file-store.lock"), "");

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout, {});

          const locksTarget = yield* fileSystem.readLink(shadowLocks);
          const sharedLockExists = yield* fileSystem.exists(
            path.join(sharedLocks, "file-store.lock"),
          );

          expect(locksTarget).toBe(sharedLocks);
          expect(sharedLockExists).toBe(true);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "shares local thread writer locks once no writer still holds one",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const shadowLocks = path.join(shadowHome, "thread-writer-locks");
          const threadLock = path.join(shadowLocks, "019a0000-0000-7000-8000-000000000000.lock");

          yield* writeTextFile(path.join(shadowLocks, ".coordination.lock"), "");
          yield* writeTextFile(path.join(shadowLocks, ".DS_Store"), "");
          yield* writeTextFile(threadLock, "");

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout, {});
          expect(yield* fileSystem.exists(threadLock)).toBe(true);

          yield* fileSystem.remove(threadLock);
          yield* materializeCodexShadowHome(layout, {});
          expect(yield* fileSystem.readLink(shadowLocks)).toBe(
            path.join(sharedHome, "thread-writer-locks"),
          );
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "accepts Codex-created shadow-local runtime directories",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* fileSystem.makeDirectory(path.join(sharedHome, "log"));
          yield* fileSystem.makeDirectory(path.join(sharedHome, "memories"));
          yield* fileSystem.makeDirectory(path.join(sharedHome, "tmp"));
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
          yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadow":true}\n');
          yield* fileSystem.makeDirectory(path.join(shadowHome, "log"), { recursive: true });
          yield* fileSystem.makeDirectory(path.join(shadowHome, "memories"), { recursive: true });
          yield* fileSystem.makeDirectory(path.join(shadowHome, "tmp"), { recursive: true });

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout, {});

          const configTarget = yield* fileSystem.readLink(path.join(shadowHome, "config.toml"));
          const logLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "log"))
            .pipe(Effect.result);
          const memoriesLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "memories"))
            .pipe(Effect.result);
          const tmpLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "tmp"))
            .pipe(Effect.result);

          expect(configTarget).toBe(path.join(sharedHome, "config.toml"));
          expect(logLinkResult._tag).toBe("Failure");
          expect(memoriesLinkResult._tag).toBe("Failure");
          expect(tmpLinkResult._tag).toBe("Failure");
        }),
    );

    it.effect("rejects shadow homes that point at the shared home", () =>
      Effect.gen(function* () {
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: sharedHome,
          }),
        );

        const error = yield* materializeCodexShadowHome(layout, {}).pipe(Effect.flip);

        expect(error).toBeInstanceOf(CodexShadowHomePathConflictError);
        expect(error).toMatchObject({
          sharedHomePath: sharedHome,
          effectiveHomePath: sharedHome,
        });
        expect(error.message).toBe(
          `Codex shadow home path '${sharedHome}' and shared home path '${sharedHome}' must be separate directories, with neither inside the other.`,
        );
      }),
    );

    // Setup removes a shadow's real runtime lock directory, so a shared home found there
    // would be deleted with its credentials.
    it.effect.each(["win32", "linux"] as const)(
      "rejects %s homes with one inside the other, changing nothing",
      (platform) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeTempDir("t3code-codex-nested-");
          const outer = path.join(root, "outer");
          const inner = path.join(outer, "mcp-oauth-locks");
          const auth = path.join(inner, "auth.json");
          yield* writeTextFile(auth, "credentials");
          const alias = path.join(root, "alias");
          yield* Effect.promise(() => NodeFSP.symlink(outer, alias, "junction"));
          const missing = path.join(root, "missing");
          const cases = [
            { homePath: inner, shadowHomePath: outer },
            { homePath: outer, shadowHomePath: inner },
            { homePath: inner, shadowHomePath: alias },
            { homePath: path.join(missing, "shared"), shadowHomePath: missing },
            { homePath: missing, shadowHomePath: path.join(missing, "deeper", "shadow") },
            ...(platform === "win32"
              ? [{ homePath: inner.toUpperCase(), shadowHomePath: outer }]
              : []),
          ];

          const results = yield* Effect.forEach(cases, (settings) =>
            resolveCodexHomeLayout(decodeCodexSettings(settings)).pipe(
              Effect.flatMap((layout) => materializeCodexShadowHome(layout, {})),
              Effect.result,
            ),
          );

          expect(yield* fileSystem.readFileString(auth)).toBe("credentials");
          for (const result of results) {
            expect(result).toMatchObject({
              _tag: "Failure",
              failure: { _tag: "CodexShadowHomePathConflictError" },
            });
          }
          expect(yield* fileSystem.readDirectory(outer)).toEqual(["mcp-oauth-locks"]);
          expect(yield* fileSystem.readDirectory(inner)).toEqual(["auth.json"]);
          expect(yield* fileSystem.exists(missing)).toBe(false);

          // Homes whose names merely start alike are separate.
          const siblings = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: path.join(root, "codex"),
              shadowHomePath: path.join(root, "codex-personal"),
            }),
          );
          yield* materializeCodexShadowHome(siblings, {});
        }).pipe(Effect.provideService(HostProcess.Platform, platform)),
      { skip: !symlinksSupported },
    );

    // Setup replaces a shadow's runtime locks with links, which through an alias would
    // delete the shared ones.
    it.effect.each(["win32", "linux"] as const)(
      "rejects a %s shadow home that is another name for the shared home, changing nothing",
      (platform) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeTempDir("t3code-codex-alias-");
          const sharedHome = path.join(root, "shared");
          const lock = path.join(sharedHome, "mcp-oauth-locks", "file-store.lock");
          yield* writeTextFile(lock, "");
          const missingHome = path.join(root, "real", "missing");
          yield* fileSystem.makeDirectory(path.join(root, "real"));
          // A junction on Windows and a symlink elsewhere; its target need not exist.
          const link = (target: string, name: string) =>
            Effect.promise(() => NodeFSP.symlink(target, path.join(root, name), "junction")).pipe(
              Effect.as(path.join(root, name)),
            );
          const cases = [
            { homePath: sharedHome, shadowHomePath: yield* link(sharedHome, "alias") },
            { homePath: missingHome, shadowHomePath: yield* link(missingHome, "dangling") },
            {
              homePath: missingHome,
              shadowHomePath: path.join(yield* link(path.join(root, "real"), "parent"), "missing"),
            },
            ...(platform === "win32"
              ? [{ homePath: sharedHome, shadowHomePath: sharedHome.toUpperCase() }]
              : []),
          ];

          for (const settings of cases) {
            const layout = yield* resolveCodexHomeLayout(decodeCodexSettings(settings));
            const error = yield* materializeCodexShadowHome(layout, {}).pipe(Effect.flip);
            expect(error).toBeInstanceOf(CodexShadowHomePathConflictError);
          }

          expect(yield* fileSystem.readDirectory(sharedHome)).toEqual(["mcp-oauth-locks"]);
          expect(yield* fileSystem.readDirectory(path.dirname(lock))).toEqual(["file-store.lock"]);
          expect(yield* fileSystem.exists(missingHome)).toBe(false);
        }).pipe(Effect.provideService(HostProcess.Platform, platform)),
      { skip: !symlinksSupported },
    );

    // Setup deletes a shadow's runtime locks with their contents, and a shared entry may lead
    // to them.
    it.effect.each(
      (["win32", "linux"] as const).flatMap((platform) =>
        [
          {
            case: "a shared lock directory that is the shadow's",
            entry: "mcp-oauth-locks",
            shared: "mcp-oauth-locks",
            leadsTo: "mcp-oauth-locks",
            through: undefined,
          },
          {
            case: "a shared lock directory inside the shadow's",
            entry: "thread-writer-locks",
            shared: "thread-writer-locks",
            leadsTo: "thread-writer-locks/kept",
            through: undefined,
          },
          {
            case: "another shared entry inside a shadow lock directory",
            entry: "mcp-oauth-locks",
            shared: "skills",
            leadsTo: "mcp-oauth-locks/skills",
            through: undefined,
          },
          {
            // Relinking `skills` first would hide that the shared one reaches the lock.
            case: "a shadow lock directory by way of a stale shadow link",
            entry: "mcp-oauth-locks",
            shared: "skills",
            leadsTo: "mcp-oauth-locks/skills",
            through: "skills",
          },
        ].map((setup) => ({ platform, ...setup })),
      ),
    )(
      "changes nothing on $platform that leads to $case",
      ({ platform, entry, shared, leadsTo, through }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedHome, shadowHome, layout } = yield* makeShadowLayout();
          const linkPath = path.join(shadowHome, entry);
          const referencePath = path.join(sharedHome, shared);
          const destination = path.join(shadowHome, ...leadsTo.split("/"));
          // A junction on Windows and a symlink elsewhere.
          const link = (target: string, at: string) =>
            Effect.promise(() => NodeFSP.symlink(target, at, "junction"));
          yield* writeTextFile(path.join(destination, "data.txt"), "data");
          const stale = through === undefined ? undefined : path.join(shadowHome, through);
          if (stale !== undefined) yield* link(destination, stale);
          yield* link(stale ?? destination, referencePath);

          const result = yield* materializeCodexShadowHome(layout, {}).pipe(Effect.result);

          expect(yield* fileSystem.readFileString(path.join(referencePath, "data.txt"))).toBe(
            "data",
          );
          const error = yield* Effect.fromResult(Result.flip(result));
          expect(error).toBeInstanceOf(CodexShadowHomeSharedReferenceError);
          expect(error).toMatchObject({ entryName: entry, linkPath, referencePath });
          expect(error.message).toBe(
            `Codex shadow home entry '${linkPath}' was left as it is: the shared entry '${referencePath}' points to it or into it, so replacing it would delete shared files. Stop Codex, move the files that '${referencePath}' needs out of the shadow home so that it no longer points there, then restart the server.`,
          );
          expect(yield* fileSystem.readDirectory(shadowHome)).toEqual(
            [entry, ...(through === undefined ? [] : [through])].toSorted(),
          );
        }).pipe(Effect.provideService(HostProcess.Platform, platform)),
      { skip: !symlinksSupported },
    );

    // The operating system follows `hop` before it applies the `..` after it. Windows applies
    // the `..` first, so these links lead elsewhere there.
    it.effect.runIf(HostProcess.Platform.defaultValue() !== "win32")(
      "deletes nothing that a link target with .. after a link leads to",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const base = yield* makeTempDir("t3code-codex-dotdot-");
          const sharedHome = path.join(base, "shared");
          const shadowHome = path.join(base, "shadow");
          const data = path.join(shadowHome, "mcp-oauth-locks", "data.txt");
          const referencePath = path.join(sharedHome, "mcp-oauth-locks");
          yield* writeTextFile(data, "data");
          yield* fileSystem.makeDirectory(path.join(shadowHome, "child"));
          yield* fileSystem.makeDirectory(sharedHome);
          yield* fileSystem.symlink(path.join(shadowHome, "child"), path.join(base, "hop"));
          // Written out: path.join would apply the `..` here.
          yield* fileSystem.symlink("../hop/../mcp-oauth-locks", referencePath);
          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );

          const result = yield* materializeCodexShadowHome(layout, {}).pipe(Effect.result);

          expect(yield* fileSystem.readFileString(data)).toBe("data");
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: {
              _tag: "CodexShadowHomeSharedReferenceError",
              entryName: "mcp-oauth-locks",
              referencePath,
            },
          });
        }),
    );

    it.effect.runIf(HostProcess.Platform.defaultValue() !== "win32")(
      "rejects a shared home that a link target with .. places inside the shadow home",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const base = yield* makeTempDir("t3code-codex-dotdot-");
          const shadowHome = path.join(base, "shadow");
          const inner = path.join(shadowHome, "inner");
          yield* fileSystem.makeDirectory(path.join(shadowHome, "child"), { recursive: true });
          yield* fileSystem.makeDirectory(inner);
          yield* fileSystem.symlink(path.join(shadowHome, "child"), path.join(base, "hop"));
          yield* fileSystem.symlink("hop/../inner", path.join(base, "shared"));
          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: path.join(base, "shared"),
              shadowHomePath: shadowHome,
            }),
          );

          const result = yield* materializeCodexShadowHome(layout, {}).pipe(Effect.result);

          expect(result).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "CodexShadowHomePathConflictError" },
          });
          expect(yield* fileSystem.readDirectory(inner)).toEqual([]);
        }),
    );

    it.effect.each(["win32", "linux"] as const)(
      "removes no %s shadow lock file that the shared lock file links to",
      (platform) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedHome, shadowHome, layout } = yield* makeShadowLayout();
          const linkPath = path.join(shadowHome, ".sqlite-maintenance.lock");
          const referencePath = path.join(sharedHome, ".sqlite-maintenance.lock");
          yield* writeTextFile(linkPath, "lock");
          yield* fileSystem.symlink(linkPath, referencePath);

          const result = yield* materializeCodexShadowHome(layout, {}).pipe(Effect.result);

          expect(yield* fileSystem.readFileString(referencePath)).toBe("lock");
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: { _tag: "CodexShadowHomeSharedReferenceError" },
          });
        }).pipe(Effect.provideService(HostProcess.Platform, platform)),
      { skip: !symlinksSupported },
    );

    // Only the volume knows whether two spellings are one directory, so a fake one decides.
    it.effect.each([
      {
        case: "two existing directories on a case-sensitive volume",
        ignoresCase: false,
        existing: ["/x/.codex", "/x/.Codex"],
        homePath: "/x/.codex",
        shadowHomePath: "/x/.Codex",
        separate: true,
      },
      {
        case: "two new directories on a case-sensitive volume",
        ignoresCase: false,
        existing: [],
        homePath: "/x/.codex",
        shadowHomePath: "/x/.Codex",
        separate: true,
      },
      {
        case: "one existing directory",
        ignoresCase: true,
        existing: ["/x/.codex"],
        homePath: "/x/.codex",
        shadowHomePath: "/x/.Codex",
        separate: false,
      },
      {
        case: "one directory that does not exist yet",
        ignoresCase: true,
        existing: [],
        homePath: "/x/.codex",
        shadowHomePath: "/x/.Codex",
        separate: false,
      },
      {
        case: "one home inside the other",
        ignoresCase: true,
        existing: ["/x/home/mcp-oauth-locks"],
        homePath: "/x/Home/mcp-oauth-locks",
        shadowHomePath: "/x/home",
        separate: false,
      },
    ])(
      "compares macOS homes as the volume does: $case",
      ({ ignoresCase, existing, homePath, shadowHomePath, separate }) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const info = yield* (yield* FileSystem.FileSystem).stat(
            yield* makeTempDir("t3code-codex-volume-"),
          );
          const inodes = new Map<string, number>();
          const key = (directory: string) => (ignoresCase ? directory.toLowerCase() : directory);
          const add = (directory: string) => {
            for (let current = directory; current !== "/"; current = path.dirname(current)) {
              if (!inodes.has(key(current))) inodes.set(key(current), inodes.size + 2);
            }
            inodes.set("/", 1);
          };
          existing.forEach(add);
          const stat = (directory: string) => {
            const inode = inodes.get(key(directory));
            return inode === undefined
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "NotFound",
                    module: "FileSystem",
                    method: "stat",
                    pathOrDescriptor: directory,
                  }),
                )
              : Effect.succeed({ ...info, dev: BigInt(1), ino: Option.some(BigInt(inode)) });
          };
          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath, shadowHomePath }),
          );

          const result = yield* materializeCodexShadowHome(layout, {}).pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.makeNoop({
                makeDirectory: (directory) => Effect.sync(() => add(directory)),
                readDirectory: () => Effect.succeed([]),
                symlink: () => Effect.void,
                stat,
              }),
            ),
            withRealPaths((directory) => (inodes.has(key(directory)) ? directory : undefined)),
            Effect.result,
          );

          expect(result).toMatchObject(
            separate
              ? { _tag: "Success" }
              : { _tag: "Failure", failure: { _tag: "CodexShadowHomePathConflictError" } },
          );
        }).pipe(
          Effect.provideService(HostProcess.Platform, "darwin"),
          Effect.provide(NodePath.layerPosix),
        ),
    );

    // regression: syy3code #80 a file Codex created in the shadow home first stopped the
    // instance as soon as the shared home gained the same name.
    it.effect.each(["win32", "linux"] as const)(
      "keeps a %s shadow's own files once the shared home has the same names",
      (platform) => {
        const warnings: unknown[] = [];
        const logger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(message);
        });
        return Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedHome, shadowHome, layout } = yield* makeShadowLayout();
          const names = ["session_index.jsonl", "session_index.jsonl.lock"];
          yield* materializeCodexShadowHome(layout, {});
          for (const name of names) {
            yield* writeTextFile(path.join(shadowHome, name), `shadow ${name}`);
          }
          for (const name of [...names, "history.jsonl"]) {
            yield* writeTextFile(path.join(sharedHome, name), `shared ${name}`);
          }

          yield* materializeCodexShadowHome(layout, {});
          yield* materializeCodexShadowHome(layout, {});

          for (const name of names) {
            const shadowFile = path.join(shadowHome, name);
            const notLink = yield* fileSystem.readLink(shadowFile).pipe(Effect.flip);
            expect(notLink.reason._tag).not.toBe("NotFound");
            expect(yield* fileSystem.readFileString(shadowFile)).toBe(`shadow ${name}`);
            expect(yield* fileSystem.readFileString(path.join(sharedHome, name))).toBe(
              `shared ${name}`,
            );
          }
          expect(yield* fileSystem.readLink(path.join(shadowHome, "history.jsonl"))).toBe(
            path.join(sharedHome, "history.jsonl"),
          );
          expect(warnings).toHaveLength(names.length);
          expect(warnings).toEqual(
            expect.arrayContaining(
              names.map((entryName) => [
                expect.stringContaining("keeps its own file"),
                {
                  entryName,
                  path: path.join(shadowHome, entryName),
                  sharedPath: path.join(sharedHome, entryName),
                },
              ]),
            ),
          );
        }).pipe(
          Effect.provideService(HostProcess.Platform, platform),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
        );
      },
      { skip: !symlinksSupported },
    );

    it.effect.skipIf(!symlinksSupported)(
      "keeps a config.toml that a shadow home already holds",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedHome, shadowHome, layout } = yield* makeShadowLayout();
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "shared"\n');
          yield* writeTextFile(path.join(shadowHome, "config.toml"), 'model = "local"\n');

          yield* materializeCodexShadowHome(layout, {});

          expect(yield* fileSystem.readFileString(path.join(shadowHome, "config.toml"))).toBe(
            'model = "local"\n',
          );
          expect(yield* fileSystem.readFileString(path.join(sharedHome, "config.toml"))).toBe(
            'model = "shared"\n',
          );
        }),
    );

    // regression: syy3code #81 directories Codex created in a new shadow home, and later in
    // the shared home, stopped the next setup.
    it.effect.each(["win32", "linux"] as const)(
      "sets up again after Codex fills a new %s shadow home and the shared home",
      (platform) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedHome, shadowHome, layout } = yield* makeShadowLayout();
          const shared = [".tmp"];
          const own = [
            ".sandbox",
            "db-backups",
            ...(platform === "win32" ? [".sandbox-bin", ".sandbox-secrets"] : []),
          ];
          yield* materializeCodexShadowHome(layout, {});
          for (const name of [...shared, ...own]) {
            yield* writeTextFile(path.join(shadowHome, name, "shadow.txt"), "shadow");
            yield* writeTextFile(path.join(sharedHome, name, "shared.txt"), "shared");
          }

          yield* materializeCodexShadowHome(layout, {});

          for (const name of shared) {
            expect(yield* fileSystem.readLink(path.join(shadowHome, name))).toBe(
              path.join(sharedHome, name),
            );
            expect(
              (yield* fileSystem.readDirectory(path.join(sharedHome, name))).toSorted(),
            ).toEqual(["shadow.txt", "shared.txt"]);
          }
          for (const name of own) {
            expect(yield* fileSystem.readDirectory(path.join(shadowHome, name))).toEqual([
              "shadow.txt",
            ]);
            expect(yield* fileSystem.readDirectory(path.join(sharedHome, name))).toEqual([
              "shared.txt",
            ]);
          }
        }).pipe(Effect.provideService(HostProcess.Platform, platform)),
      { skip: !symlinksSupported },
    );

    // Switching accounts resumes a thread from the shared home, so a shadow's own thread
    // history must not go unnoticed.
    it.effect.each(
      (["win32", "linux"] as const).flatMap((platform) =>
        ["sessions", "archived_sessions"].map((name) => ({ platform, name })),
      ),
    )(
      "stops a $platform setup that would split $name until its files are moved",
      ({ platform, name }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedHome, shadowHome, layout } = yield* makeShadowLayout();
          const linkPath = path.join(shadowHome, name);
          const targetPath = path.join(sharedHome, name);
          const rollout = path.join(linkPath, "2026", "rollout.jsonl");
          yield* writeTextFile(rollout, "thread");

          const error = yield* materializeCodexShadowHome(layout, {}).pipe(Effect.flip);

          expect(error).toBeInstanceOf(CodexShadowHomeSessionsConflictError);
          expect(error).toMatchObject({ entryName: name, linkPath, targetPath });
          expect(error.message).toBe(
            `Codex shadow home folder '${linkPath}' holds its own thread history, so other accounts could not resume those threads. Stop Codex, then move the files in '${linkPath}' into the same subfolders of '${targetPath}'. Do not overwrite a file: where one with the same name is already there, move the shadow copy to a backup place under another name. Check that no files are left in '${linkPath}' before you delete it, then restart the server.`,
          );
          expect(yield* fileSystem.readFileString(rollout)).toBe("thread");

          // Doing what the message says clears it.
          yield* fileSystem.rename(path.join(linkPath, "2026"), path.join(targetPath, "2026"));
          yield* fileSystem.remove(linkPath, { recursive: true });
          yield* materializeCodexShadowHome(layout, {});

          expect(yield* fileSystem.readLink(linkPath)).toBe(targetPath);
          expect(yield* fileSystem.readFileString(rollout)).toBe("thread");
        }).pipe(Effect.provideService(HostProcess.Platform, platform)),
      { skip: !symlinksSupported },
    );

    // Codex renames a damaged database into the db-backups beside it, which fails when
    // that is a link to another volume.
    it.effect.each(["win32", "linux"] as const)(
      "neither creates nor links db-backups in a %s shadow home",
      (platform) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedHome, shadowHome, layout } = yield* makeShadowLayout();
          const sharedBackups = path.join(sharedHome, "db-backups");
          const shadowBackups = path.join(shadowHome, "db-backups");
          const backup = path.join(sharedBackups, "state_5.sqlite");
          yield* materializeCodexShadowHome(layout, {});
          expect(yield* fileSystem.exists(sharedBackups)).toBe(false);

          yield* writeTextFile(backup, "backup");
          yield* materializeCodexShadowHome(layout, {});
          expect(yield* fileSystem.exists(shadowBackups)).toBe(false);

          // What the previous layout left behind.
          yield* Effect.promise(() => NodeFSP.symlink(sharedBackups, shadowBackups, "junction"));
          yield* materializeCodexShadowHome(layout, {});

          const removed = yield* fileSystem.readLink(shadowBackups).pipe(Effect.flip);
          expect(removed.reason._tag).toBe("NotFound");
          expect(yield* fileSystem.readFileString(backup)).toBe("backup");
        }).pipe(Effect.provideService(HostProcess.Platform, platform)),
      { skip: !symlinksSupported },
    );

    // Windows sandbox setup refuses to write through a link.
    it.effect.each(
      (["win32", "linux"] as const).flatMap((platform) =>
        [".sandbox", ".sandbox-bin", ".sandbox-secrets"].map((name) => ({ platform, name })),
      ),
    )(
      "neither creates $name nor keeps a Windows link to it on $platform",
      ({ platform, name }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedHome, shadowHome, layout } = yield* makeShadowLayout();
          const sharedSandbox = path.join(sharedHome, name);
          const shadowSandbox = path.join(shadowHome, name);
          const marker = path.join(sharedSandbox, "setup_marker.json");
          yield* materializeCodexShadowHome(layout, {});
          expect(yield* fileSystem.exists(sharedSandbox)).toBe(false);
          expect(yield* fileSystem.exists(shadowSandbox)).toBe(false);

          // What the previous layout left behind.
          yield* writeTextFile(marker, "shared");
          yield* Effect.promise(() => NodeFSP.symlink(sharedSandbox, shadowSandbox, "junction"));
          yield* materializeCodexShadowHome(layout, {});

          expect(yield* fileSystem.readFileString(marker)).toBe("shared");
          if (platform === "linux") {
            expect(yield* fileSystem.readLink(shadowSandbox)).toBe(sharedSandbox);
            return;
          }
          const removed = yield* fileSystem.readLink(shadowSandbox).pipe(Effect.flip);
          expect(removed.reason._tag).toBe("NotFound");
        }).pipe(Effect.provideService(HostProcess.Platform, platform)),
      { skip: !symlinksSupported },
    );

    it.effect.each(
      [".sandbox", ".sandbox-bin", ".sandbox-secrets", ".Sandbox-Secrets"].flatMap((name) =>
        (["shared", "elsewhere", "missing"] as const).map((leadsTo) => ({ name, leadsTo })),
      ),
    )(
      "unlinks a Windows shadow's $name leading to $leadsTo, never its target",
      ({ name, leadsTo }) => {
        const warnings: unknown[] = [];
        const logger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(message);
        });
        return Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedHome, shadowHome, layout } = yield* makeShadowLayout();
          const link = path.join(shadowHome, name);
          const target =
            leadsTo === "shared"
              ? path.join(sharedHome, name)
              : path.join(path.dirname(sharedHome), `elsewhere-${path.basename(sharedHome)}`);
          const files = [
            path.join(sharedHome, name, "users.json"),
            ...(leadsTo === "elsewhere" ? [path.join(target, "nested", "users.json")] : []),
          ];
          yield* Effect.addFinalizer(() =>
            leadsTo === "elsewhere"
              ? fileSystem.remove(target, { recursive: true }).pipe(Effect.ignore)
              : Effect.void,
          );
          for (const file of files) yield* writeTextFile(file, "kept");
          yield* fileSystem.makeDirectory(shadowHome, { recursive: true });
          yield* Effect.promise(() => NodeFSP.symlink(target, link, "junction"));

          yield* materializeCodexShadowHome(layout, {});
          yield* materializeCodexShadowHome(layout, {});

          const removed = yield* fileSystem.readLink(link).pipe(Effect.flip);
          expect(removed.reason._tag).toBe("NotFound");
          for (const file of files) expect(yield* fileSystem.readFileString(file)).toBe("kept");
          expect(warnings).toEqual(
            leadsTo === "shared"
              ? []
              : [
                  [
                    expect.stringContaining("its link was removed"),
                    { entryName: name, path: link, formerTarget: target },
                  ],
                ],
          );
        }).pipe(
          Effect.scoped,
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
        );
      },
      { skip: !symlinksSupported },
    );

    // Codex may have just made an empty directory and not opened a file in it yet.
    it.effect.each(["win32", "linux"] as const)(
      "keeps a %s shadow's own directories, empty or not",
      (platform) => {
        const warnings: unknown[] = [];
        const logger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(message);
        });
        return Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedHome, shadowHome, layout } = yield* makeShadowLayout();
          const kept = path.join(shadowHome, "future-cache");
          const empty = path.join(shadowHome, "future-empty");
          yield* materializeCodexShadowHome(layout, {});
          yield* writeTextFile(path.join(kept, "shadow.txt"), "shadow");
          yield* writeTextFile(path.join(sharedHome, "future-cache", "shared.txt"), "shared");
          yield* fileSystem.makeDirectory(empty);
          yield* fileSystem.makeDirectory(path.join(sharedHome, "future-empty"));
          yield* writeTextFile(path.join(sharedHome, "history.jsonl"), "");

          yield* materializeCodexShadowHome(layout, {});
          yield* materializeCodexShadowHome(layout, {});

          const notLink = yield* fileSystem.readLink(kept).pipe(Effect.flip);
          expect(notLink.reason._tag).not.toBe("NotFound");
          expect(yield* fileSystem.readDirectory(kept)).toEqual(["shadow.txt"]);
          expect(yield* fileSystem.readDirectory(path.join(sharedHome, "future-cache"))).toEqual([
            "shared.txt",
          ]);
          const emptyNotLink = yield* fileSystem.readLink(empty).pipe(Effect.flip);
          expect(emptyNotLink.reason._tag).not.toBe("NotFound");
          expect(yield* fileSystem.readDirectory(empty)).toEqual([]);
          expect(yield* fileSystem.readLink(path.join(shadowHome, "history.jsonl"))).toBe(
            path.join(sharedHome, "history.jsonl"),
          );
          expect(warnings).toHaveLength(2);
          expect(warnings).toEqual(
            expect.arrayContaining(
              ["future-cache", "future-empty"].map((entryName) => [
                expect.stringContaining("keeps its own directory"),
                {
                  entryName,
                  path: path.join(shadowHome, entryName),
                  sharedPath: path.join(sharedHome, entryName),
                },
              ]),
            ),
          );
        }).pipe(
          Effect.provideService(HostProcess.Platform, platform),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
        );
      },
      { skip: !symlinksSupported },
    );

    // SQLite pairs a database with the -wal, -shm and -journal beside it, so a shadow's own
    // database among links to the shared ones would corrupt both.
    it.effect.each([
      { shared: "state_5.sqlite", own: "state_5.sqlite", kind: "file" },
      { shared: "state_5.sqlite", own: "state_5.sqlite", kind: "directory" },
      { shared: "state_5.sqlite-wal", own: "state_5.sqlite", kind: "file" },
      { shared: "state_5.sqlite-wal", own: "state_5.sqlite", kind: "directory" },
      { shared: "state_5.sqlite-shm", own: "state_5.sqlite", kind: "directory" },
      { shared: "state_5.sqlite-journal", own: "state_5.sqlite", kind: "file" },
      { shared: "state_5.sqlite-wal", own: "state_5.sqlite-wal", kind: "directory" },
    ] as const)(
      "rejects a POSIX shadow $kind $own beside a shared $shared before linking anything",
      ({ shared, own, kind }) =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedHome, shadowHome, layout } = yield* makeShadowLayout();
          for (const name of ["config.toml", shared]) {
            yield* writeTextFile(path.join(sharedHome, name), `shared ${name}`);
          }
          const linkPath = path.join(shadowHome, own);
          yield* kind === "file"
            ? writeTextFile(linkPath, "shadow database")
            : fileSystem.makeDirectory(linkPath);

          const error = yield* materializeCodexShadowHome(layout, {}).pipe(Effect.flip);

          expect(error).toBeInstanceOf(CodexShadowHomeEntryConflictError);
          expect(error).toMatchObject({
            sharedHomePath: sharedHome,
            effectiveHomePath: shadowHome,
            entryName: own,
            linkPath,
            targetPath: path.join(sharedHome, own),
          });
          expect(error.message).toBe(
            `Cannot create Codex shadow home entry '${own}' because '${linkPath}' already exists and is not a symlink.`,
          );
          expect(yield* fileSystem.readDirectory(shadowHome)).toEqual([own]);
        }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
      { skip: !symlinksSupported },
    );

    // SQLite follows the database link to the shared sidecars, so a stray sidecar file is unused.
    it.effect.skipIf(!symlinksSupported)(
      "keeps a POSIX shadow's stray sidecar file and its unshared database",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const { sharedHome, shadowHome, layout } = yield* makeShadowLayout();
          for (const name of ["state_5.sqlite", "state_5.sqlite-wal"]) {
            yield* writeTextFile(path.join(sharedHome, name), `shared ${name}`);
          }
          for (const name of ["state_5.sqlite-wal", "local_1.sqlite"]) {
            yield* writeTextFile(path.join(shadowHome, name), `shadow ${name}`);
          }

          yield* materializeCodexShadowHome(layout, {});

          expect(yield* readSqliteEntries(shadowHome)).toEqual([
            ["local_1.sqlite", { contents: "shadow local_1.sqlite" }],
            ["state_5.sqlite", { link: path.join(sharedHome, "state_5.sqlite") }],
            ["state_5.sqlite-wal", { contents: "shadow state_5.sqlite-wal" }],
          ]);
        }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
    );

    it.effect("links shared directories as junctions when Windows refuses symlinks", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");
        yield* fileSystem.makeDirectory(path.join(sharedHome, "sessions"));

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          }),
        );

        yield* onWindowsWithoutSymlinks(materializeCodexShadowHome(layout, {}));
        // A second pass finds the junctions already in place.
        yield* onWindowsWithoutSymlinks(materializeCodexShadowHome(layout, {}));
        yield* writeTextFile(path.join(shadowHome, "sessions", "rollout.jsonl"), "{}\n");

        expect(yield* fileSystem.readLink(path.join(shadowHome, "sessions"))).toBe(
          path.join(sharedHome, "sessions"),
        );
        expect(yield* fileSystem.exists(path.join(sharedHome, "sessions", "rollout.jsonl"))).toBe(
          true,
        );
      }),
    );

    it.effect("keeps shared files local when Windows refuses symlinks", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");
        yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
        yield* writeTextFile(path.join(sharedHome, "installation_id"), "shared\n");
        // Codex created its own copy after an earlier pass could not link the shared one.
        yield* writeTextFile(path.join(shadowHome, "installation_id"), "shadow\n");

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          }),
        );

        yield* onWindowsWithoutSymlinks(materializeCodexShadowHome(layout, {}));

        expect(yield* fileSystem.exists(path.join(shadowHome, "config.toml"))).toBe(false);
        expect(yield* fileSystem.readFileString(path.join(shadowHome, "installation_id"))).toBe(
          "shadow\n",
        );
      }),
    );

    it.effect("warns once per entry that a shared file stays local without symlinks", () => {
      const warnings: string[] = [];
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Warn") warnings.push(String(message));
      });
      return Effect.gen(function* () {
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");
        yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
        );

        yield* onWindowsWithoutSymlinks(materializeCodexShadowHome(layout, {}));
        yield* onWindowsWithoutSymlinks(materializeCodexShadowHome(layout, {}));

        expect(warnings.filter((message) => message.includes("is not shared"))).toHaveLength(1);
      }).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
    });
  });

  describe("SQLite routing", () => {
    it.effect.skipIf(!symlinksSupported)(
      "links no SQLite file into a Windows shadow home and routes SQLite to the shared home",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedHome, shadowHome, layout } = yield* makeShadowLayout();
          for (const name of [
            "state_5.sqlite",
            "state_5.sqlite-wal",
            "state_5.sqlite-shm",
            "state_5.sqlite-journal",
            "LOGS_2.SQLITE",
          ]) {
            yield* writeTextFile(path.join(sharedHome, name), name);
          }
          yield* writeTextFile(path.join(sharedHome, "config.toml"), "");

          const environment = yield* materializeCodexShadowHome(layout, { KEEP: "1" });

          expect(environment).toEqual({ KEEP: "1", CODEX_SQLITE_HOME: sharedHome });
          expect(yield* readSqliteEntries(shadowHome)).toEqual([]);
          // Directories and ordinary files are still shared.
          expect(yield* fileSystem.readLink(path.join(shadowHome, "config.toml"))).toBe(
            path.join(sharedHome, "config.toml"),
          );
          expect(yield* fileSystem.readLink(path.join(shadowHome, "sqlite"))).toBe(
            path.join(sharedHome, "sqlite"),
          );
        }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
    );

    it.effect.skipIf(!symlinksSupported)(
      "starts with SQLite files left in a Windows shadow home and leaves them as they are",
      () => {
        const warnings: unknown[] = [];
        const logger = Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(message);
        });
        return Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedHome, shadowHome, layout } = yield* makeShadowLayout();
          for (const database of ["logs_2", "queue_1", "state_5", "thread_history_1"]) {
            yield* writeTextFile(path.join(sharedHome, `${database}.sqlite`), "shared database");
          }
          for (const name of ["logs_2.sqlite-wal", "logs_2.sqlite-shm", "state_5.sqlite-wal"]) {
            yield* writeTextFile(path.join(sharedHome, name), "shared sidecar");
          }
          // What the previous layout and Codex left behind: links, real sidecars beside a
          // linked database, and a database only the shadow wrote.
          for (const name of [
            "logs_2.sqlite",
            "queue_1.sqlite",
            "state_5.sqlite",
            "state_5.sqlite-wal",
            "state_5.sqlite-shm",
          ]) {
            yield* fileSystem.symlink(path.join(sharedHome, name), path.join(shadowHome, name));
          }
          for (const name of [
            "logs_2.sqlite-wal",
            "logs_2.sqlite-shm",
            "queue_1.sqlite-wal",
            "thread_history_1.sqlite",
            "thread_history_1.sqlite-wal",
          ]) {
            yield* writeTextFile(path.join(shadowHome, name), "shadow data");
          }
          const shadowBefore = yield* readSqliteEntries(shadowHome);
          const sharedBefore = yield* readSqliteEntries(sharedHome);

          for (let launch = 0; launch < 2; launch++) {
            const environment = yield* materializeCodexShadowHome(layout, {});
            expect(environment.CODEX_SQLITE_HOME).toBe(sharedHome);
          }

          expect(yield* readSqliteEntries(shadowHome)).toEqual(shadowBefore);
          expect(yield* readSqliteEntries(sharedHome)).toEqual(sharedBefore);
          expect(warnings).toEqual([
            [
              expect.stringContaining("no longer uses the SQLite files"),
              {
                path: shadowHome,
                sqliteHome: sharedHome,
                entries: [
                  "logs_2.sqlite-shm",
                  "logs_2.sqlite-wal",
                  "queue_1.sqlite-wal",
                  "thread_history_1.sqlite",
                  "thread_history_1.sqlite-wal",
                ],
              },
            ],
          ]);
        }).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
        );
      },
    );

    it.effect.skipIf(!symlinksSupported)("keeps linking SQLite files on POSIX", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { sharedHome, shadowHome, layout } = yield* makeShadowLayout();
        for (const name of ["state_5.sqlite", "state_5.sqlite-wal"]) {
          yield* writeTextFile(path.join(sharedHome, name), name);
        }
        const input = { KEEP: "1" };

        const environment = yield* materializeCodexShadowHome(layout, input);

        expect(environment).toBe(input);
        expect(yield* readSqliteEntries(shadowHome)).toEqual([
          ["state_5.sqlite", { link: path.join(sharedHome, "state_5.sqlite") }],
          ["state_5.sqlite-wal", { link: path.join(sharedHome, "state_5.sqlite-wal") }],
        ]);
      }).pipe(Effect.provideService(HostProcess.Platform, "linux")),
    );

    it.effect.each([
      {
        name: "nothing configured",
        environment: { KEEP: "1" },
        inherited: {},
        expected: undefined,
      },
      {
        name: "an environment value over an inherited one",
        environment: { CODEX_SQLITE_HOME: " /instance " },
        inherited: { CODEX_SQLITE_HOME: "/host" },
        expected: "/instance",
      },
      {
        name: "an environment name in another case",
        environment: { Codex_Sqlite_Home: "/client" },
        inherited: {},
        expected: "/client",
      },
      {
        name: "an inherited name in another case",
        environment: {},
        inherited: { codex_sqlite_home: "/host" },
        expected: "/host",
      },
      {
        name: "a blank value",
        environment: { codex_sqlite_home: "  " },
        inherited: {},
        expected: undefined,
      },
    ])(
      "chooses a Windows shadow's SQLite home from $name",
      ({ environment, inherited, expected }) =>
        Effect.gen(function* () {
          const { sharedHome, layout } = yield* makeShadowLayout();

          const result = yield* codexHomeEnvironment(layout, environment, inherited);

          expect(
            Object.entries(result).filter(([key]) => key.toUpperCase() === "CODEX_SQLITE_HOME"),
          ).toEqual([["CODEX_SQLITE_HOME", expected ?? sharedHome]]);
        }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
    );

    it.effect.each([
      { platform: "linux", shadowHomePath: "/shadow" },
      { platform: "darwin", shadowHomePath: "/shadow" },
      { platform: "win32", shadowHomePath: "" },
    ] as const)(
      "leaves the environment alone on $platform with shadow '$shadowHomePath'",
      ({ platform, shadowHomePath }) =>
        Effect.gen(function* () {
          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: "/shared", shadowHomePath }),
          );
          const environment = { KEEP: "1" };

          expect(yield* codexHomeEnvironment(layout, environment)).toBe(environment);
        }).pipe(Effect.provideService(HostProcess.Platform, platform)),
    );

    it.effect.skipIf(!symlinksSupported)("sets up one shadow home for concurrent launches", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { sharedHome, shadowHome, layout } = yield* makeShadowLayout();
        yield* writeTextFile(path.join(sharedHome, "config.toml"), "");

        yield* Effect.all(
          Array.from({ length: 8 }, () => materializeCodexShadowHome(layout, {})),
          { concurrency: "unbounded" },
        );

        expect(yield* fileSystem.readLink(path.join(shadowHome, "config.toml"))).toBe(
          path.join(sharedHome, "config.toml"),
        );
      }),
    );
  });
});
