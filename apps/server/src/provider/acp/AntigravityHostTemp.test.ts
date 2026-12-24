// @effect-diagnostics nodeBuiltinImport:off -- fixtures read the retired folders' real contents.
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";

import { removeEmptyDirectory } from "../../vcs/removeEmptyDirectory.ts";
import { RemoveEmptyDirectory, retireAntigravityHostTempDirs } from "./AntigravityHostTemp.ts";
import { isPlainWindowsDirectory, WindowsFileAttributes } from "./windowsFileAttributes.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "retireAntigravityHostTempDirs",
  (it) => {
    const markerSegments = [
      "google3",
      "cloud",
      "developer_experience",
      "antigravity_extensions",
      "acp_server",
    ] as const;

    it.effect(
      "retires stale Antigravity _MEI folders, cleans older retirees, and keeps recent, non-Antigravity, and symlinked folders",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const now = DateTime.makeUnsafe("2026-12-02T12:00:00.000Z");
          yield* TestClock.setTime(DateTime.toEpochMillis(now));
          const oldAt = DateTime.toDate(DateTime.subtract(now, { hours: 2 }));
          const recentAt = DateTime.toDate(DateTime.subtract(now, { minutes: 1 }));
          const outer = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-host-temp-outer-" });
          const tempRoot = path.join(outer, "temp");
          yield* fs.makeDirectory(tempRoot, { recursive: true });

          const seedDir = (
            parent: string,
            name: string,
            segments: ReadonlyArray<string>,
            mtime: Date,
          ) =>
            Effect.gen(function* () {
              const directory = path.join(parent, name);
              const nested = path.join(directory, ...segments);
              yield* fs.makeDirectory(nested, { recursive: true });
              yield* fs.writeFileString(path.join(nested, "payload.bin"), "stale");
              yield* fs.utimes(directory, mtime, mtime);
              return directory;
            });

          const staleAntigravity = yield* seedDir(tempRoot, "_MEI1001", markerSegments, oldAt);
          yield* seedDir(tempRoot, "_MEI1002", markerSegments, recentAt);
          yield* seedDir(tempRoot, "_MEI1003", ["other_app"], oldAt);
          yield* seedDir(tempRoot, "_MEI1004", ["google3", "other_tool"], oldAt);
          yield* seedDir(tempRoot, "ordinary-folder", markerSegments, oldAt);
          yield* fs.makeDirectory(
            path.join(tempRoot, "t3-antigravity-mei-retired-00000000-0000-4000-8000-000000000001"),
            {
              recursive: true,
            },
          );

          const expectedKept = ["_MEI1002", "_MEI1003", "_MEI1004", "ordinary-folder"];
          let externalTarget: string | undefined;
          if (symlinksSupported) {
            externalTarget = yield* seedDir(outer, "external-target", markerSegments, oldAt);
            yield* fs.symlink(externalTarget, path.join(tempRoot, "_MEI1005"));
            const nestedLinkDir = path.join(tempRoot, "_MEI1006");
            yield* fs.makeDirectory(nestedLinkDir, { recursive: true });
            yield* fs.symlink(
              path.join(externalTarget, "google3"),
              path.join(nestedLinkDir, "google3"),
            );
            yield* fs.utimes(nestedLinkDir, oldAt, oldAt);
            expectedKept.push("_MEI1005", "_MEI1006");
          }

          const removeRetired = yield* retireAntigravityHostTempDirs(tempRoot);
          expect(yield* fs.exists(staleAntigravity)).toBe(false);
          const retiredNow = (yield* fs.readDirectory(tempRoot)).filter((entry) =>
            entry.startsWith("t3-antigravity-mei-retired-"),
          );
          expect(retiredNow).toHaveLength(2);

          yield* removeRetired;
          expect((yield* fs.readDirectory(tempRoot)).toSorted()).toEqual(expectedKept.toSorted());
          if (externalTarget !== undefined) {
            expect(
              yield* fs.exists(path.join(externalTarget, ...markerSegments, "payload.bin")),
            ).toBe(true);
          }
        }),
    );

    it.effect(
      "leaves in-use Antigravity _MEI folders untouched without failing when rename is rejected",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const now = DateTime.makeUnsafe("2026-12-02T12:00:00.000Z");
          yield* TestClock.setTime(DateTime.toEpochMillis(now));
          const oldAt = DateTime.toDate(DateTime.subtract(now, { hours: 2 }));
          const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-host-temp-inuse-" });

          const seed = (name: string) =>
            Effect.gen(function* () {
              const directory = path.join(tempRoot, name);
              const nested = path.join(directory, ...markerSegments);
              yield* fs.makeDirectory(nested, { recursive: true });
              yield* fs.writeFileString(path.join(nested, "payload.bin"), "live");
              yield* fs.utimes(directory, oldAt, oldAt);
              return directory;
            });

          const inUse = yield* seed("_MEI2001");
          const stale = yield* seed("_MEI2002");
          const removedTargets: Array<string> = [];
          const wrappedFs: FileSystem.FileSystem = {
            ...fs,
            rename: (oldPath, newPath) =>
              oldPath === inUse
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "Busy",
                      module: "FileSystem",
                      method: "rename",
                      pathOrDescriptor: oldPath,
                      description: "EBUSY",
                    }),
                  )
                : fs.rename(oldPath, newPath),
            remove: (target, options) => {
              removedTargets.push(target);
              return fs.remove(target, options);
            },
          };

          const removeRetired = yield* retireAntigravityHostTempDirs(tempRoot).pipe(
            Effect.provideService(FileSystem.FileSystem, wrappedFs),
          );
          yield* removeRetired;

          expect(yield* fs.exists(stale)).toBe(false);
          expect(yield* fs.exists(path.join(inUse, ...markerSegments, "payload.bin"))).toBe(true);
          expect(removedTargets).not.toContain(inUse);
        }),
    );

    it.effect.runIf(HostProcess.Platform.defaultValue() === "win32")(
      "keeps a Windows Antigravity _MEI folder whose file is held open by a live handle",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const now = DateTime.makeUnsafe("2026-12-02T12:00:00.000Z");
          yield* TestClock.setTime(DateTime.toEpochMillis(now));
          const oldAt = DateTime.toDate(DateTime.subtract(now, { hours: 2 }));
          const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-host-temp-lock-" });
          const lockedDir = path.join(tempRoot, "_MEI3001");
          const nested = path.join(lockedDir, ...markerSegments);
          const lockedFile = path.join(nested, "python312.dll");
          yield* fs.makeDirectory(nested, { recursive: true });
          yield* fs.writeFileString(lockedFile, "binary");
          yield* fs.utimes(lockedDir, oldAt, oldAt);

          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* fs.open(lockedFile, { flag: "r" });
              const removeRetired = yield* retireAntigravityHostTempDirs(tempRoot);
              yield* removeRetired;
              expect(yield* fs.exists(lockedFile)).toBe(true);
            }),
          );
        }),
    );

    const seedStaleDir = (
      fs: FileSystem.FileSystem,
      directory: string,
      segments: ReadonlyArray<string>,
      mtime: Date,
    ) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const nested = path.join(directory, ...segments);
        yield* fs.makeDirectory(nested, { recursive: true });
        yield* fs.writeFileString(path.join(nested, "payload.bin"), "payload");
        yield* fs.utimes(directory, mtime, mtime);
        return directory;
      });

    // "junction" is the Windows `mklink /J` equivalent and needs no privilege; elsewhere it is a symlink.
    const makeJunction = (target: string, linkPath: string) =>
      Effect.promise(() => NodeFSP.symlink(target, linkPath, "junction"));

    it.effect("skips entries whose link state cannot be determined instead of deleting them", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const now = DateTime.makeUnsafe("2026-12-02T12:00:00.000Z");
        yield* TestClock.setTime(DateTime.toEpochMillis(now));
        const oldAt = DateTime.toDate(DateTime.subtract(now, { hours: 2 }));
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-host-temp-eacces-" });

        const unreadableEntry = yield* seedStaleDir(
          fs,
          path.join(tempRoot, "_MEI4001"),
          markerSegments,
          oldAt,
        );
        const unreadableMarker = yield* seedStaleDir(
          fs,
          path.join(tempRoot, "_MEI4002"),
          markerSegments,
          oldAt,
        );
        const unreadableRetired = yield* seedStaleDir(
          fs,
          path.join(tempRoot, "t3-antigravity-mei-retired-00000000-0000-4000-8000-000000000002"),
          markerSegments,
          oldAt,
        );
        const stale = yield* seedStaleDir(
          fs,
          path.join(tempRoot, "_MEI4003"),
          markerSegments,
          oldAt,
        );

        const denied = new Set([
          unreadableEntry,
          path.join(unreadableMarker, "google3"),
          unreadableRetired,
        ]);
        const removedTargets: Array<string> = [];
        const wrappedFs: FileSystem.FileSystem = {
          ...fs,
          readLink: (target) =>
            denied.has(target)
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "readLink",
                    pathOrDescriptor: target,
                    description: "EACCES",
                  }),
                )
              : fs.readLink(target),
          remove: (target, options) => {
            removedTargets.push(target);
            return fs.remove(target, options);
          },
        };

        const removeRetired = yield* retireAntigravityHostTempDirs(tempRoot).pipe(
          Effect.provideService(FileSystem.FileSystem, wrappedFs),
        );
        yield* removeRetired;

        expect(yield* fs.exists(stale)).toBe(false);
        for (const kept of [unreadableEntry, unreadableMarker, unreadableRetired]) {
          expect(yield* fs.exists(path.join(kept, ...markerSegments, "payload.bin"))).toBe(true);
          expect(removedTargets).not.toContain(kept);
        }
      }),
    );

    it.effect("does not follow or delete through a junction placed where a folder was", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const now = DateTime.makeUnsafe("2026-12-02T12:00:00.000Z");
        yield* TestClock.setTime(DateTime.toEpochMillis(now));
        const oldAt = DateTime.toDate(DateTime.subtract(now, { hours: 2 }));
        const outer = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-host-temp-junction-" });
        const tempRoot = path.join(outer, "temp");
        yield* fs.makeDirectory(tempRoot, { recursive: true });
        const externalTarget = yield* seedStaleDir(
          fs,
          path.join(outer, "external-target"),
          markerSegments,
          oldAt,
        );
        const payload = path.join(externalTarget, ...markerSegments, "payload.bin");

        yield* makeJunction(externalTarget, path.join(tempRoot, "_MEI5001"));
        const nestedJunctionDir = path.join(tempRoot, "_MEI5002");
        yield* fs.makeDirectory(nestedJunctionDir, { recursive: true });
        yield* makeJunction(
          path.join(externalTarget, "google3"),
          path.join(nestedJunctionDir, "google3"),
        );
        yield* fs.utimes(nestedJunctionDir, oldAt, oldAt);
        yield* makeJunction(
          externalTarget,
          path.join(tempRoot, "t3-antigravity-mei-retired-00000000-0000-4000-8000-000000000003"),
        );

        const removeRetired = yield* retireAntigravityHostTempDirs(tempRoot);
        yield* removeRetired;

        expect(yield* fs.exists(payload)).toBe(true);
        expect((yield* fs.readDirectory(tempRoot)).toSorted()).toEqual([
          "_MEI5001",
          "_MEI5002",
          "t3-antigravity-mei-retired-00000000-0000-4000-8000-000000000003",
        ]);
      }),
    );

    it.effect("does not delete through a junction swapped in after validation", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const now = DateTime.makeUnsafe("2026-12-02T12:00:00.000Z");
        yield* TestClock.setTime(DateTime.toEpochMillis(now));
        const oldAt = DateTime.toDate(DateTime.subtract(now, { hours: 2 }));
        const outer = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-host-temp-swap-" });
        const tempRoot = path.join(outer, "temp");
        yield* fs.makeDirectory(tempRoot, { recursive: true });
        const externalTarget = yield* seedStaleDir(
          fs,
          path.join(outer, "external-target"),
          markerSegments,
          oldAt,
        );
        const victim = yield* seedStaleDir(
          fs,
          path.join(tempRoot, "_MEI6001"),
          markerSegments,
          oldAt,
        );

        let swapped = false;
        let renamed = false;
        const swappingFs: FileSystem.FileSystem = {
          ...fs,
          rename: (oldPath, newPath) =>
            oldPath === victim
              ? fs.remove(victim, { recursive: true }).pipe(
                  Effect.andThen(makeJunction(externalTarget, victim)),
                  Effect.andThen(
                    Effect.sync(() => {
                      swapped = true;
                    }),
                  ),
                  Effect.andThen(fs.rename(oldPath, newPath)),
                  Effect.andThen(
                    Effect.sync(() => {
                      renamed = true;
                    }),
                  ),
                )
              : fs.rename(oldPath, newPath),
        };

        const removeRetired = yield* retireAntigravityHostTempDirs(tempRoot).pipe(
          Effect.provideService(FileSystem.FileSystem, swappingFs),
        );
        yield* removeRetired;

        expect(swapped).toBe(true);
        expect(renamed).toBe(true);
        expect(yield* fs.exists(path.join(externalTarget, ...markerSegments, "payload.bin"))).toBe(
          true,
        );
        // What took the folder's place is not ours to delete, so it is back under its name.
        expect(yield* fs.readDirectory(tempRoot)).toEqual(["_MEI6001"]);
        expect(yield* fs.readLink(victim)).toBe(externalTarget);
      }),
    );

    const linkFailure = (target: string, reason: "EINVAL" | "NotFound") =>
      reason === "NotFound"
        ? PlatformError.systemError({
            _tag: "NotFound",
            module: "FileSystem",
            method: "readLink",
            pathOrDescriptor: target,
            description: "ENOENT",
          })
        : PlatformError.systemError({
            _tag: "Unknown",
            module: "FileSystem",
            method: "readLink",
            pathOrDescriptor: target,
            description: "EINVAL",
            cause: Object.assign(new Error("EINVAL"), { code: "EINVAL" }),
          });

    it.effect(
      "keeps entries readlink reports as EINVAL when they resolve to another location",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const now = DateTime.makeUnsafe("2026-12-02T12:00:00.000Z");
          yield* TestClock.setTime(DateTime.toEpochMillis(now));
          const oldAt = DateTime.toDate(DateTime.subtract(now, { hours: 2 }));
          const outer = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-host-temp-einval-" });
          const tempRoot = path.join(outer, "temp");
          yield* fs.makeDirectory(tempRoot, { recursive: true });
          const external = yield* seedStaleDir(
            fs,
            path.join(outer, "external-target"),
            markerSegments,
            oldAt,
          );
          // Stand-ins for volume mount points, which libuv reports as EINVAL like a plain folder.
          const reparseEntry = yield* seedStaleDir(
            fs,
            path.join(tempRoot, "_MEI8001"),
            markerSegments,
            oldAt,
          );
          const reparseMarker = yield* seedStaleDir(
            fs,
            path.join(tempRoot, "_MEI8002"),
            markerSegments,
            oldAt,
          );
          const plain = yield* seedStaleDir(
            fs,
            path.join(tempRoot, "_MEI8003"),
            markerSegments,
            oldAt,
          );
          const reparsePoints = new Map([
            [reparseEntry, external],
            [path.join(reparseMarker, "google3"), path.join(external, "google3")],
          ]);
          const einvalTargets = new Set([...reparsePoints.keys(), plain]);
          const removedTargets: Array<string> = [];
          const wrappedFs: FileSystem.FileSystem = {
            ...fs,
            readLink: (target) =>
              einvalTargets.has(target)
                ? Effect.fail(linkFailure(target, "EINVAL"))
                : fs.readLink(target),
            realPath: (target) => fs.realPath(reparsePoints.get(target) ?? target),
            remove: (target, options) => {
              removedTargets.push(target);
              return fs.remove(target, options);
            },
          };

          const removeRetired = yield* retireAntigravityHostTempDirs(tempRoot).pipe(
            Effect.provideService(FileSystem.FileSystem, wrappedFs),
          );
          yield* removeRetired;

          expect(yield* fs.exists(plain)).toBe(false);
          for (const kept of [reparseEntry, reparseMarker, external]) {
            expect(yield* fs.exists(path.join(kept, ...markerSegments, "payload.bin"))).toBe(true);
            expect(removedTargets).not.toContain(kept);
          }
        }),
    );

    it.effect("keeps entries whose link state reports NotFound instead of deleting them", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const now = DateTime.makeUnsafe("2026-12-02T12:00:00.000Z");
        yield* TestClock.setTime(DateTime.toEpochMillis(now));
        const oldAt = DateTime.toDate(DateTime.subtract(now, { hours: 2 }));
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-host-temp-enoent-" });
        const unreadableEntry = yield* seedStaleDir(
          fs,
          path.join(tempRoot, "_MEI8101"),
          markerSegments,
          oldAt,
        );
        const unreadableRetired = yield* seedStaleDir(
          fs,
          path.join(tempRoot, "t3-antigravity-mei-retired-00000000-0000-4000-8000-000000000004"),
          markerSegments,
          oldAt,
        );
        const stale = yield* seedStaleDir(
          fs,
          path.join(tempRoot, "_MEI8102"),
          markerSegments,
          oldAt,
        );
        const notFound = new Set([unreadableEntry, unreadableRetired]);
        const wrappedFs: FileSystem.FileSystem = {
          ...fs,
          readLink: (target) =>
            notFound.has(target)
              ? Effect.fail(linkFailure(target, "NotFound"))
              : fs.readLink(target),
        };

        const removeRetired = yield* retireAntigravityHostTempDirs(tempRoot).pipe(
          Effect.provideService(FileSystem.FileSystem, wrappedFs),
        );
        yield* removeRetired;

        expect(yield* fs.exists(stale)).toBe(false);
        for (const kept of [unreadableEntry, unreadableRetired]) {
          expect(yield* fs.exists(path.join(kept, ...markerSegments, "payload.bin"))).toBe(true);
        }
      }),
    );

    it.effect("scans the given root as is without resolving it again", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const now = DateTime.makeUnsafe("2026-12-02T12:00:00.000Z");
        yield* TestClock.setTime(DateTime.toEpochMillis(now));
        const oldAt = DateTime.toDate(DateTime.subtract(now, { hours: 2 }));
        const tempRoot = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-agy-host-temp-noresolve-",
        });
        const stale = yield* seedStaleDir(
          fs,
          path.join(tempRoot, "_MEI9001"),
          markerSegments,
          oldAt,
        );
        const calls: Array<string> = [];
        const watchingFs: FileSystem.FileSystem = {
          ...fs,
          realPath: (target) => {
            calls.push(`realPath:${target}`);
            return fs.realPath(target);
          },
          readDirectory: (target, options) => {
            calls.push(`readDirectory:${target}`);
            return fs.readDirectory(target, options);
          },
        };

        const removeRetired = yield* retireAntigravityHostTempDirs(tempRoot).pipe(
          Effect.provideService(FileSystem.FileSystem, watchingFs),
        );
        yield* removeRetired;

        expect(yield* fs.exists(stale)).toBe(false);
        expect(calls[0]).toBe(`readDirectory:${tempRoot}`);
      }),
    );

    it.effect("deletes a retired folder only when it is one this server made", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-host-temp-owned-" });
        const at = DateTime.toDate(DateTime.makeUnsafe("2026-12-02T12:00:00.000Z"));
        const prefix = "t3-antigravity-mei-retired-";
        const seed = (name: string, segments: ReadonlyArray<string>) =>
          seedStaleDir(fs, path.join(tempRoot, name), segments, at);
        yield* seed(`${prefix}00000000-0000-4000-8000-000000000011`, markerSegments);
        // Deletions cut short: the marker goes last, so nothing else is left beside it.
        yield* seed(`${prefix}00000000-0000-4000-8000-000000000012`, ["google3"]);
        yield* fs.makeDirectory(
          path.join(tempRoot, `${prefix}00000000-0000-4000-8000-000000000013`),
        );

        const kept = [
          `${prefix}00000000-0000-4000-8000-000000000021`,
          `${prefix}00000000-0000-4000-8000-000000000022`,
          `${prefix}backup`,
        ] as const;
        yield* seed(kept[0], ["notes"]);
        yield* fs.writeFileString(path.join(tempRoot, kept[1]), "a file");
        yield* seed(kept[2], markerSegments);

        const removeRetired = yield* retireAntigravityHostTempDirs(tempRoot);
        expect(yield* removeRetired).toBe(true);
        expect((yield* fs.readDirectory(tempRoot)).toSorted()).toEqual(kept);
      }),
    );

    it.effect("keeps a folder that took a retired folder's path before the deletion", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const outer = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-host-temp-late-" });
        const tempRoot = path.join(outer, "temp");
        const at = DateTime.toDate(DateTime.makeUnsafe("2026-12-02T12:00:00.000Z"));
        const retired = yield* seedStaleDir(
          fs,
          path.join(tempRoot, "t3-antigravity-mei-retired-00000000-0000-4000-8000-000000000031"),
          markerSegments,
          at,
        );
        const removeRetired = yield* retireAntigravityHostTempDirs(tempRoot);
        yield* fs.rename(retired, path.join(outer, "moved"));
        yield* seedStaleDir(fs, retired, markerSegments, at);
        yield* removeRetired;
        expect(yield* fs.exists(path.join(retired, ...markerSegments, "payload.bin"))).toBe(true);
      }),
    );

    it.effect.each([
      { when: "partway", after: 1 },
      { when: "before the marker's deletion", after: 2 },
      { when: "before the emptied folder's deletion", after: 3 },
    ])("stops deleting when another folder takes the path $when", ({ after }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const outer = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-host-temp-partway-" });
        const tempRoot = path.join(outer, "temp");
        const at = DateTime.toDate(DateTime.makeUnsafe("2026-12-02T12:00:00.000Z"));
        const seed = Effect.fnUntraced(function* (directory: string) {
          yield* seedStaleDir(fs, directory, markerSegments, at);
          for (const name of ["a.dll", "b.dll"])
            yield* fs.writeFileString(path.join(directory, name), name);
          return directory;
        });
        const retired = yield* seed(
          path.join(tempRoot, "t3-antigravity-mei-retired-00000000-0000-4000-8000-000000000032"),
        );
        let removals = 0;
        const swapping = FileSystem.FileSystem.of({
          ...fs,
          remove: (target, options) =>
            fs
              .remove(target, options)
              .pipe(
                Effect.andThen(
                  Effect.suspend(() =>
                    ++removals !== after
                      ? Effect.void
                      : fs
                          .rename(retired, path.join(outer, "moved"))
                          .pipe(
                            Effect.andThen(seed(retired)),
                            Effect.provideService(Path.Path, path),
                            Effect.asVoid,
                          ),
                  ),
                ),
              ),
        });
        // An empty folder there would be lost, so the last deletion must not even be tried.
        const emptied: Array<string> = [];
        yield* Effect.flatten(retireAntigravityHostTempDirs(tempRoot)).pipe(
          Effect.provideService(FileSystem.FileSystem, swapping),
          Effect.provideService(RemoveEmptyDirectory, (target) => {
            emptied.push(target);
            return removeEmptyDirectory(target);
          }),
        );
        expect(removals).toBe(after);
        expect(emptied).toEqual([]);
        expect((yield* fs.readDirectory(retired)).toSorted()).toEqual([
          "a.dll",
          "b.dll",
          "google3",
        ]);
      }),
    );

    it.effect(
      "never empties a folder that takes the path between the last check and a deletion",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const outer = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-host-temp-gap-" });
          const tempRoot = path.join(outer, "temp");
          const at = DateTime.toDate(DateTime.makeUnsafe("2026-12-02T12:00:00.000Z"));
          const retired = yield* seedStaleDir(
            fs,
            path.join(tempRoot, "t3-antigravity-mei-retired-00000000-0000-4000-8000-000000000033"),
            markerSegments,
            at,
          );
          let swapped = false;
          const swapping = FileSystem.FileSystem.of({
            ...fs,
            remove: (target, options) =>
              Effect.suspend(() => {
                if (swapped) return fs.remove(target, options);
                swapped = true;
                return fs
                  .rename(retired, path.join(outer, "moved"))
                  .pipe(
                    Effect.andThen(
                      fs.makeDirectory(path.join(retired, "photos"), { recursive: true }),
                    ),
                    Effect.andThen(
                      fs.writeFileString(path.join(retired, "photos", "a.jpg"), "mine"),
                    ),
                    Effect.andThen(fs.remove(target, options)),
                  );
              }),
          });
          yield* Effect.flatten(retireAntigravityHostTempDirs(tempRoot)).pipe(
            Effect.provideService(FileSystem.FileSystem, swapping),
          );
          expect(swapped).toBe(true);
          expect(yield* fs.readFileString(path.join(retired, "photos", "a.jpg"))).toBe("mine");
        }),
    );

    it.effect.each([
      { arrives: "another folder takes the path", swaps: true },
      { arrives: "a file is added", swaps: false },
    ])(
      "keeps the contents and warns once when $arrives just before the last deletion",
      ({ swaps }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const outer = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-host-temp-last-" });
          const tempRoot = path.join(outer, "temp");
          const at = DateTime.toDate(DateTime.makeUnsafe("2026-12-02T12:00:00.000Z"));
          const retired = yield* seedStaleDir(
            fs,
            path.join(tempRoot, "t3-antigravity-mei-retired-00000000-0000-4000-8000-000000000034"),
            markerSegments,
            at,
          );
          const photo = path.join(retired, "a.jpg");
          let arrivals = 0;
          const warnings: Array<unknown> = [];
          const sweep = Effect.flatten(retireAntigravityHostTempDirs(tempRoot)).pipe(
            Effect.provideService(RemoveEmptyDirectory, (target) =>
              Effect.gen(function* () {
                arrivals += 1;
                if (swaps) {
                  yield* fs.rename(retired, path.join(outer, "moved"));
                  yield* fs.makeDirectory(retired);
                }
                yield* fs.writeFileString(photo, "mine");
              }).pipe(Effect.orDie, Effect.andThen(removeEmptyDirectory(target))),
            ),
            Effect.provide(
              Logger.layer([Logger.make((entry) => warnings.push(entry.message))], {
                mergeWithExisting: false,
              }),
            ),
          );

          expect(yield* sweep).toBe(false);
          expect(arrivals).toBe(1);
          expect(yield* fs.readFileString(photo)).toBe("mine");
          expect(warnings).toHaveLength(1);

          // Without the marker the folder is no longer ours, so later sweeps finish and stay quiet.
          expect(yield* sweep).toBe(true);
          expect(arrivals).toBe(1);
          expect(yield* fs.readFileString(photo)).toBe("mine");
          expect(warnings).toHaveLength(1);
        }),
    );

    it.effect("on Windows, keeps a folder whose attributes do not show a plain directory", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const now = DateTime.makeUnsafe("2026-12-02T12:00:00.000Z");
        yield* TestClock.setTime(DateTime.toEpochMillis(now));
        const oldAt = DateTime.toDate(DateTime.subtract(now, { hours: 2 }));
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-host-temp-attrs-" });
        for (const name of ["_MEI7001", "_MEI7002", "_MEI7003", "_MEI7004"]) {
          yield* seedStaleDir(fs, path.join(tempRoot, name), markerSegments, oldAt);
        }
        const attributes = new Map<string, number | null>([
          [path.join(tempRoot, "_MEI7001"), 0x410],
          [path.join(tempRoot, "_MEI7002"), null],
          [path.join(tempRoot, "_MEI7003", "google3"), 0x410],
        ]);
        const removeRetired = yield* retireAntigravityHostTempDirs(tempRoot).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(WindowsFileAttributes, (target) =>
            attributes.has(target) ? attributes.get(target)! : 0x10,
          ),
        );
        yield* removeRetired.pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(WindowsFileAttributes, () => 0x10),
        );
        expect((yield* fs.readDirectory(tempRoot)).toSorted()).toEqual([
          "_MEI7001",
          "_MEI7002",
          "_MEI7003",
        ]);
      }),
    );

    it.effect.runIf(HostProcess.Platform.defaultValue() === "win32")(
      "reads real Windows attributes without following a junction",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-attributes-" });
          const folder = path.join(root, "フォルダー");
          const junction = path.join(root, "junction");
          yield* fs.makeDirectory(folder);
          yield* makeJunction(folder, junction);
          const read = yield* WindowsFileAttributes;
          expect(isPlainWindowsDirectory(read(folder))).toBe(true);
          expect(isPlainWindowsDirectory(read(junction))).toBe(false);
          expect(read(path.join(root, "missing"))).toBeNull();
        }),
    );

    const renameFailure = (
      tag: "PermissionDenied" | "NotFound" | "Busy",
      oldPath: string,
    ): PlatformError.PlatformError =>
      PlatformError.systemError({
        _tag: tag,
        module: "FileSystem",
        method: "rename",
        pathOrDescriptor: oldPath,
        description: tag,
      });

    const sweepWithFailingRename = (tag: "PermissionDenied" | "NotFound" | "Busy") =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const now = DateTime.makeUnsafe("2026-12-02T12:00:00.000Z");
        yield* TestClock.setTime(DateTime.toEpochMillis(now));
        const oldAt = DateTime.toDate(DateTime.subtract(now, { hours: 2 }));
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-host-temp-rename-" });
        const failing = yield* seedStaleDir(
          fs,
          path.join(tempRoot, "_MEI9101"),
          markerSegments,
          oldAt,
        );
        const wrappedFs: FileSystem.FileSystem = {
          ...fs,
          rename: (oldPath, newPath) =>
            oldPath === failing
              ? Effect.fail(renameFailure(tag, oldPath))
              : fs.rename(oldPath, newPath),
        };
        const removeRetired = yield* retireAntigravityHostTempDirs(tempRoot).pipe(
          Effect.provideService(FileSystem.FileSystem, wrappedFs),
        );
        return yield* removeRetired;
      });

    it.effect("reports an unfinished sweep when retiring a folder fails unexpectedly", () =>
      Effect.gen(function* () {
        expect(yield* sweepWithFailingRename("PermissionDenied")).toBe(false);
      }),
    );

    it.effect("does not count a folder that is already gone as a failed sweep", () =>
      Effect.gen(function* () {
        expect(yield* sweepWithFailingRename("NotFound")).toBe(true);
      }),
    );

    it.effect("does not count an in-use folder as a failed sweep", () =>
      Effect.gen(function* () {
        expect(yield* sweepWithFailingRename("Busy")).toBe(true);
      }),
    );

    it.effect("does not fail startup when the host temp directory cannot be read", () =>
      Effect.gen(function* () {
        const fs = FileSystem.makeNoop({
          readDirectory: () =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "PermissionDenied",
                module: "FileSystem",
                method: "readDirectory",
                description: "EACCES",
              }),
            ),
        });

        const removeRetired = yield* retireAntigravityHostTempDirs("C:\\Temp").pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
        );
        yield* removeRetired;
      }),
    );
  },
);
