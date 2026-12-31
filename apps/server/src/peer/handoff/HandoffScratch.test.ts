import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { VcsProcessSpawnError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import { ChildProcessSpawner } from "effect/process";
import * as Tar from "tar";

import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { MAX_HANDOFF_BUNDLE_BYTES } from "./HandoffGit.ts";
import * as HandoffScratch from "./HandoffScratch.ts";

const trusted = { fenced: false };
const layer = VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer));

const windowsHost = HostProcess.Platform.defaultValue() === "win32";

/** Everything below a folder, with the separators an archive has. */
const listAll = Effect.fnUntraced(function* (folder: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = yield* fs.readDirectory(folder, { recursive: true });
  return names.map((name) => name.replaceAll(path.sep, "/")).toSorted();
});

const makeRoot = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-handoff-scratch-" });
  const scratch = path.join(root, "scratch");
  const folder = path.join(scratch, "thread");
  const landing = path.join(root, "there", "landing");
  yield* fs.makeDirectory(folder, { recursive: true });
  yield* fs.makeDirectory(landing, { recursive: true });
  return { fs, path, root, scratch, folder, landing };
});

interface Crafted {
  readonly path: string;
  readonly type?: Tar.HeaderData["type"];
  readonly linkpath?: string;
  readonly body?: string;
  /** What the header claims, when that is not the body's size. */
  readonly size?: number;
  readonly mode?: number;
}

/** An archive as a hostile sender would write it: any name, any kind, no checks. */
const craft = (entries: ReadonlyArray<Crafted>, start: Crafted = { path: "./" }) => {
  const blocks: Array<Buffer> = [];
  const add = ({ path, type, linkpath, body = "", size, mode = 0o644 }: Crafted) => {
    const bytes = Buffer.from(body);
    const header = new Tar.Header({
      path,
      type: type ?? (path.endsWith("/") ? "Directory" : "File"),
      mode,
      size: size ?? bytes.byteLength,
      ...(linkpath === undefined ? {} : { linkpath }),
    });
    const block = Buffer.alloc(512);
    header.encode(block, 0);
    blocks.push(block, bytes, Buffer.alloc((512 - (bytes.byteLength % 512)) % 512));
  };
  add(start);
  for (const entry of entries) add(entry);
  return Buffer.concat([...blocks, Buffer.alloc(1024)]);
};

const unpackCrafted = Effect.fnUntraced(function* (archive: Uint8Array, options = trusted) {
  const { fs, path, root, landing } = yield* makeRoot;
  const file = path.join(root, "upload.tar");
  yield* fs.writeFile(file, archive);
  const before = (yield* fs.readDirectory(root, { recursive: true })).toSorted();
  const result = yield* Effect.result(HandoffScratch.unpack(file, landing, options));
  const after = (yield* fs.readDirectory(root, { recursive: true })).toSorted();
  return { result, wrote: after.filter((name) => !before.includes(name)) };
});

/** An extended header, whose fields replace those of the entry after it. */
const extended = (fields: Readonly<Record<string, string>>): Crafted => ({
  path: "PaxHeader",
  type: "ExtendedHeader",
  body: Object.entries(fields)
    .map(([key, value]) => {
      const rest = Buffer.byteLength(` ${key}=${value}\n`);
      let length = rest;
      while (rest + `${length}`.length !== length) length = rest + `${length}`.length;
      return `${length} ${key}=${value}\n`;
    })
    .join(""),
});

describe("HandoffScratch", () => {
  it.live("a packed folder unpacks with its files, empty folders, modes and dates", () =>
    Effect.gen(function* () {
      const { fs, path, scratch, folder, landing, root } = yield* makeRoot;
      yield* fs.makeDirectory(path.join(folder, "a", "empty"), { recursive: true });
      const long = "n".repeat(180);
      const bytes = new Uint8Array(200_000).map((_, index) => index % 251);
      yield* fs.writeFile(path.join(folder, "a", "data.bin"), bytes);
      yield* fs.writeFileString(path.join(folder, "@日本語 メモ.md"), "メモ");
      yield* fs.writeFileString(path.join(folder, long), "long");
      yield* fs.writeFileString(path.join(folder, "run.sh"), "#!/bin/sh\n");
      yield* fs.chmod(path.join(folder, "run.sh"), 0o700);
      yield* fs.utimes(path.join(folder, "run.sh"), 1_700_000_000, 1_700_000_000);
      yield* fs.writeFileString(path.join(folder, ".gitignore"), "*.log\n!kept.log\n");
      yield* fs.writeFileString(path.join(folder, "a", ".gitignore"), "local.txt\n");
      for (const name of ["drop.log", "kept.log", ".env", ".env.local", "a/local.txt"])
        yield* fs.writeFileString(path.join(folder, name), name);
      yield* fs.makeDirectory(path.join(folder, "node_modules", "x"), { recursive: true });

      const packed = yield* HandoffScratch.pack(scratch, folder, root);
      yield* HandoffScratch.unpack(packed.bundlePath, landing, trusted);
      expect(yield* listAll(landing)).toEqual(
        [
          ".gitignore",
          "@日本語 メモ.md",
          "a",
          "a/.gitignore",
          "a/data.bin",
          "a/empty",
          "kept.log",
          long,
          "run.sh",
        ].toSorted(),
      );
      expect(Buffer.compare(yield* fs.readFile(path.join(landing, "a", "data.bin")), bytes)).toBe(
        0,
      );
      const script = yield* fs.stat(path.join(landing, "run.sh"));
      // A file only its owner could read is not opened to others. Windows keeps no such mode.
      if (!windowsHost) expect(script.mode & 0o777).toBe(0o700);
      expect(Option.getOrThrow(script.mtime).getTime()).toBe(1_700_000_000_000);
      // The source keeps everything.
      expect(yield* fs.readFileString(path.join(folder, ".env"))).toBe(".env");
      expect(yield* fs.exists(path.join(folder, "a", "local.txt"))).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("an empty folder moves", () =>
    Effect.gen(function* () {
      const { fs, scratch, folder, landing, root } = yield* makeRoot;
      const packed = yield* HandoffScratch.pack(scratch, folder, root);
      yield* HandoffScratch.unpack(packed.bundlePath, landing, trusted);
      expect(yield* fs.readDirectory(landing)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  const link = { path: "link", type: "SymbolicLink" } as const;
  it.live.each<readonly [string, Uint8Array]>([
    ["a parent path", craft([{ path: "../escaped", body: "x" }])],
    ["a parent path inside", craft([{ path: "a/" }, { path: "a/../../escaped", body: "x" }])],
    ["an absolute path", craft([{ path: "/tmp/escaped", body: "x" }])],
    ["an absolute path after the dot", craft([{ path: ".//tmp/escaped", body: "x" }])],
    ["a backslash path", craft([{ path: "..\\escaped", body: "x" }])],
    ["a drive path", craft([{ path: "C:/escaped", body: "x" }])],
    ["a data stream", craft([{ path: "notes.md:hidden", body: "x" }])],
    ["a symbolic link", craft([{ ...link, linkpath: ".." }])],
    [
      "a file written through a symbolic link",
      craft([
        { ...link, linkpath: ".." },
        { path: "link/escaped", body: "x" },
      ]),
    ],
    ["a hard link", craft([{ path: "link", type: "Link", linkpath: "../upload.tar" }])],
    ["a device", craft([{ path: "null", type: "CharacterDevice" }])],
    ["a pipe", craft([{ path: "pipe", type: "FIFO" }])],
    ["a Git folder", craft([{ path: ".git/" }])],
    ["a Git folder in capitals", craft([{ path: "a/" }, { path: "a/.GIT/" }])],
    [
      "a parent path in an extended header",
      craft([extended({ path: "../escaped" }), { path: "a", body: "x" }]),
    ],
    [
      "a parent path in a long name",
      craft([
        { path: "L", type: "NextFileHasLongPath", body: "../escaped" },
        { path: "a", body: "x" },
      ]),
    ],
    [
      "two names for one file",
      craft([
        { path: "L", type: "NextFileHasLongPath", body: "a" },
        extended({ path: "b" }),
        { path: "c", body: "x" },
      ]),
    ],
    [
      "a link target in an extended header",
      craft([extended({ linkpath: "../upload.tar" }), { path: "link", type: "SymbolicLink" }]),
    ],
    ["a sparse file", craft([extended({ "GNU.sparse.major": "1" }), { path: "a", body: "x" }])],
    ["a folder with a body", craft([{ path: "a/", type: "Directory", body: "x" }])],
    ["a control character", craft([{ path: "a\nb", body: "x" }])],
    [
      "the same file twice",
      craft([
        { path: "a", body: "1" },
        { path: "./a", body: "2" },
      ]),
    ],
    [
      "a file as a folder",
      craft([
        { path: "a", body: "1" },
        { path: "a/b", body: "2" },
      ]),
    ],
    ["an unlisted parent folder", craft([{ path: "a/b/c", body: "x" }])],
    ["another start", craft([], { path: "a", body: "x" })],
    ["a good file before a bad one", craft([{ path: "ok", body: "1" }, { path: "../no" }])],
    ["a body cut short", craft([{ path: "a", body: "x", size: 5_000 }])],
    ["nothing", new Uint8Array()],
    ["junk", new TextEncoder().encode("./ not an archive")],
    ["a compressed start", new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0])],
  ])("an archive with %s is refused and writes nothing", ([, archive]) =>
    Effect.gen(function* () {
      const { result, wrote } = yield* unpackCrafted(archive);
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: { message: "The No project folder could not be unpacked safely." },
      });
      expect(wrote).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("an archive over the size or entry limit is refused and writes nothing", () =>
    Effect.gen(function* () {
      const large = new Uint8Array(MAX_HANDOFF_BUNDLE_BYTES + 1);
      large.set(craft([{ path: "a", body: "x" }]));
      const names = Array.from({ length: HandoffScratch.MAX_SCRATCH_ENTRIES + 1 }, (_, index) => ({
        path: `f${index}`,
      }));
      for (const archive of [large, craft(names)]) {
        const { result, wrote } = yield* unpackCrafted(archive);
        expect(result._tag).toBe("Failure");
        expect(wrote).toEqual([]);
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live.each(["CON", "nul.txt", "a/", "end.", "end ", "what?.md", "GIT~1", "com1.log"])(
    "Windows refuses the name %j before writing, and other systems keep it",
    (name) =>
      Effect.gen(function* () {
        const archive =
          name === "a/"
            ? craft([{ path: "a/" }, { path: "a/aux.c", body: "x" }])
            : craft([{ path: name, body: "x" }]);
        const refused = yield* unpackCrafted(archive).pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
        );
        expect(refused.result).toMatchObject({
          failure: { message: expect.stringContaining("Windows") },
        });
        expect(refused.wrote).toEqual([]);
        // A Windows disk cannot keep them, whatever system the code is told it runs on.
        if (windowsHost) return;
        const kept = yield* unpackCrafted(archive).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
        );
        expect(kept.result._tag).toBe("Success");
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live.each([
    [
      { path: "Notes.md", body: "1" },
      { path: "notes.md", body: "2" },
    ],
    [{ path: "Src/" }, { path: "src/" }, { path: "src/a", body: "2" }],
  ])("names a case-insensitive disk would merge stop the move", (entries) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const folded = (target: string) =>
        path.join(path.dirname(target), path.basename(target).toLowerCase());
      const { result } = yield* unpackCrafted(craft(entries)).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFile: (target, data, options) => fs.writeFile(folded(target), data, options),
          makeDirectory: (target, options) => fs.makeDirectory(folded(target), options),
        }),
      );
      expect(result).toMatchObject({
        failure: { message: expect.stringContaining("differ only by case") },
      });
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("a full disk says so", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, landing, path } = yield* makeRoot;
      const file = path.join(root, "upload.tar");
      yield* fs.writeFile(file, craft([{ path: "a", body: "x" }]));
      const failure = yield* HandoffScratch.unpack(file, landing, trusted).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          writeFile: (target) =>
            Effect.fail(
              PlatformError.systemError({
                _tag: "Unknown",
                module: "FileSystem",
                method: "writeFile",
                pathOrDescriptor: target,
                cause: Object.assign(new Error("no space"), { code: "ENOSPC" }),
              }),
            ),
        }),
        Effect.flip,
      );
      expect(failure.message).toContain("enough free space");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("packs only a thread's own folder, without links or Git repositories", () =>
    Effect.gen(function* () {
      const { fs, path, root, scratch, folder } = yield* makeRoot;
      const outside = path.join(root, "outside");
      yield* fs.makeDirectory(path.join(outside, "in"), { recursive: true });
      yield* fs.writeFileString(path.join(outside, "secret"), "secret");
      const refuses = (target: string | null, message: string) =>
        HandoffScratch.pack(scratch, target, root).pipe(
          Effect.flip,
          Effect.map((error) => {
            expect(error.reason).toBe("refused");
            expect(error.message).toContain(message);
          }),
        );
      yield* refuses(null, "its own No project folder");
      yield* refuses(scratch, "its own No project folder");
      yield* refuses(outside, "its own No project folder");
      yield* refuses(path.join(scratch, "..", "outside"), "its own No project folder");
      yield* fs.symlink(outside, path.join(scratch, "replaced"));
      yield* refuses(path.join(scratch, "replaced"), "its own No project folder");

      const item = path.join(folder, "item");
      yield* fs.symlink(path.join(outside, "secret"), item);
      yield* refuses(folder, "links or special files");
      yield* fs.remove(item);
      yield* fs.link(path.join(outside, "secret"), item);
      yield* refuses(folder, "links or special files");
      yield* fs.remove(item);
      yield* fs.makeDirectory(path.join(folder, "clone", ".git"), { recursive: true });
      yield* refuses(folder, "exclude Git repositories");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("packs nothing over the size or entry limit", () =>
    Effect.gen(function* () {
      const { fs, path, root, scratch, folder } = yield* makeRoot;
      const large = path.join(folder, "large.bin");
      yield* fs.writeFileString(large, "");
      yield* fs.truncate(large, MAX_HANDOFF_BUNDLE_BYTES + 1);
      const refusal = HandoffScratch.pack(scratch, folder, root).pipe(
        Effect.flip,
        Effect.map((error) => error.message),
      );
      expect(yield* refusal).toContain("50 MiB or 10,000 entries");
      yield* fs.remove(large);
      yield* Effect.forEach(
        Array.from({ length: HandoffScratch.MAX_SCRATCH_ENTRIES + 1 }, (_, index) => `${index}`),
        (name) => fs.writeFileString(path.join(folder, name), ""),
        { concurrency: 64, discard: true },
      );
      expect(yield* refusal).toContain("50 MiB or 10,000 entries");
      expect(yield* fs.exists(path.join(root, "scratch.tar"))).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("work from a link below full access brings folders but no files", () =>
    Effect.gen(function* () {
      const withFile = craft([{ path: "a/" }, { path: "a/notes.md", body: "x" }]);
      const { result, wrote } = yield* unpackCrafted(withFile, { fenced: true });
      expect(result).toMatchObject({
        failure: { code: "invalid_request", message: HandoffScratch.FILES_NEED_FULL_ACCESS },
      });
      expect(wrote).toEqual([]);
      expect((yield* unpackCrafted(withFile)).result._tag).toBe("Success");
      for (const empty of [craft([]), craft([{ path: "a/" }, { path: "a/b/" }])])
        expect((yield* unpackCrafted(empty, { fenced: true })).result._tag).toBe("Success");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live.each([".env", ".ENV", "a/.env.local", "node_modules/", "a/Node_Modules/"])(
    "refuses %s, which is never sent, over any link",
    (name) =>
      Effect.gen(function* () {
        const { result, wrote } = yield* unpackCrafted(craft([{ path: "a/" }, { path: name }]));
        expect(result).toMatchObject({ failure: { code: "invalid_request" } });
        expect(wrote).toEqual([]);
      }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("an entry for each of many long names is within the header limit", () =>
    Effect.gen(function* () {
      const { fs, path, root, scratch, folder, landing } = yield* makeRoot;
      const names = Array.from({ length: 9_000 }, (_, index) => `${index}-${"n".repeat(200)}`);
      yield* Effect.forEach(names, (name) => fs.writeFileString(path.join(folder, name), ""), {
        concurrency: 64,
        discard: true,
      });
      const packed = yield* HandoffScratch.pack(scratch, folder, root);
      yield* HandoffScratch.unpack(packed.bundlePath, landing, trusted);
      expect((yield* fs.readDirectory(landing)).length).toBe(names.length);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("extended headers have their own limits", () =>
    Effect.gen(function* () {
      const comment = (size: number): Crafted => ({
        path: "PaxHeader",
        type: "ExtendedHeader",
        body: `${size} comment=`.padEnd(size - 1, "x") + "\n",
      });
      const small = craft([comment(1_000), { path: "a", body: "x" }]);
      expect((yield* unpackCrafted(small)).result._tag).toBe("Success");
      const many = Array.from({ length: 200 }, () => comment(60_000));
      for (const headers of [[comment(500_000)], many]) {
        const { result, wrote } = yield* unpackCrafted(
          craft([...headers, { path: "a", body: "x" }]),
        );
        expect(result._tag).toBe("Failure");
        expect(wrote).toEqual([]);
      }
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("unpacks one archive at a time", () =>
    Effect.gen(function* () {
      const { fs, path, root } = yield* makeRoot;
      const file = path.join(root, "upload.tar");
      yield* fs.writeFile(file, craft([{ path: "a", body: "x" }]));
      let active = 0;
      let most = 0;
      const watched = FileSystem.make({
        ...fs,
        readFile: (name) =>
          Effect.gen(function* () {
            most = Math.max(most, ++active);
            for (let turn = 0; turn < 20; turn++) yield* Effect.yieldNow;
            return yield* fs.readFile(name);
          }).pipe(Effect.ensuring(Effect.sync(() => active--))),
      });
      const landings = ["one", "two", "three"].map((name) => path.join(root, name));
      yield* Effect.forEach(
        landings,
        (landing) =>
          fs
            .makeDirectory(landing)
            .pipe(Effect.andThen(HandoffScratch.unpack(file, landing, trusted))),
        { concurrency: "unbounded", discard: true },
      ).pipe(Effect.provideService(FileSystem.FileSystem, watched));
      expect(most).toBe(1);
      for (const landing of landings) expect(yield* fs.readDirectory(landing)).toEqual(["a"]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("leaves out environment files in any case, and what Git ignores", () =>
    Effect.gen(function* () {
      const { fs, path, root, scratch, folder, landing } = yield* makeRoot;
      const write = (name: string, text = "x") =>
        fs
          .makeDirectory(path.dirname(path.join(folder, name)), { recursive: true })
          .pipe(Effect.andThen(fs.writeFileString(path.join(folder, name), text)));
      yield* write(".gitignore", "a**/secret.txt\n/build/\n*.key\n");
      yield* write("sub/.gitignore", "!public.key\nlocal\n");
      const left = [".ENV", ".Env.Local", "sub/.eNv", "Node_Modules/x.js"];
      const ignored = ["ab/secret.txt", "build/x", "own.key", "sub/local", "sub/deep/local/x"];
      const kept = ["sub/build/x", "sub/public.key", ":(top)x".replaceAll(":", "_")];
      // Git would read this name as a pattern. Windows has no such file.
      if (!windowsHost) kept.push("*.txt");
      for (const name of [...left, ...ignored, ...kept]) yield* write(name);
      const packed = yield* HandoffScratch.pack(scratch, folder, root);
      yield* HandoffScratch.unpack(packed.bundlePath, landing, trusted);
      const landed = yield* listAll(landing);
      for (const name of [...left, ...ignored]) expect(landed).not.toContain(name);
      for (const name of kept) expect(landed).toContain(name);
      expect(yield* fs.exists(path.join(folder, ".git"))).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("a file Git lists for a rule that keeps it still moves", () =>
    Effect.gen(function* () {
      const { fs, path, root, scratch, folder, landing } = yield* makeRoot;
      for (const name of [".gitignore", "own.key", "public.key"])
        yield* fs.writeFileString(path.join(folder, name), "x");
      // Older Git names a path whichever rule matched last; only -v tells which one it was.
      const git = Layer.mock(VcsProcess.VcsProcess)({
        run: ({ args }) => {
          const matches = [
            ["*.key", "./own.key"],
            ["!public.key", "./public.key"],
          ].map(([rule, name]) =>
            args.includes("-v")
              ? `.gitignore\u00001\u0000${rule}\u0000${name}\u0000`
              : `${name}\u0000`,
          );
          return Effect.succeed({
            exitCode: ChildProcessSpawner.ExitCode(0),
            stdout: args.includes("check-ignore") ? matches.join("") : "",
            stderr: "",
            stdoutTruncated: false,
            stderrTruncated: false,
          });
        },
      });
      const packed = yield* HandoffScratch.pack(scratch, folder, root).pipe(Effect.provide(git));
      yield* HandoffScratch.unpack(packed.bundlePath, landing, trusted);
      expect((yield* fs.readDirectory(landing)).toSorted()).toEqual([".gitignore", "public.key"]);
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );

  it.live("a folder whose ignore rules Git cannot read does not move", () =>
    Effect.gen(function* () {
      const { fs, path, root, scratch, folder } = yield* makeRoot;
      yield* fs.writeFileString(path.join(folder, "notes.md"), "x");
      const noGit = Layer.mock(VcsProcess.VcsProcess)({
        run: () => Effect.die("no Git"),
      });
      // Nothing to ask Git without a .gitignore.
      yield* HandoffScratch.pack(scratch, folder, root).pipe(Effect.provide(noGit));
      yield* fs.writeFileString(path.join(folder, ".gitignore"), "*.key\n");
      const failing = Layer.mock(VcsProcess.VcsProcess)({
        run: (input) =>
          Effect.fail(
            new VcsProcessSpawnError({
              operation: input.operation,
              command: input.command,
              cwd: input.cwd,
              cause: new Error("ENOENT"),
            }),
          ),
      });
      const error = yield* HandoffScratch.pack(scratch, folder, root).pipe(
        Effect.provide(failing),
        Effect.flip,
      );
      expect(error.message).toContain(".gitignore");
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
