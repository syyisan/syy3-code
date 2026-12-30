// @effect-diagnostics nodeBuiltinImport:off - FileSystem cannot create a FIFO, and reads spy on native realpath.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, describe, expect } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { makeFakeWslHost } from "../testUtils/fakeWsl.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { FileAccessRights } from "./fileAccessRights.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { vi } from "vite-plus/test";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFSP>();
  return {
    ...actual,
    realpath: vi.fn(actual.realpath),
    readlink: vi.fn(actual.readlink),
    lstat: vi.fn(actual.lstat),
    open: vi.fn(actual.open),
    writeFile: vi.fn(actual.writeFile),
    rename: vi.fn(actual.rename),
    chmod: vi.fn(actual.chmod),
  };
});

const injectShortReads = Effect.fn("injectShortReads")(function* (target: string) {
  const native = yield* Effect.promise(() => vi.importActual<typeof NodeFSP>("node:fs/promises"));
  const open = vi.mocked(NodeFSP.open).mockImplementation(async (path, flags, mode) => {
    const handle = await native.open(path, flags, mode);
    if (path === target) {
      const read = handle.read.bind(handle);
      Object.defineProperty(handle, "read", {
        value: (buffer: Uint8Array, offset: number, length: number, position: number) =>
          read(buffer, offset, Math.min(length, 2), position),
      });
    }
    return handle;
  });
  yield* Effect.addFinalizer(() => Effect.sync(() => open.mockImplementation(native.open)));
});

/** Reads and sets POSIX access lists, for which `getfacl` and `setfacl` are often not installed. */
const linuxAccessLists = () => {
  const koffi = NodeModule.createRequire(import.meta.url)("koffi") as typeof import("koffi");
  const libc = koffi.load(null);
  const get = libc.func("intptr_t lgetxattr(const char *, const char *, void *, size_t)");
  const set = libc.func("int lsetxattr(const char *, const char *, const void *, size_t, int)");
  return {
    get: (target: string) => {
      const value = Buffer.alloc(1024);
      const length: number = get(target, "system.posix_acl_access", value, value.length);
      return value.subarray(0, Math.max(0, length)).toString("hex");
    },
    /** Owner rw, one more user r, group r, others nothing. */
    set: (target: string, kind: "access" | "default") => {
      const value = Buffer.alloc(4 + 5 * 8);
      value.writeUInt32LE(2);
      [
        [0x01, 6, 0xffffffff],
        [0x02, 4, 12345],
        [0x04, 4, 0xffffffff],
        [0x10, 4, 0xffffffff],
        [0x20, 0, 0xffffffff],
      ].forEach(([tag, rights, id], index) => {
        value.writeUInt16LE(tag!, 4 + index * 8);
        value.writeUInt16LE(rights!, 6 + index * 8);
        value.writeUInt32LE(id!, 8 + index * 8);
      });
      expect(set(target, `system.posix_acl_${kind}`, value, value.length, 0)).toBe(0);
    },
  };
};

const whitespaceFilePaths =
  HostProcess.Platform.defaultValue() === "win32"
    ? [" report.txt"]
    : [" report.txt", "report.txt ", "\treport.txt\t", " "];

const UNKNOWN_WORKSPACE_PREFIX = "t3code-unknown-workspace-";
const layerKnownWorkspacesTest = Layer.mock(KnownWorkspaces.KnownWorkspaces)({
  assertContains: (cwd) =>
    cwd.includes(UNKNOWN_WORKSPACE_PREFIX)
      ? Effect.fail(new KnownWorkspaces.UnknownWorkspaceError({ cwd }))
      : Effect.void,
});

const layerProject = WorkspaceFileSystem.layer.pipe(
  Layer.provide(layerKnownWorkspacesTest),
  Layer.provide(WorkspacePaths.layer),
  Layer.provide(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
);

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(layerProject),
  Layer.provideMerge(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer))),
  Layer.provideMerge(
    ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-workspace-files-test-",
    }),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const makeTempDir = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({
    prefix: "t3code-workspace-files-",
  });
});

const writeTextFile = Effect.fn("writeTextFile")(function* (
  cwd: string,
  relativePath: string,
  contents = "",
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const absolutePath = path.join(cwd, relativePath);
  yield* fileSystem
    .makeDirectory(path.dirname(absolutePath), { recursive: true })
    .pipe(Effect.orDie);
  yield* fileSystem.writeFileString(absolutePath, contents).pipe(Effect.orDie);
});

const makeWslHost = Effect.gen(function* () {
  const { mountRoot, underWsl } = yield* makeFakeWslHost;
  const service = yield* underWsl(
    WorkspaceFileSystem.make.pipe(Effect.provide(layerKnownWorkspacesTest)),
  );
  return { mountRoot, service, underWsl };
});

it.layer(layerTest, { excludeTestServices: true })("WorkspaceFileSystemLive", (it) => {
  describe("getMetadata", () => {
    it.effect(
      "reports actual kinds for extensionless files, dotfiles, and dotted directories",
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "custom-name", "hello");
          yield* writeTextFile(cwd, ".npmrc", "registry=test");
          yield* fs.makeDirectory(path.join(cwd, "folder.ts"));
          const file = path.join(cwd, "custom-name");
          const result = yield* service.getMetadata({
            paths: [
              file,
              path.join(cwd, ".npmrc"),
              path.join(cwd, "folder.ts"),
              file,
              path.join(cwd, "missing"),
              "relative-path",
            ],
          });
          expect(result.entries).toEqual([
            { kind: "file", byteLength: 5 },
            { kind: "file", byteLength: 13 },
            { kind: "directory" },
            { kind: "file", byteLength: 5 },
            null,
            null,
          ]);
        }),
    );

    it.effect("detects an extensionless script and image without returning their contents", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const script = "#!/usr/bin/env python3\nprint('hello')\n";
        yield* writeTextFile(cwd, "run", script);
        const image = path.join(cwd, "image");
        yield* fs.writeFile(
          image,
          new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        );
        const archive = path.join(cwd, "archive");
        const emptyZip = new Uint8Array(22);
        emptyZip.set([0x50, 0x4b, 0x05, 0x06]);
        yield* fs.writeFile(archive, emptyZip);
        expect(
          (yield* service.getMetadata({ paths: [path.join(cwd, "run"), image, archive] })).entries,
        ).toEqual([
          { kind: "file", byteLength: script.length, mimeType: "text/x-python" },
          { kind: "file", byteLength: 8, mimeType: "image/png" },
          { kind: "file", byteLength: 22, mimeType: "application/zip" },
        ]);
      }),
    );

    it.effect("classifies extensionless dash, ash and Korn shell scripts", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const typeOf = (shebang: string) =>
          Effect.gen(function* () {
            yield* writeTextFile(cwd, "script", `${shebang}\nexit 0\n`);
            const { entries } = yield* service.getMetadata({ paths: [path.join(cwd, "script")] });
            return entries[0]?.mimeType;
          });
        for (const shebang of [
          "#!/bin/dash",
          "#!/bin/dash\r",
          "#!/bin/ash -e",
          "#!/usr/bin/env ksh93",
          "#!/bin/mksh",
        ]) {
          expect(yield* typeOf(shebang), shebang).toBe("text/x-shellscript");
        }
        expect(yield* typeOf("#!/usr/bin/run-dash")).toBeUndefined();
        expect(yield* typeOf("#!/opt/dash/bin/tool")).toBeUndefined();
      }),
    );

    // A file chip for `file://attacker.test/s/a.ts` in an agent's message sent
    // the Windows user's NTLM credentials to attacker.test as it rendered.
    it.effect("never stats a network path", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const statted: Array<string> = [];
        const service = yield* WorkspaceFileSystem.make.pipe(
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...fs,
              stat: (requestedPath) => {
                statted.push(requestedPath);
                return fs.stat(requestedPath);
              },
            }),
          ),
          Effect.provide(layerKnownWorkspacesTest),
        );
        const paths = [
          "\\\\attacker.test\\s\\a.ts",
          "//attacker.test/s/a.ts",
          "/\\attacker.test\\s",
        ];
        expect((yield* service.getMetadata({ paths })).entries).toEqual([null, null, null]);
        expect(statted).toEqual([]);
      }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "reports a Windows drive path under WSL as the file it maps to",
      () =>
        Effect.gen(function* () {
          const { mountRoot, service, underWsl } = yield* makeWslHost;
          yield* writeTextFile(mountRoot, "c/Users/me/Documents/notes.md", "# Notes\n");

          const { entries } = yield* underWsl(
            service.getMetadata({
              paths: [
                "C:\\Users\\me\\Documents\\notes.md",
                "C:/Users/me/Documents/notes.md",
                "C:/Users/me/Documents/notes\u0000.md",
              ],
            }),
          );

          expect(entries).toEqual([
            { kind: "file", byteLength: 8 },
            { kind: "file", byteLength: 8 },
            null,
          ]);
        }),
    );
  });

  describe("readFile", () => {
    it.effect("reads UTF-8 files relative to the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/index.ts", "export const answer = 42;\n");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: "src/index.ts",
        });

        expect(result).toEqual({
          relativePath: "src/index.ts",
          contents: "export const answer = 42;\n",
          byteLength: 26,
          truncated: false,
        });

        const bomContents = "\uFEFFexport const answer = 42;\n";
        yield* writeTextFile(cwd, "bom.ts", bomContents);
        const bomRead = yield* workspaceFileSystem.readFile({ cwd, relativePath: "bom.ts" });
        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "bom.ts",
          contents: bomRead.contents.replace("42", "43"),
        });
        const fs = yield* FileSystem.FileSystem;
        const saved = yield* fs.readFile(`${cwd}/bom.ts`);
        expect([...saved]).toEqual([...new TextEncoder().encode(bomContents.replace("42", "43"))]);

        yield* writeTextFile(cwd, "report.txt", "ordinary file");
        for (const relativePath of whitespaceFilePaths) {
          yield* writeTextFile(cwd, relativePath, "whitespace file");
          const read = yield* workspaceFileSystem.readFile({ cwd, relativePath });
          expect(read.contents).toBe("whitespace file");
          expect(read.relativePath).toBe(relativePath);
        }
      }),
    );

    it.effect("reports an optional file as absent when the workspace root was removed", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = path.join(yield* makeTempDir, "removed-worktree");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: "t3.json",
          allowMissing: true,
        });
        expect(result).toEqual({
          relativePath: "t3.json",
          contents: "",
          byteLength: 0,
          truncated: false,
          exists: false,
        });

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "t3.json" })
          .pipe(Effect.flip);
        expect(error).toMatchObject({ operation: "realpath-workspace-root" });
      }),
    );

    it.effect("finishes short reads before decoding UTF-8 text", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* makeTempDir;
        const contents = "A café 🐈\n";
        yield* writeTextFile(cwd, "short.txt", contents);
        const target = yield* fs.realPath(`${cwd}/short.txt`);
        yield* injectShortReads(target);
        expect(yield* files.readFile({ cwd, relativePath: "short.txt" })).toEqual({
          relativePath: "short.txt",
          contents,
          byteLength: Buffer.byteLength(contents),
          truncated: false,
        });
      }),
    );

    it.effect("rejects binary bytes delivered after an initial short read", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "short.txt", "ab\0cd");
        const target = yield* fs.realPath(`${cwd}/short.txt`);
        yield* injectShortReads(target);
        const error = yield* files.readFile({ cwd, relativePath: "short.txt" }).pipe(Effect.flip);
        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceBinaryFileError);
      }),
    );

    it.effect("gives up on a read that never returns and still reads other files", () =>
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "evicted.txt", "in the cloud");
        yield* writeTextFile(cwd, "local.txt", "here");
        const target = yield* fs.realPath(`${cwd}/evicted.txt`);
        const native = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        const opening = Promise.withResolvers<void>();
        const arrived = Promise.withResolvers<void>();
        const open = vi.mocked(NodeFSP.open).mockImplementation(async (path, flags, mode) => {
          if (path === target) {
            opening.resolve();
            await arrived.promise;
          }
          return native.open(path, flags, mode);
        });
        // The layer is shared, so the abandoned read must give its lane back.
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            arrived.resolve();
            open.mockImplementation(native.open);
          }),
        );

        const stalled = yield* files
          .readFile({ cwd, relativePath: "evicted.txt" })
          .pipe(Effect.flip, Effect.forkChild);
        yield* Effect.promise(() => opening.promise);
        const local = yield* files.readFile({ cwd, relativePath: "local.txt" });
        expect(local.contents).toBe("here");
        yield* TestClock.adjust("10 seconds");
        expect(yield* Fiber.join(stalled)).toMatchObject({
          _tag: "WorkspaceFileSystemOperationError",
          operation: "read",
        });
      }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect("reads host files outside the workspace root by absolute path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        yield* writeTextFile(outsideDir, "cleanup-report.md", "# Report\n");
        const absolutePath = path.join(outsideDir, "cleanup-report.md");

        const result = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: absolutePath,
        });

        expect(result).toEqual({
          relativePath: absolutePath,
          contents: "# Report\n",
          byteLength: 9,
          truncated: false,
        });

        for (const relativePath of whitespaceFilePaths) {
          yield* writeTextFile(outsideDir, relativePath, "whitespace file");
          const requestedPath = path.join(outsideDir, relativePath);
          const read = yield* workspaceFileSystem.readFile({ cwd, relativePath: requestedPath });
          expect(read.contents).toBe("whitespace file");
          expect(read.relativePath).toBe(requestedPath);
        }
      }),
    );

    it.effect("reads files whose native realpath fails, as on rclone WinFsp drives", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        yield* writeTextFile(cwd, "notes.md", "# Notes\n");
        yield* writeTextFile(outsideDir, "report.md", "# Report\n");
        const native = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        const realpath = vi
          .mocked(NodeFSP.realpath)
          .mockClear()
          .mockRejectedValue(
            Object.assign(new Error("UNKNOWN: unknown error, realpath"), { code: "UNKNOWN" }),
          );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => realpath.mockImplementation(native.realpath)),
        );

        const relative = yield* workspaceFileSystem.readFile({ cwd, relativePath: "notes.md" });
        const absolute = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: path.join(outsideDir, "report.md"),
        });

        expect(relative.contents).toBe("# Notes\n");
        expect(absolute.contents).toBe("# Report\n");
        expect(realpath).toHaveBeenCalled();
      }),
    );

    it.effect.each(["~/.claude/CLAUDE.md", "~\\.claude/CLAUDE.md"])(
      "reads %s from the server home outside the workspace",
      (relativePath) =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const cwd = yield* makeTempDir;
          const home = yield* makeTempDir;
          yield* writeTextFile(home, ".claude/CLAUDE.md", "# Notes\n");
          yield* writeTextFile(cwd, "~/.claude/CLAUDE.md", "Workspace decoy\n");

          const result = yield* workspaceFileSystem
            .readFile({ cwd, relativePath })
            .pipe(Effect.provideService(HostProcess.HomeDirectory, home));

          expect(result).toEqual({
            relativePath,
            contents: "# Notes\n",
            byteLength: 8,
            truncated: false,
          });
        }),
    );

    it.effect("does not read server state files", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(config.secretsDir, "example.bin", "example\n");
        yield* writeTextFile(config.stateDir, "statev2.sqlite", "example\n");

        for (const input of [
          { cwd, relativePath: path.join(config.secretsDir, "example.bin") },
          { cwd: config.stateDir, relativePath: "statev2.sqlite" },
        ]) {
          const error = yield* workspaceFileSystem.readFile(input).pipe(Effect.flip);
          expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
        }
        const metadata = yield* workspaceFileSystem.getMetadata({
          paths: [
            path.join(config.secretsDir, "example.bin"),
            path.join(config.stateDir, "statev2.sqlite"),
            config.stateDir,
          ],
        });
        expect(metadata.entries).toEqual([null, null, { kind: "directory" }]);
      }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "rejects a FIFO without blocking on open",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          const fifoPath = path.join(outsideDir, "pipe");
          yield* Effect.promise(
            () =>
              new Promise<void>((resolve, reject) =>
                NodeChildProcess.execFile("mkfifo", [fifoPath], (error) =>
                  error ? reject(error) : resolve(),
                ),
              ),
          );

          const error = yield* workspaceFileSystem
            .readFile({ cwd, relativePath: fifoPath })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspacePathNotFileError);
          expect((yield* workspaceFileSystem.getMetadata({ paths: [fifoPath] })).entries).toEqual([
            { kind: "other" },
          ]);
        }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "reads a Windows drive path under WSL from where wslpath mounts it",
      () =>
        Effect.gen(function* () {
          const { mountRoot, service, underWsl } = yield* makeWslHost;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(mountRoot, "c/Users/me/Documents/notes.md", "# Notes\n");

          for (const relativePath of [
            "C:\\Users\\me\\Documents\\notes.md",
            "C:/Users/me/Documents/notes.md",
          ]) {
            const result = yield* underWsl(service.readFile({ cwd, relativePath }));
            expect(result).toMatchObject({ contents: "# Notes\n", truncated: false });
          }
        }),
    );

    // Agents on Windows copy paths from Git Bash, which prints `C:\x` as `/c/x`.
    it.effect.runIf(HostProcess.Platform.defaultValue() === "win32")(
      "reads a Git Bash drive path on Windows",
      () =>
        Effect.gen(function* () {
          const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const filePath = path.join(yield* fs.realPath(yield* makeTempDir), "notes.md");
          yield* fs.writeFileString(filePath, "# Notes\n");
          const gitBashPath = `/${filePath[0]!.toLowerCase()}${filePath.slice(2).replaceAll("\\", "/")}`;

          expect((yield* service.getMetadata({ paths: [gitBashPath] })).entries).toEqual([
            { kind: "file", byteLength: 8 },
          ]);
          const result = yield* service.readFile({ cwd, relativePath: gitBashPath });
          expect(result).toMatchObject({ contents: "# Notes\n", truncated: false });
        }),
    );

    it.effect("refuses a network path outside the workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;

        const error = yield* workspaceFileSystem
          .readFile({ cwd: "//nas.test/share/project", relativePath: "//attacker.test/s/a.md" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
      }),
    );

    // This resolves inside the project, but Windows reads `\\?\` paths as
    // written, so realpath on the raw string signed in to attacker.test.
    it.effect("reads the network path it checked", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.make.pipe(
          Effect.provide(Layer.merge(layerKnownWorkspacesTest, NodePath.layerWin32)),
        );
        // Rejects without touching the filesystem, so a Windows runner never looks the share up.
        const missing = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        const lstat = vi.mocked(NodeFSP.lstat);
        const native = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        lstat.mockImplementation((async (target: string) => {
          if (target.startsWith("\\\\")) throw missing;
          return native.lstat(target);
        }) as typeof NodeFSP.lstat);
        yield* Effect.addFinalizer(() => Effect.sync(() => lstat.mockImplementation(native.lstat)));
        const realpath = vi
          .mocked(NodeFSP.realpath)
          .mockClear()
          .mockRejectedValueOnce(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));

        yield* workspaceFileSystem
          .readFile({
            cwd: "\\\\?\\UNC\\nas.test\\share\\project",
            relativePath: "\\\\?\\UNC\\attacker.test\\s\\..\\..\\nas.test\\share\\project\\a.md",
          })
          .pipe(Effect.exit);

        expect(realpath.mock.calls.map(([target]) => target)).toEqual([
          "\\\\?\\UNC\\nas.test\\share\\project\\a.md",
        ]);
      }),
    );

    // Resolving `..` before realpath would read beside the link instead of its target.
    // Windows collapses `..` before the filesystem sees a path, so it has no such reads.
    it.effect.skipIf(!symlinksSupported || HostProcess.Platform.defaultValue() === "win32")(
      "reads `..` after a link from the link's target",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeTempDir;
          yield* writeTextFile(root, "target/parent.md", "beside the target\n");
          yield* writeTextFile(root, "parent.md", "beside the link\n");
          yield* fs.makeDirectory(path.join(root, "target", "child"));
          yield* fs.symlink(path.join(root, "target", "child"), path.join(root, "link"));

          const result = yield* workspaceFileSystem.readFile({
            cwd: root,
            relativePath: `${root}/link/../parent.md`,
          });

          expect(result.contents).toBe("beside the target\n");
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "reads through symlinks that resolve outside the workspace root as read-only",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          yield* writeTextFile(outsideDir, "specs/design.md", "outside\n");
          yield* writeTextFile(cwd, "inside.md", "inside\n");
          yield* fileSystem.symlink(outsideDir, path.join(cwd, "_files"));

          const result = yield* workspaceFileSystem.readFile({
            cwd,
            relativePath: "_files/specs/design.md",
          });
          expect(result).toMatchObject({
            relativePath: "_files/specs/design.md",
            contents: "outside\n",
            readOnly: true,
          });

          const inside = yield* workspaceFileSystem.readFile({ cwd, relativePath: "inside.md" });
          expect(inside.readOnly).toBeUndefined();

          const missing = yield* workspaceFileSystem.readFile({
            cwd,
            relativePath: "_files/missing/t3.json",
            allowMissing: true,
          });
          expect(missing.exists).toBe(false);
        }),
    );

    // Windows signs in to a share's host with the user's NTLM credentials on first
    // touch, so a link onto one is refused before anything follows it.
    it.effect.skipIf(!symlinksSupported)(
      "refuses a link onto a network share before following it on Windows",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          yield* writeTextFile(outsideDir, "notes.md", "outside\n");
          for (const link of [path.join(cwd, "share-link"), path.join(outsideDir, "share-link")]) {
            yield* Effect.promise(() => NodeFSP.symlink("\\\\attacker.test\\share", link, "dir"));
            yield* Effect.addFinalizer(() => Effect.promise(() => NodeFSP.unlink(link)));
          }
          yield* fileSystem.symlink(outsideDir, path.join(cwd, "local-link"));

          const native = yield* Effect.promise(() =>
            vi.importActual<typeof NodeFSP>("node:fs/promises"),
          );
          const followed: Array<string> = [];
          // Fails in place of the real call, so no test run looks the share up.
          const realpath = vi.mocked(NodeFSP.realpath).mockImplementation((async (
            target: string,
          ) => {
            if (!target.includes("share-link")) return native.realpath(target);
            followed.push(target);
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          }) as typeof NodeFSP.realpath);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => realpath.mockImplementation(native.realpath)),
          );
          const readOnWindows = (relativePath: string, allowMissing = false) =>
            workspaceFileSystem
              .readFile({ cwd, relativePath, allowMissing })
              .pipe(Effect.provideService(HostProcess.Platform, "win32"));

          for (const relativePath of ["share-link/notes.md", "local-link/share-link/notes.md"]) {
            for (const allowMissing of [false, true]) {
              const error = yield* readOnWindows(relativePath, allowMissing).pipe(Effect.flip);
              expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
            }
          }
          expect(followed).toEqual([]);

          // A link that stays on this machine still reads.
          expect(yield* readOnWindows("local-link/notes.md")).toMatchObject({
            contents: "outside\n",
            readOnly: true,
          });
        }),
    );

    // Elsewhere `//tmp/x` opens `/tmp/x` while reading as a share, so a real link stands in for one.
    it.effect.skipIf(!symlinksSupported || HostProcess.Platform.defaultValue() === "win32")(
      "follows a relative link from where a linked workspace really is",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const repository = yield* makeTempDir;
          const share = yield* makeTempDir;
          const cwd = path.join(yield* makeTempDir, "linked");
          yield* writeTextFile(share, "t3.json", "from the share\n");
          yield* writeTextFile(repository, "packages/app/notes.md", "inside\n");
          yield* writeTextFile(repository, "packages/shared.md", "beside\n");
          const app = path.join(repository, "packages", "app");
          yield* fs.symlink(app, cwd);
          yield* fs.symlink(`/${share}`, path.join(repository, "packages", "brand"));
          yield* fs.symlink("../brand/t3.json", path.join(app, "t3.json"));
          yield* fs.symlink("../shared.md", path.join(app, "shared.md"));
          yield* fs.symlink(path.join(cwd, "notes.md"), path.join(app, "named.md"));
          const read = (relativePath: string) =>
            workspaceFileSystem
              .readFile({ cwd, relativePath, allowMissing: true })
              .pipe(Effect.provideService(HostProcess.Platform, "win32"));

          expect(yield* read("t3.json").pipe(Effect.flip)).toBeInstanceOf(
            WorkspaceFileSystem.WorkspaceFilePathEscapeError,
          );
          expect((yield* read("shared.md")).contents).toBe("beside\n");
          expect((yield* read("named.md")).contents).toBe("inside\n");
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "refuses a Windows network share link before absolute reads, metadata, and writes follow it",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const link = path.join(cwd, "share-link");
          const target = path.join(link, "notes.md");
          const destination = yield* makeTempDir;
          yield* fs.symlink(destination, link);

          const native = yield* Effect.promise(() =>
            vi.importActual<typeof NodeFSP>("node:fs/promises"),
          );
          // Model a UNC destination without creating any link that could reach the network.
          const readlink = vi
            .mocked(NodeFSP.readlink)
            .mockImplementation((async (candidate: string) =>
              candidate === link
                ? "\\\\attacker.test\\share"
                : native.readlink(candidate)) as typeof NodeFSP.readlink);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => readlink.mockImplementation(native.readlink)),
          );
          const followingCalls: Array<string> = [];
          const realpath = vi.mocked(NodeFSP.realpath).mockImplementation((async (
            candidate: string,
          ) => {
            if (!candidate.includes("share-link")) return native.realpath(candidate);
            followingCalls.push("realpath");
            throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
          }) as typeof NodeFSP.realpath);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => realpath.mockImplementation(native.realpath)),
          );

          const service = yield* WorkspaceFileSystem.make.pipe(
            Effect.provideService(
              FileSystem.FileSystem,
              FileSystem.FileSystem.of({
                ...fs,
                stat: (candidate) => {
                  if (candidate.includes("share-link")) {
                    followingCalls.push("stat");
                    return fs.stat(path.join(cwd, "missing"));
                  }
                  return fs.stat(candidate);
                },
              }),
            ),
            Effect.provide(layerKnownWorkspacesTest),
          );
          const read = yield* service.readFile({ cwd, relativePath: target }).pipe(Effect.flip);
          const metadata = yield* service.getMetadata({ paths: [target] });
          const write = yield* service
            .writeFile({ cwd, relativePath: "share-link/notes.md", contents: "hello" })
            .pipe(Effect.flip);

          expect(followingCalls).toEqual([]);
          expect(read).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
          expect(metadata.entries).toEqual([null]);
          expect(write).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
        }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
    );

    it.effect("drops a multibyte character split by the read limit", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const limit = 1024 * 1024;
        const euro = new TextEncoder().encode("€");
        const bytes = new Uint8Array(limit - 1 + euro.length).fill(0x61);
        bytes.set(euro, limit - 1);
        yield* fileSystem.writeFile(path.join(cwd, "large.txt"), bytes);

        const result = yield* workspaceFileSystem.readFile({ cwd, relativePath: "large.txt" });

        expect(result.truncated).toBe(true);
        expect(result.byteLength).toBe(bytes.length);
        expect(result.contents).toBe("a".repeat(limit - 1));
      }),
    );

    it.effect.each([
      { name: "a NUL byte", bytes: [0x61, 0, 0x62] },
      { name: "invalid UTF-8", bytes: [0x63, 0x61, 0x66, 0xe9] },
    ])("rejects files with $name as text and copies them as base64", ({ bytes }) =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const absolutePath = path.join(cwd, "asset.bin");
        yield* fileSystem.writeFile(absolutePath, Uint8Array.from(bytes));

        const error = yield* workspaceFileSystem
          .readFile({ cwd, relativePath: "asset.bin" })
          .pipe(Effect.flip);
        const resolvedPath = yield* fileSystem.realPath(absolutePath);

        expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceBinaryFileError);
        expect(error).toMatchObject({
          workspaceRoot: cwd,
          relativePath: "asset.bin",
          resolvedPath,
        });
        expect("cause" in error).toBe(false);
        expect("contents" in error).toBe(false);

        const { contents } = yield* workspaceFileSystem.readFile({
          cwd,
          relativePath: "asset.bin",
          encoding: "base64",
        });
        yield* writeTextFile(cwd, "copy.bin", "\uFEFFold");
        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "copy.bin",
          contents,
          encoding: "base64",
        });
        const copy = yield* fileSystem.readFile(path.join(cwd, "copy.bin"));
        expect(Array.from(copy)).toEqual(bytes);
      }),
    );
  });

  describe("writeFile", () => {
    it.effect("rejects writes outside a known workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem.makeTempDirectoryScoped({
          prefix: UNKNOWN_WORKSPACE_PREFIX,
        });

        const error = yield* workspaceFileSystem
          .writeFile({ cwd, relativePath: "plan.md", contents: "# nope\n" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(KnownWorkspaces.UnknownWorkspaceError);
        expect(yield* fileSystem.readDirectory(cwd)).toEqual([]);
      }),
    );

    it.effect("rejects writes by absolute path", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const outsideDir = yield* makeTempDir;
        const absolutePath = path.join(outsideDir, "cleanup-report.md");

        const error = yield* workspaceFileSystem
          .writeFile({ cwd, relativePath: absolutePath, contents: "# Edited\n" })
          .pipe(Effect.flip);

        expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
      }),
    );

    it.effect("invalidates workspace entry search cache after writes", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/existing.ts", "export {};\n");

        const beforeWrite = yield* workspaceEntries.list({ cwd });
        expect(beforeWrite.entries.some((entry) => entry.path === "plans/effect-rpc.md")).toBe(
          false,
        );

        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "plans/effect-rpc.md",
          contents: "# Plan\n",
        });

        const afterWrite = yield* workspaceEntries.list({ cwd });
        expect(afterWrite.entries).toEqual(
          expect.arrayContaining([expect.objectContaining({ path: "plans/effect-rpc.md" })]),
        );
        expect(afterWrite.truncated).toBe(false);
      }),
    );

    it.effect("saves over an existing file without rescanning the workspace", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "src/main.ts", "export {};\n");

        yield* workspaceFileSystem.writeFile({
          cwd,
          relativePath: "src/main.ts",
          contents: "export const edited = true;\n",
        });

        expect(yield* fileSystem.readFileString(path.join(cwd, "src/main.ts"))).toBe(
          "export const edited = true;\n",
        );

        yield* writeTextFile(cwd, "report.txt", "ordinary file");
        for (const relativePath of whitespaceFilePaths) {
          yield* writeTextFile(cwd, relativePath, "whitespace file");
          const written = yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath,
            contents: "edited",
          });
          expect(yield* fileSystem.readFileString(path.join(cwd, "report.txt"))).toBe(
            "ordinary file",
          );
          expect(yield* fileSystem.readFileString(path.join(cwd, relativePath))).toBe("edited");
          expect(written.relativePath).toBe(relativePath);
        }
      }).pipe(
        Effect.provide(
          Layer.fresh(WorkspaceFileSystem.layer).pipe(
            Layer.provide(layerKnownWorkspacesTest),
            Layer.provide(WorkspacePaths.layer),
            Layer.provide(
              Layer.mock(WorkspaceEntries.WorkspaceEntries)({
                refresh: () => Effect.die("An overwrite rescanned the workspace."),
              }),
            ),
          ),
        ),
      ),
    );

    it.effect("replaces only the text that a save was made from", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const file = path.join(cwd, "notes.md");
        const save = (contents: string, madeFrom: string, relativePath = "notes.md") =>
          workspaceFileSystem.writeFile({
            cwd,
            relativePath,
            contents,
            ifRevisions: [fileContentRevision(madeFrom)],
          });

        yield* writeTextFile(cwd, "notes.md", "\uFEFFone\n");
        const read = yield* workspaceFileSystem.readFile({ cwd, relativePath: "notes.md" });
        yield* save("two\n", read.contents);
        expect(yield* fileSystem.readFileString(file)).toBe("two\n");

        yield* writeTextFile(cwd, "notes.md", "from an agent\n");
        const changed = yield* Effect.flip(save("three\n", "two\n"));
        expect(changed._tag).toBe("WorkspaceFileChangedError");
        expect(yield* fileSystem.readFileString(file)).toBe("from an agent\n");

        // Somebody else, or a save whose answer got lost, already wrote this text.
        yield* save("from an agent\n", "two\n");

        // Two clients save at once, both from the text on disk.
        const saves = yield* Effect.forEach(
          ["a\n", "b\n"],
          (contents) => Effect.exit(save(contents, "from an agent\n")),
          { concurrency: "unbounded" },
        );
        expect(saves.filter(Exit.isSuccess)).toHaveLength(1);
        expect(yield* fileSystem.readFileString(file)).toBe(
          Exit.isSuccess(saves[0]!) ? "a\n" : "b\n",
        );

        // The same through two hard links, which are one file under two paths.
        yield* writeTextFile(cwd, "notes.md", "shared\n");
        yield* fileSystem.link(file, path.join(cwd, "linked.md"));
        const linkedSaves = yield* Effect.all(
          [Effect.exit(save("a\n", "shared\n")), Effect.exit(save("b\n", "shared\n", "linked.md"))],
          { concurrency: "unbounded" },
        );
        expect(linkedSaves.filter(Exit.isSuccess)).toHaveLength(1);
        expect(yield* fileSystem.readFileString(file)).toBe(
          Exit.isSuccess(linkedSaves[0]) ? "a\n" : "b\n",
        );

        // The editor opens at most 1 MiB, but a file can grow over that while somebody types.
        const large = "x".repeat(1024 * 1024 + 1);
        yield* writeTextFile(cwd, "notes.md", large);
        yield* save(`${large}y`, large);
        expect(yield* fileSystem.readFileString(file)).toBe(`${large}y`);

        // A deleted file reads as empty, which is not the same as an empty file.
        yield* fileSystem.remove(file);
        const deleted = yield* Effect.flip(save("three\n", ""));
        expect(deleted._tag).toBe("WorkspaceFileChangedError");
        expect(yield* fileSystem.exists(file)).toBe(false);
      }),
    );

    it.effect.each([
      { name: "line endings", disk: Buffer.from("one\r\n") },
      { name: "encoding", disk: Buffer.from([0x6f, 0x6e, 0xe9, 0x0a]) },
      { name: "size", disk: Buffer.alloc(8 * 1024 * 1024 + 1, "x") },
    ])("keeps a file whose $name changed after it was opened", ({ disk }) =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const file = path.join(cwd, "notes.md");
        yield* Effect.promise(() => NodeFSP.writeFile(file, disk));

        const error = yield* Effect.flip(
          workspaceFileSystem.writeFile({
            cwd,
            relativePath: "notes.md",
            contents: "mine\n",
            ifRevisions: [fileContentRevision("one\n")],
          }),
        );

        expect(error._tag).toBe("WorkspaceFileChangedError");
        expect(disk.equals(yield* Effect.promise(() => NodeFSP.readFile(file)))).toBe(true);
      }),
    );

    it.effect("keeps a change that lands between the comparison and the write", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const file = path.join(cwd, "notes.md");
        yield* writeTextFile(cwd, "notes.md", "one\n");
        const native = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        const writeFile = vi
          .mocked(NodeFSP.writeFile)
          .mockImplementationOnce(async (target, contents, options) => {
            await native.writeFile(file, "from an agent\n");
            await native.writeFile(target, contents, options);
          });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => writeFile.mockImplementation(native.writeFile)),
        );

        const error = yield* Effect.flip(
          workspaceFileSystem.writeFile({
            cwd,
            relativePath: "notes.md",
            contents: "mine\n",
            ifRevisions: [fileContentRevision("one\n")],
          }),
        );

        expect(error._tag).toBe("WorkspaceFileChangedError");
        expect(yield* Effect.promise(() => native.readFile(file, "utf8"))).toBe("from an agent\n");
        expect(yield* Effect.promise(() => native.readdir(cwd))).toEqual(["notes.md"]);
      }),
    );

    it.effect.each([
      { during: "only the change time moves", other: null, saved: true },
      { during: "a program writes text of the same length", other: "two\n", saved: false },
    ])("on Windows, saves only when nobody wrote the file: $during", ({ other, saved }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const file = path.join(cwd, "notes.md");
        yield* writeTextFile(cwd, "notes.md", "one\n");
        const native = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        vi.mocked(NodeFSP.writeFile).mockImplementationOnce(async (target, contents, options) => {
          const before = await native.lstat(file, { bigint: true });
          while ((await native.lstat(file, { bigint: true })).ctimeNs === before.ctimeNs) {
            await native.chmod(file, 0o444);
            await native.chmod(file, 0o644);
          }
          if (other !== null) await native.writeFile(file, other);
          await native.writeFile(target, contents, options);
        });

        const exit = yield* Effect.exit(saveOverOne(cwd));

        expect(Exit.isSuccess(exit)).toBe(saved);
        expect(yield* Effect.promise(() => native.readFile(file, "utf8"))).toBe(
          saved ? "mine\n" : other,
        );
      }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
    );

    it.effect("keeps the file whole when a write stops halfway", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "notes.md", "one\n");
        const native = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        vi.mocked(NodeFSP.writeFile).mockImplementationOnce(async (target, _contents, options) => {
          await native.writeFile(target, "tw", options);
          throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
        });

        const error = yield* Effect.flip(
          workspaceFileSystem.writeFile({ cwd, relativePath: "notes.md", contents: "two\n" }),
        );

        expect(error).toMatchObject({
          operation: "write-file",
          noSpace: true,
          message: "Not enough disk space to save 'notes.md'.",
        });
        expect(
          yield* Effect.promise(() => native.readFile(path.join(cwd, "notes.md"), "utf8")),
        ).toBe("one\n");
        expect(yield* Effect.promise(() => native.readdir(cwd))).toEqual(["notes.md"]);
      }),
    );

    const saveOverOne = Effect.fn("saveOverOne")(function* (cwd: string) {
      const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      return yield* workspaceFileSystem.writeFile({
        cwd,
        relativePath: "notes.md",
        contents: "mine\n",
        ifRevisions: [fileContentRevision("one\n")],
      });
    });
    const failWith = (code: string) => Object.assign(new Error(code), { code });

    it.effect.each([
      { step: "chmod", code: "ENOTSUP" },
      { step: "chmod", code: "ENOSYS" },
      { step: "writeFile", code: "EINVAL" },
      { step: "rename", code: "EOPNOTSUPP" },
    ] as const)("saves where the file system refuses $step with $code", ({ step, code }) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "notes.md", "one\n");
        const native = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        if (step === "writeFile") {
          // The text arrives, and the flush after it is what fails.
          vi.mocked(NodeFSP.writeFile).mockImplementationOnce(async (target, contents, options) => {
            await native.writeFile(target, contents, options);
            throw failWith(code);
          });
        } else {
          vi.mocked(NodeFSP[step]).mockRejectedValueOnce(failWith(code));
        }

        yield* saveOverOne(cwd);

        expect(
          yield* Effect.promise(() => native.readFile(path.join(cwd, "notes.md"), "utf8")),
        ).toBe("mine\n");
        expect(yield* Effect.promise(() => native.readdir(cwd))).toEqual(["notes.md"]);
      }),
    );

    it.effect.each(["changed", "deleted"] as const)(
      "leaves a file alone that is %s while the rename is refused",
      (change) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const file = path.join(cwd, "notes.md");
          yield* writeTextFile(cwd, "notes.md", "one\n");
          vi.mocked(NodeFSP.rename).mockImplementationOnce(async () => {
            if (change === "changed") await NodeFSP.writeFile(file, "from an agent\n");
            else await NodeFSP.rm(file);
            throw failWith("EBUSY");
          });

          const error = yield* Effect.flip(saveOverOne(cwd));

          expect(error._tag).toBe("WorkspaceFileChangedError");
          expect(
            yield* Effect.promise(() => NodeFSP.readFile(file, "utf8").catch(() => null)),
          ).toBe(change === "changed" ? "from an agent\n" : null);
        }),
    );

    it.effect("does not bring back a file that is deleted just before a direct write", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const file = path.join(cwd, "notes.md");
        yield* writeTextFile(cwd, "notes.md", "one\n");
        const native = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        const open = vi.mocked(NodeFSP.open);
        yield* Effect.addFinalizer(() => Effect.sync(() => open.mockImplementation(native.open)));
        vi.mocked(NodeFSP.rename).mockImplementationOnce(async () => {
          open.mockImplementationOnce(async (target, flags, mode) => {
            await native.rm(file);
            return native.open(target, flags, mode);
          });
          throw failWith("EBUSY");
        });

        const error = yield* Effect.flip(saveOverOne(cwd));

        expect(error._tag).toBe("WorkspaceFileChangedError");
        expect(yield* Effect.promise(() => native.readdir(cwd))).toEqual([]);
      }),
    );

    describe.runIf(HostProcess.Platform.defaultValue() === "linux")("on Linux", () => {
      it.effect.each([
        { file: "has its own access list", own: true },
        { file: "has none, in a folder with a default one", own: false },
      ])("replaces a file without changing who may read it: it $file", ({ own }) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const file = path.join(cwd, "notes.md");
          yield* writeTextFile(cwd, "notes.md", "one\n");
          yield* Effect.promise(() => NodeFSP.chmod(file, 0o640));
          const lists = linuxAccessLists();
          if (own) lists.set(file, "access");
          else lists.set(cwd, "default");
          const before = lists.get(file);
          const { ino, mode } = yield* Effect.promise(() => NodeFSP.stat(file));

          yield* saveOverOne(cwd);

          expect(before.length > 0).toBe(own);
          expect(lists.get(file)).toBe(before);
          const after = yield* Effect.promise(() => NodeFSP.stat(file));
          expect(after.mode).toBe(mode);
          expect(after.ino).not.toBe(ino);
        }),
      );
    });

    it.effect.runIf(HostProcess.Platform.defaultValue() === "win32")(
      "replaces a file without losing its access list, attributes or streams",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const file = path.join(cwd, "notes.md");
          yield* writeTextFile(cwd, "notes.md", "one\n");
          yield* writeTextFile(cwd, "notes.md:extra", "kept");
          const run = (command: string, ...args: ReadonlyArray<string>) =>
            NodeChildProcess.execFileSync(command, args, { encoding: "utf8" });
          run("icacls", file, "/inheritance:d", "/grant", "*S-1-5-32-546:(R)");
          run("attrib", "+h", file);
          const describe = () => [run("icacls", file), run("attrib", file)];
          const before = describe();
          const { ino } = yield* Effect.promise(() => NodeFSP.stat(file, { bigint: true }));

          yield* saveOverOne(cwd);

          expect(describe()).toEqual(before);
          expect(yield* Effect.promise(() => NodeFSP.readFile(`${file}:extra`, "utf8"))).toBe(
            "kept",
          );
          expect(yield* Effect.promise(() => NodeFSP.readFile(file, "utf8"))).toBe("mine\n");
          const after = yield* Effect.promise(() => NodeFSP.stat(file, { bigint: true }));
          expect(after.ino).not.toBe(ino);
        }),
    );

    it.effect.each(["linux", "win32"] as const)(
      "on %s, writes into the file itself when its access rights cannot be copied",
      (platform) =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const file = path.join(cwd, "notes.md");
          yield* writeTextFile(cwd, "notes.md", "one\n");
          const { ino } = yield* Effect.promise(() => NodeFSP.stat(file, { bigint: true }));
          const service = yield* WorkspaceFileSystem.make.pipe(
            Effect.provide(layerKnownWorkspacesTest),
            Effect.provideService(FileAccessRights, {
              copy: async () => null,
              restrictToOwner: async () => false,
            }),
          );

          yield* service
            .writeFile({ cwd, relativePath: "notes.md", contents: "mine\n" })
            .pipe(Effect.provideService(HostProcess.Platform, platform));

          expect(yield* Effect.promise(() => NodeFSP.readFile(file, "utf8"))).toBe("mine\n");
          const after = yield* Effect.promise(() => NodeFSP.stat(file, { bigint: true }));
          expect(after.ino).toBe(ino);
          expect(yield* Effect.promise(() => NodeFSP.readdir(cwd))).toEqual(["notes.md"]);
        }),
    );

    const original = "the previous text\n".repeat(10_000);
    /** A hard-linked file, and what a save through its own handle must leave alone. */
    const linkedFile = Effect.fn("linkedFile")(function* () {
      const path = yield* Path.Path;
      const cwd = yield* makeTempDir;
      const file = path.join(cwd, "notes.md");
      yield* writeTextFile(cwd, "notes.md", original);
      const native = yield* Effect.promise(() =>
        vi.importActual<typeof NodeFSP>("node:fs/promises"),
      );
      const open = vi.mocked(NodeFSP.open);
      yield* Effect.addFinalizer(() => Effect.sync(() => open.mockImplementation(native.open)));
      const identity = Effect.promise(async () => {
        const { ino, mode, uid, gid, nlink } = await native.lstat(file);
        return { ino, mode, uid, gid, nlink };
      });
      yield* Effect.promise(async () => {
        await native.chmod(file, 0o640);
        await native.link(file, path.join(cwd, "linked.md"));
      });
      const names = Effect.promise(() => native.readdir(cwd).then((found) => found.toSorted()));
      const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      const save = (contents: string) =>
        service.writeFile({ cwd, relativePath: "notes.md", contents });
      const read = (target: string) => Effect.promise(() => native.readFile(target, "utf8"));
      /** Stops writes to the file itself halfway, and also those that would put it back. */
      const stopWrites = (options: { readonly restores: boolean }) =>
        open.mockImplementation(async (target, flags, mode) => {
          const handle = await native.open(target, flags, mode);
          if (target !== file) return handle;
          handle.writeFile = async () => {
            await handle.write("tw", 0);
            await handle.truncate(2);
            throw failWith("ENOSPC");
          };
          if (!options.restores) {
            const write = handle.write.bind(handle);
            Object.defineProperty(handle, "write", {
              value: (data: string | Uint8Array, ...rest: Array<number>) =>
                typeof data === "string"
                  ? write(data, ...rest)
                  : Promise.reject(failWith("ENOSPC")),
            });
          }
          return handle;
        });
      return { path, cwd, file, native, open, identity, names, save, read, stopWrites };
    });

    it.effect.each([
      { size: "shorter", contents: "short\n" },
      { size: "longer", contents: `${original}more\n` },
    ])("saves $size text through a hard link without changing the file it is", ({ contents }) =>
      Effect.gen(function* () {
        const { path, cwd, file, identity, names, save, read } = yield* linkedFile();
        const before = yield* identity;

        yield* save(contents);

        expect(yield* read(file)).toBe(contents);
        expect(yield* read(path.join(cwd, "linked.md"))).toBe(contents);
        expect(yield* identity).toEqual(before);
        expect(yield* names).toEqual(["linked.md", "notes.md"]);
      }),
    );

    it.effect.each([
      { placed: "nothing else is there", before: null, during: null, left: null },
      {
        placed: "another program placed one first",
        before: "theirs\n",
        during: null,
        left: "theirs\n",
      },
      { placed: "another program replaced it", before: null, during: "theirs\n", left: "theirs\n" },
    ])("a new file whose write stops halfway leaves only what others wrote: $placed", (scenario) =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const file = path.join(cwd, "added.md");
        const native = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        const open = vi.mocked(NodeFSP.open);
        yield* Effect.addFinalizer(() => Effect.sync(() => open.mockImplementation(native.open)));
        let missed = 0;
        open.mockImplementation(async (target, flags, mode) => {
          const handle = await native.open(target, flags, mode).catch(async (error: unknown) => {
            missed += 1;
            // The first miss is the check for a file to replace, the second the save itself.
            if (missed === 2 && scenario.before !== null) {
              await native.writeFile(file, scenario.before);
            }
            throw error;
          });
          if (target !== file) return handle;
          handle.writeFile = async () => {
            await handle.write("ha", 0);
            if (scenario.during !== null) {
              await native.writeFile(path.join(cwd, "theirs"), scenario.during);
              // Windows cannot rename over an open file, only move the open one away.
              await native.rename(file, path.join(cwd, "moved"));
              await native.rename(path.join(cwd, "theirs"), file);
            }
            throw failWith("EFBIG");
          };
          return handle;
        });

        const error = yield* Effect.flip(
          workspaceFileSystem.writeFile({ cwd, relativePath: "added.md", contents: "half\n" }),
        );

        expect(error).toMatchObject({ operation: "write-file", cause: { code: "EFBIG" } });
        yield* Effect.promise(() => native.rm(path.join(cwd, "moved"), { force: true }));
        const names = yield* Effect.promise(() => native.readdir(cwd));
        expect(names).toEqual(scenario.left === null ? [] : ["added.md"]);
        if (scenario.left !== null) {
          expect(yield* Effect.promise(() => native.readFile(file, "utf8"))).toBe(scenario.left);
        }
      }),
    );

    it.effect("removes only its own old unfinished saves from the folder it saves in", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const uuid = "0f8fad5b-d9cb-469f-a165-70867728950";
        const old = [
          `.t3-save-${uuid}1.tmp`,
          `.t3-save-${uuid}2.bak`,
          ".t3-save-notes.tmp",
          `.t3-save-${uuid}3.tmp/kept.md`,
        ];
        const now = (yield* Clock.currentTimeMillis) / 1000;
        const twoDaysAgo = now - 2 * 24 * 60 * 60;
        for (const name of [...old, `.t3-save-${uuid}4.tmp`]) yield* writeTextFile(cwd, name, "x");
        for (const name of old) {
          const top = path.join(cwd, name.split("/")[0]!);
          yield* Effect.promise(() => NodeFSP.utimes(top, twoDaysAgo, twoDaysAgo));
        }

        const clock = yield* Clock.Clock;
        // A clock ahead of the drive's does not make the new one look old.
        const aheadOfDrive: Clock.Clock = Object.assign(Object.create(clock), {
          currentTimeMillis: Effect.map(clock.currentTimeMillis, (time) => time + 172_800_000),
        });
        yield* workspaceFileSystem
          .writeFile({ cwd, relativePath: "notes.md", contents: "one\n" })
          .pipe(Effect.provideService(Clock.Clock, aheadOfDrive));

        const names = yield* Effect.promise(() => NodeFSP.readdir(cwd));
        expect(names.toSorted()).toEqual(
          [
            `.t3-save-${uuid}2.bak`,
            `.t3-save-${uuid}3.tmp`,
            `.t3-save-${uuid}4.tmp`,
            ".t3-save-notes.tmp",
            "notes.md",
          ].toSorted(),
        );

        const recent = path.join(cwd, `.t3-save-${uuid}4.tmp`);
        yield* Effect.promise(() => NodeFSP.utimes(recent, twoDaysAgo, twoDaysAgo));
        yield* workspaceFileSystem.writeFile({ cwd, relativePath: "notes.md", contents: "two\n" });
        expect(yield* Effect.promise(() => NodeFSP.readdir(cwd))).not.toContain(
          path.basename(recent),
        );
      }),
    );

    it.effect("puts a hard-linked file back when a write stops halfway", () =>
      Effect.gen(function* () {
        const { path, cwd, file, identity, names, save, read, stopWrites } = yield* linkedFile();
        const before = yield* identity;
        stopWrites({ restores: true });

        const error = yield* Effect.flip(save("two\n"));

        expect(error).toMatchObject({ operation: "write-file", cause: { code: "ENOSPC" } });
        expect(error).toMatchObject({ noSpace: true });
        expect(yield* read(file)).toBe(original);
        expect(yield* read(path.join(cwd, "linked.md"))).toBe(original);
        expect(yield* identity).toEqual(before);
        expect(yield* names).toEqual(["linked.md", "notes.md"]);
      }),
    );

    it.effect("says where the previous text is when the file cannot be put back", () =>
      Effect.gen(function* () {
        const { path, cwd, native, identity, names, save, read, stopWrites } = yield* linkedFile();
        const before = yield* identity;
        stopWrites({ restores: false });

        const error = yield* Effect.flip(save("two\n"));

        const kept = (yield* names).find((name) => name.endsWith(".bak"));
        const keptPath = path.join(cwd, kept ?? "missing");
        expect(error).toMatchObject({ keptPath });
        expect(error.message).toContain(keptPath);
        expect(yield* read(keptPath)).toBe(original);
        if (HostProcess.Platform.defaultValue() !== "win32") {
          expect((yield* Effect.promise(() => native.stat(keptPath))).mode & 0o777).toBe(0o600);
        }
        expect(yield* identity).toEqual(before);
      }),
    );

    it.effect.each([
      { rights: "the file's own", copies: true, restricts: true, tried: ["copy"], beside: true },
      {
        rights: "its owner's only",
        copies: false,
        restricts: true,
        tried: ["copy", "restrict"],
        beside: true,
      },
      {
        rights: "the temporary folder's",
        copies: false,
        restricts: false,
        tried: ["copy", "restrict", "restrict"],
        beside: false,
      },
    ])("on Windows, keeps the previous text under $rights rights", (scenario) =>
      Effect.gen(function* () {
        const { path, cwd, native, read, stopWrites } = yield* linkedFile();
        const tried: Array<{ step: string; path: string; held: string }> = [];
        const attempt = async (step: string, target: string) => {
          tried.push({ step, path: target, held: await native.readFile(target, "utf8") });
        };
        const service = yield* WorkspaceFileSystem.make.pipe(
          Effect.provide(layerKnownWorkspacesTest),
          Effect.provideService(FileAccessRights, {
            copy: async (_from, to) => {
              await attempt("copy", to);
              return scenario.copies ? async () => undefined : null;
            },
            restrictToOwner: async (target) => {
              await attempt("restrict", target);
              return scenario.restricts;
            },
          }),
        );
        stopWrites({ restores: false });

        const error = yield* service
          .writeFile({ cwd, relativePath: "notes.md", contents: "two\n" })
          .pipe(Effect.provideService(HostProcess.Platform, "win32"), Effect.flip);

        const keptPath = tried.at(-1)!.path;
        yield* Effect.addFinalizer(() => Effect.promise(() => native.rm(keptPath)));
        expect(error).toMatchObject({ keptPath });
        expect(yield* read(keptPath)).toBe(original);
        expect(tried.map(({ step }) => step)).toEqual(scenario.tried);
        expect(tried.every(({ held }) => held === "")).toBe(true);
        expect(new Set(tried.map((entry) => entry.path)).size).toBe(tried.length);
        expect(path.dirname(keptPath) === cwd).toBe(scenario.beside);
      }),
    );

    it.effect.runIf(HostProcess.Platform.defaultValue() === "win32")(
      "lets nobody read the kept text who cannot read the file",
      () =>
        Effect.gen(function* () {
          const { path, file, cwd, save, stopWrites } = yield* linkedFile();
          const icacls = (...args: ReadonlyArray<string>) =>
            NodeChildProcess.execFileSync("icacls", args, { encoding: "utf8" });
          icacls(cwd, "/grant", "*S-1-1-0:(OI)(CI)(R)");
          // In one call, icacls leaves the entry that it turns from inherited into the file's own.
          icacls(file, "/inheritance:d");
          icacls(file, "/remove", "*S-1-1-0");
          stopWrites({ restores: false });

          const error = yield* Effect.flip(save("two\n"));

          const keptPath = "keptPath" in error ? String(error.keptPath) : "";
          // SDDL, since the listing indents by path length and names accounts in the system language.
          const list = (target: string) => {
            const saved = path.join(cwd, "rights.txt");
            icacls(target, "/save", saved);
            return NodeFS.readFileSync(saved, "utf16le").split(/\r?\n/)[1];
          };
          const everyone = /;;;WD\)/;
          expect(list(cwd)).toMatch(everyone);
          expect(list(file)).toMatch(/^D:P/);
          expect(list(file)).not.toMatch(everyone);
          expect(path.dirname(keptPath)).toBe(cwd);
          expect(list(keptPath)).toBe(list(file));
        }),
    );

    it.effect("does not touch a hard-linked file whose text it has no room to keep", () =>
      Effect.gen(function* () {
        const { file, native, open, identity, names, save, read } = yield* linkedFile();
        const before = yield* identity;
        open.mockImplementation(async (target, flags, mode) => {
          const handle = await native.open(target, flags, mode);
          if (target !== file && flags === "wx+") {
            Object.defineProperty(handle, "write", {
              value: () => Promise.reject(failWith("ENOSPC")),
            });
          }
          return handle;
        });

        yield* Effect.flip(save("two\n"));

        expect(yield* read(file)).toBe(original);
        expect(yield* identity).toEqual(before);
        expect(yield* names).toEqual(["linked.md", "notes.md"]);
      }),
    );

    it.effect.each([{ stops: false }, { stops: true }])(
      "keeps the text elsewhere when the file's folder takes no new files (write stops: $stops)",
      ({ stops }) =>
        Effect.gen(function* () {
          const { cwd, file, open, identity, names, save, read, stopWrites } = yield* linkedFile();
          const before = yield* identity;
          if (stops) stopWrites({ restores: true });
          const openFile = open.getMockImplementation()!;
          const keptPaths: Array<string> = [];
          open.mockImplementation(async (target, flags, mode) => {
            if (flags === "wx+") {
              if (String(target).startsWith(cwd)) throw failWith("EACCES");
              keptPaths.push(String(target));
            }
            return openFile(target, flags, mode);
          });

          const exit = yield* Effect.exit(save("two\n"));

          expect(Exit.isSuccess(exit)).toBe(!stops);
          expect(yield* read(file)).toBe(stops ? original : "two\n");
          expect(yield* identity).toEqual(before);
          expect(yield* names).toEqual(["linked.md", "notes.md"]);
          expect(keptPaths).toHaveLength(1);
          const left = yield* Effect.promise(() => NodeFSP.lstat(keptPaths[0]!).catch(() => null));
          expect(left).toBeNull();
        }),
    );

    it.effect("keeps a change made to a hard-linked file while its text is being kept", () =>
      Effect.gen(function* () {
        const { path, cwd, file, native, open, names, read } = yield* linkedFile();
        yield* Effect.promise(() => native.writeFile(file, "one\n"));
        open.mockImplementation(async (target, flags, mode) => {
          if (flags === "wx+")
            await native.writeFile(path.join(cwd, "linked.md"), "from an agent\n");
          return native.open(target, flags, mode);
        });

        const error = yield* Effect.flip(saveOverOne(cwd));

        expect(error._tag).toBe("WorkspaceFileChangedError");
        expect(yield* read(file)).toBe("from an agent\n");
        expect(yield* names).toEqual(["linked.md", "notes.md"]);
      }),
    );

    it.effect("notices a change made while it looks for a byte order mark", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        const file = path.join(cwd, "notes.md");
        yield* writeTextFile(cwd, "notes.md", "\uFEFFone\n");
        const native = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        vi.mocked(NodeFSP.open).mockImplementationOnce(async (target, flags, mode) => {
          const handle = await native.open(target, flags, mode);
          const close = handle.close.bind(handle);
          handle.close = async () => {
            await close();
            await native.writeFile(file, "one\n");
          };
          return handle;
        });

        const error = yield* Effect.flip(saveOverOne(cwd));

        expect(error._tag).toBe("WorkspaceFileChangedError");
        expect(yield* Effect.promise(() => native.readFile(file, "utf8"))).toBe("one\n");
      }),
    );

    it.effect("reports a file that became a folder as changed", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* fileSystem.makeDirectory(path.join(cwd, "notes.md"));
        expect((yield* Effect.flip(saveOverOne(cwd)))._tag).toBe("WorkspaceFileChangedError");
      }),
    );

    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "keeps the mode, links, and write protection of the file it replaces",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const at = (name: string) => path.join(cwd, name);
          const read = (name: string) => Effect.promise(() => NodeFSP.readFile(at(name), "utf8"));
          const save = (relativePath: string, contents: string) =>
            workspaceFileSystem.writeFile({ cwd, relativePath, contents });
          yield* writeTextFile(cwd, "run.sh", "one\n");
          yield* writeTextFile(cwd, "linked.md", "one\n");
          yield* Effect.promise(async () => {
            await NodeFSP.chmod(at("run.sh"), 0o755);
            await NodeFSP.symlink("run.sh", at("alias.sh"));
            await NodeFSP.link(at("linked.md"), at("twin.md"));
          });

          yield* save("alias.sh", "two\n");
          yield* save("linked.md", "two\n");
          expect(yield* read("run.sh")).toBe("two\n");
          expect(yield* read("twin.md")).toBe("two\n");
          const [script, alias] = yield* Effect.promise(() =>
            Promise.all([NodeFSP.stat(at("run.sh")), NodeFSP.lstat(at("alias.sh"))]),
          );
          expect(script.mode & 0o777).toBe(0o755);
          expect(alias.isSymbolicLink()).toBe(true);

          vi.mocked(NodeFSP.rename).mockRejectedValueOnce(
            Object.assign(new Error("resource busy"), { code: "EBUSY" }),
          );
          yield* save("run.sh", "three\n");
          expect(yield* read("run.sh")).toBe("three\n");
          expect((yield* Effect.promise(() => NodeFSP.readdir(cwd))).sort()).toEqual([
            "alias.sh",
            "linked.md",
            "run.sh",
            "twin.md",
          ]);

          // Root may write to any file.
          if (process.getuid?.() === 0) return;
          yield* Effect.promise(() => NodeFSP.chmod(at("run.sh"), 0o444));
          expect(yield* Effect.flip(save("run.sh", "four\n"))).toMatchObject({
            operation: "write-file",
          });
          expect(yield* read("run.sh")).toBe("three\n");
        }),
    );

    it.effect("lets a client leave while the disk hangs, and keeps the next save waiting", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, "notes.md", "one\n");
        yield* writeTextFile(cwd, "other.md", "one\n");
        const save = (relativePath: string, contents: string) =>
          workspaceFileSystem.writeFile({
            cwd,
            relativePath,
            contents,
            ifRevisions: [fileContentRevision("one\n")],
          });

        const native = yield* Effect.promise(() =>
          vi.importActual<typeof NodeFSP>("node:fs/promises"),
        );
        const writes: string[] = [];
        const started = Promise.withResolvers<void>();
        const disk = Promise.withResolvers<void>();
        const writeFile = vi
          .mocked(NodeFSP.writeFile)
          .mockImplementation(async (target, contents, options) => {
            writes.push(String(contents));
            if (contents === "first\n") {
              started.resolve();
              await disk.promise;
            }
            await native.writeFile(target, contents, options);
          });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            disk.resolve();
            writeFile.mockImplementation(native.writeFile);
          }),
        );

        const first = yield* Effect.forkChild(save("notes.md", "first\n"));
        yield* Effect.promise(() => started.promise);
        yield* Fiber.interrupt(first);
        const next = yield* Effect.forkChild(Effect.flip(save("notes.md", "next\n")));
        // Two whole saves of another file take longer than the way to the disk that `next` has.
        yield* save("other.md", "two\n");
        yield* save("other.md", "two\n");
        expect(writes).toEqual(["first\n", "two\n", "two\n"]);

        disk.resolve();
        expect((yield* Fiber.join(next))._tag).toBe("WorkspaceFileChangedError");
        expect(yield* fileSystem.readFileString(path.join(cwd, "notes.md"))).toBe("first\n");
      }),
    );

    it.effect("rejects writes outside the workspace root", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const path = yield* Path.Path;
        const fileSystem = yield* FileSystem.FileSystem;

        for (const relativePath of ["../escape.md", "../escape.md ", " folder/../../escape.md"]) {
          const error = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath, contents: "# nope\n" })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspacePaths.WorkspacePathOutsideRootError);
        }

        const escapedPath = path.resolve(cwd, "..", "escape.md");
        const escapedStat = yield* fileSystem
          .stat(escapedPath)
          .pipe(Effect.orElseSucceed(() => null));
        expect(escapedStat).toBeNull();
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "rejects writes through symlinks that resolve outside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          const outsideDir = yield* makeTempDir;
          yield* writeTextFile(outsideDir, "existing.md", "outside\n");
          yield* fileSystem.symlink(outsideDir, path.join(cwd, "linked-dir"));
          yield* fileSystem.symlink(
            path.join(outsideDir, "existing.md"),
            path.join(cwd, "linked-file.md"),
          );
          yield* fileSystem.symlink(
            path.join(outsideDir, "missing.md"),
            path.join(cwd, "dangling.md"),
          );

          for (const relativePath of [
            "linked-dir/new.md",
            "linked-dir/nested/new.md",
            "linked-file.md",
          ]) {
            const error = yield* workspaceFileSystem
              .writeFile({ cwd, relativePath, contents: "# nope\n" })
              .pipe(Effect.flip);
            expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          }
          const danglingError = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath: "dangling.md", contents: "# nope\n" })
            .pipe(Effect.flip);
          expect(danglingError).toBeInstanceOf(
            WorkspaceFileSystem.WorkspaceFileSystemOperationError,
          );
          expect(danglingError).toMatchObject({ operation: "realpath-target" });

          expect((yield* fileSystem.readDirectory(outsideDir)).toSorted()).toEqual(["existing.md"]);
          expect(yield* fileSystem.readFileString(path.join(outsideDir, "existing.md"))).toBe(
            "outside\n",
          );
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "writes through symlinks that stay inside the workspace root",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const parentDir = yield* makeTempDir;
          const cwd = path.join(parentDir, "workspace");
          const cwdAlias = path.join(parentDir, "workspace-alias");
          yield* writeTextFile(cwd, "docs/README.md", "old\n");
          yield* fileSystem.symlink(path.join(cwd, "docs"), path.join(cwd, "docs-alias"));
          yield* fileSystem.symlink("docs/README.md", path.join(cwd, "README.md"));
          yield* fileSystem.symlink(cwd, cwdAlias);

          yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "docs-alias/plans/plan.md",
            contents: "# Plan\n",
          });
          yield* workspaceFileSystem.writeFile({
            cwd,
            relativePath: "README.md",
            contents: "new\n",
          });
          yield* workspaceFileSystem.writeFile({
            cwd: cwdAlias,
            relativePath: "notes.md",
            contents: "notes\n",
          });
          // `..` after a link in cwd is resolved by name, as for the relative path.
          yield* fileSystem.symlink(path.join(cwd, "docs/plans"), path.join(cwd, "plans-alias"));
          yield* workspaceFileSystem.writeFile({
            cwd: `${path.join(cwd, "plans-alias")}${path.sep}..`,
            relativePath: "dotdot.md",
            contents: "dotdot\n",
          });

          expect(yield* fileSystem.readFileString(path.join(cwd, "docs/plans/plan.md"))).toBe(
            "# Plan\n",
          );
          expect(yield* fileSystem.readFileString(path.join(cwd, "docs/README.md"))).toBe("new\n");
          // Windows reads a link target back with its own separators.
          expect(yield* fileSystem.readLink(path.join(cwd, "README.md"))).toBe(
            path.join("docs", "README.md"),
          );
          expect(yield* fileSystem.readFileString(path.join(cwd, "notes.md"))).toBe("notes\n");
          expect(yield* fileSystem.readFileString(path.join(cwd, "dotdot.md"))).toBe("dotdot\n");
        }),
    );

    // Elsewhere `//tmp/x` opens `/tmp/x` while reading as a share, so a real link stands in for one.
    it.effect.skipIf(!symlinksSupported || HostProcess.Platform.defaultValue() === "win32")(
      "saves in a workspace that is a link onto a share, and nowhere outside it, on Windows",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const share = yield* makeTempDir;
          const other = yield* makeTempDir;
          const linked = path.join(yield* makeTempDir, "linked");
          yield* writeTextFile(share, "notes.md", "old\n");
          yield* writeTextFile(other, "notes.md", "outside\n");
          yield* fileSystem.symlink(`/${share}`, linked);
          yield* fileSystem.symlink(`/${other}`, path.join(share, "other-share"));
          yield* fileSystem.symlink(other, path.join(share, "outside"));
          const save = (relativePath: string) =>
            workspaceFileSystem.writeFile({ cwd: linked, relativePath, contents: "new\n" });

          yield* save("notes.md");
          yield* save("docs/added.md");

          expect(yield* fileSystem.readFileString(path.join(share, "notes.md"))).toBe("new\n");
          expect(yield* fileSystem.readFileString(path.join(share, "docs/added.md"))).toBe("new\n");
          for (const folder of ["other-share", "outside"]) {
            for (const name of ["notes.md", "added.md"]) {
              expect(yield* save(`${folder}/${name}`).pipe(Effect.flip)).toBeInstanceOf(
                WorkspaceFileSystem.WorkspaceFilePathEscapeError,
              );
            }
          }
          expect(yield* fileSystem.readDirectory(other)).toEqual(["notes.md"]);
          expect(yield* fileSystem.readFileString(path.join(other, "notes.md"))).toBe("outside\n");
        }).pipe(Effect.provideService(HostProcess.Platform, "win32")),
    );

    // On Windows `\` is a separator, so the name cannot exist there.
    it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
      "keeps a backslash in a file name as part of the name",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "a\\b.md", "old\n");

          yield* workspaceFileSystem.writeFile({ cwd, relativePath: "a\\b.md", contents: "new\n" });

          expect(
            (yield* workspaceFileSystem.readFile({ cwd, relativePath: "a\\b.md" })).contents,
          ).toBe("new\n");
          expect(yield* fileSystem.readDirectory(cwd)).toEqual(["a\\b.md"]);
        }),
    );

    it.effect("on Windows, makes no file under a device name but still edits one", () =>
      Effect.gen(function* () {
        const service = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const cwd = yield* makeTempDir;
        const existing = "sub/AUX.c";
        yield* writeTextFile(cwd, existing, "one\n");
        const onWindows = Effect.provideService(HostProcess.Platform, "win32" as const);
        const save = (relativePath: string) =>
          service.writeFile({ cwd, relativePath, contents: "two\n" });

        for (const relativePath of ["nul.txt", "PRN/notes.md", "sub/com1.log"]) {
          const error = yield* Effect.flip(save(relativePath).pipe(onWindows));
          expect(error._tag).toBe("WorkspaceReservedNameError");
        }
        yield* save(existing).pipe(onWindows);

        expect(yield* Effect.promise(() => NodeFSP.readdir(cwd))).toEqual(["sub"]);
        const read = yield* service.readFile({ cwd, relativePath: existing }).pipe(onWindows);
        expect(read.contents).toBe("two\n");
        yield* save("nul.txt").pipe(Effect.provideService(HostProcess.Platform, "linux"));
        expect(yield* Effect.promise(() => NodeFSP.readdir(cwd))).toEqual(["nul.txt", "sub"]);
      }),
    );

    it.effect("refuses writes into git's own folders", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir;
        yield* writeTextFile(cwd, ".git/config", "[core]\n");
        yield* writeTextFile(cwd, ".bare/HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(cwd, ".bare/objects/info/packs");
        yield* writeTextFile(cwd, ".bare/refs/heads/main");
        yield* writeTextFile(cwd, ".bare/hooks/pre-push.sample");
        // Only a linked worktree's `.git` file ends the upward check, not any `.git` folder.
        yield* fileSystem.makeDirectory(path.join(cwd, ".bare/hooks/.git"));
        yield* writeTextFile(cwd, ".bare/worktrees/main/HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(cwd, ".bare/worktrees/main/commondir", "../..\n");
        if (symlinksSupported) yield* fileSystem.symlink(".git", path.join(cwd, "docs"));

        for (const [folder, relativePath] of [
          [cwd, ".git/config"],
          [cwd, ".git/hooks/pre-commit"],
          [cwd, "sub/.git"],
          [cwd, ".GIT/config"],
          [cwd, ".gıt/config"],
          [cwd, ".git. /config"],
          [cwd, ".git::$INDEX_ALLOCATION/config"],
          [cwd, "GIT~1/config"],
          [path.join(cwd, ".git"), "config"],
          [cwd, ".bare/config"],
          [path.join(cwd, ".bare"), "hooks/post-checkout"],
          [path.join(cwd, ".bare/hooks"), "post-checkout"],
          [path.join(cwd, ".bare/worktrees/main"), "commondir"],
          ...(symlinksSupported ? [[cwd, "docs/config"] as const] : []),
        ] as const) {
          const error = yield* workspaceFileSystem
            .writeFile({ cwd: folder, relativePath, contents: "[core]\n\tfsmonitor = x\n" })
            .pipe(Effect.flip);
          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
        }

        expect(yield* fileSystem.readFileString(path.join(cwd, ".git/config"))).toBe("[core]\n");
        expect(yield* fileSystem.exists(path.join(cwd, ".bare/config"))).toBe(false);
        expect((yield* fileSystem.readDirectory(path.join(cwd, ".bare/hooks"))).toSorted()).toEqual(
          [".git", "pre-push.sample"],
        );
        expect(yield* fileSystem.exists(path.join(cwd, "sub"))).toBe(false);
        expect(
          yield* fileSystem.readFileString(path.join(cwd, ".bare/worktrees/main/commondir")),
        ).toBe("../..\n");
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "refuses writes through a git config that links to a file outside git's folders",
      () =>
        Effect.gen(function* () {
          const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const cwd = yield* makeTempDir;
          yield* writeTextFile(cwd, "shared/config", "[core]\n");
          yield* fileSystem.makeDirectory(path.join(cwd, ".git"));
          yield* fileSystem.symlink("../shared/config", path.join(cwd, ".git/config"));

          const error = yield* workspaceFileSystem
            .writeFile({ cwd, relativePath: ".git/config", contents: "[core]\n\tfsmonitor = x\n" })
            .pipe(Effect.flip);

          expect(error).toBeInstanceOf(WorkspaceFileSystem.WorkspaceFilePathEscapeError);
          expect(yield* fileSystem.readFileString(path.join(cwd, "shared/config"))).toBe(
            "[core]\n",
          );
        }),
    );

    it.effect("writes files that sit beside git's folders", () =>
      Effect.gen(function* () {
        const workspaceFileSystem = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const parentDir = yield* makeTempDir;
        const bare = path.join(parentDir, "repo.git");
        yield* writeTextFile(bare, "HEAD", "ref: refs/heads/main\n");
        yield* writeTextFile(bare, "objects/info/packs");
        yield* writeTextFile(bare, "refs/heads/main");
        yield* writeTextFile(bare, "main/.git", `gitdir: ${path.join(bare, "worktrees/main")}\n`);

        for (const [cwd, relativePath] of [
          [path.join(bare, "main"), ".gitignore"],
          [path.join(bare, "main"), ".gitattributes"],
          [path.join(bare, "main"), ".github/workflows/ci.yml"],
          [path.join(bare, "main"), "vendor/lib.git/README.md"],
          [path.join(bare, "main/.github"), "CODEOWNERS"],
          [bare, "main/plan.md"],
        ] as const) {
          yield* workspaceFileSystem.writeFile({ cwd, relativePath, contents: "ok\n" });
          expect(yield* fileSystem.readFileString(path.join(cwd, relativePath))).toBe("ok\n");
        }
      }),
    );
  });
});
