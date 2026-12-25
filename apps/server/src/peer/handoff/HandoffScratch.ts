import { OrchestratorMcpFailure, ThreadHandoffError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";
import * as Tar from "tar";

import { isNoSpaceError } from "../../assets/AttachmentUpload.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { MAX_HANDOFF_BUNDLE_BYTES } from "./HandoffGit.ts";

export const MAX_SCRATCH_ENTRIES = 10_000;
const tooLarge = new ThreadHandoffError({
  reason: "refused",
  message: "The No project folder exceeds the move limit of 50 MiB or 10,000 entries.",
});

// Long names travel in extended headers, which the size of the files does not count.
const MAX_HEADER_BYTES = 64 * 1024;
const MAX_HEADERS_BYTES = 8 * 1024 * 1024;

/** A name as a case-insensitive file system, or one that skips invisible characters, compares it. */
const fold = (name: string) =>
  name
    .normalize("NFKC")
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "")
    .toLowerCase();

const invalidName = (name: string) =>
  !name ||
  name === "." ||
  name === ".." ||
  fold(name) === ".git" ||
  name.includes("\\") ||
  name.includes(":") ||
  // Windows and most tools cannot use a name with a control character.
  /[\u0000-\u001f\u007f]/.test(name);

// Device names stay devices with any extension; Windows drops a trailing dot or space; `git~1` is
// the short name of `.git`.
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³])\s*(?:\.|$)/i;
const invalidOnWindows = (name: string) =>
  WINDOWS_DEVICE.test(name) || /[<>"|?*]|[. ]$/.test(name) || /^git~\d+$/i.test(name);

// What a provider loads from its working folder, or one below it, as settings, hooks, MCP servers,
// plugins or skills. Text such as AGENTS.md is not here.
const AGENT_FOLDER =
  /^\.(?:agents?|antigravity|claude|codex|cursor|fx|gemini|grok|kiro|muse|noname|omp|opencode|pi)(?:[-.].*)?$/;
const AGENT_FILE = /^(?:\.?mcp\.json|\.?ssh\.json|opencode\.jsonc?)$/;
const configuresAgent = (name: string) => AGENT_FOLDER.test(name) || AGENT_FILE.test(name);

const leftOut = (name: string) => {
  const lower = name.toLowerCase();
  return lower === "node_modules" || lower === ".env" || lower.startsWith(".env.");
};

/** Asks Git, from an empty repository in `outDir`, which paths the folder's .gitignore files name. */
const ignoredByGit = Effect.fn("HandoffScratch.ignoredByGit")(
  function* (folder: string, outDir: string, paths: ReadonlyArray<string>) {
    const processes = yield* VcsProcess.VcsProcess;
    const path = yield* Path.Path;
    const git = (args: ReadonlyArray<string>, stdin?: string) =>
      processes.run({
        operation: "HandoffScratch.pack",
        command: "git",
        args: [
          `--git-dir=${path.join(outDir, "ignore.git")}`,
          `--work-tree=${folder}`,
          // This machine's own ignore list says nothing about this folder.
          "-c",
          "core.excludesFile=",
          "-c",
          "core.fsmonitor=false",
          ...args,
        ],
        cwd: folder,
        ...(stdin === undefined ? {} : { stdin }),
        allowNonZeroExit: true,
        maxOutputBytes: 64 * 1024 * 1024,
        outputMode: "error",
      });
    const made = yield* git(["init", "--quiet", "--template="]);
    // ./ avoids leading : pathspec magic; check-ignore rejects --literal-pathspecs.
    const answer = yield* git(
      ["check-ignore", "-z", "--stdin"],
      paths.map((entry) => `./${entry}\0`).join(""),
    );
    // 1 says that nothing is ignored.
    if (made.exitCode !== 0 || answer.exitCode > 1) return yield* unreadableRules();
    return new Set(answer.stdout.split("\0").map((entry) => entry.slice(2)));
  },
  Effect.mapError((cause) => unreadableRules(cause)),
);
const unreadableRules = (cause?: unknown) =>
  new ThreadHandoffError({
    reason: "failed",
    message: "Git could not read the .gitignore files of the No project folder.",
    ...(cause === undefined ? {} : { cause }),
  });

const unsupported = new ThreadHandoffError({
  reason: "refused",
  message: "A No project move cannot include links or special files.",
});

export const pack = Effect.fn("HandoffScratch.pack")(
  function* (root: string, folder: string | null, outDir: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    // Never walk the shared scratch root, a replacement symlink, or an unrelated workspace.
    if (
      folder === null ||
      path.dirname(path.resolve(folder)) !== path.resolve(root) ||
      (yield* fs.lstat(folder)).type !== "Directory"
    ) {
      return yield* new ThreadHandoffError({
        reason: "refused",
        message: "This thread needs its own No project folder to move.",
      });
    }

    // Include the root for an empty folder. Prefix each name so tar treats a leading @ literally.
    const paths = ["./"];
    let bytes = 0;
    let hasRules = false;
    let level = [""];
    while (level.length) {
      const found: Array<{ relative: string; name: string; type: FileSystem.File.Type }> = [];
      for (const dir of level) {
        for (const { name, type } of yield* fs.readDirectoryEntries(path.join(folder, dir))) {
          if (leftOut(name)) continue;
          found.push({ relative: dir ? `${dir}/${name}` : name, name, type });
          hasRules ||= name === ".gitignore";
        }
      }
      level = [];
      const ignored =
        hasRules && found.length > 0
          ? yield* ignoredByGit(
              folder,
              outDir,
              found.map(({ relative }) => relative),
            )
          : undefined;
      for (const { relative, name, type } of found) {
        if (ignored?.has(relative)) continue;
        if (invalidName(name)) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: `Cannot move "${relative}". No project moves exclude Git repositories and names with colons, backslashes or control characters.`,
          });
        }
        const directory = type === "Directory";
        if (!directory && type !== "File") return yield* unsupported;
        if (directory) level.push(relative);
        else bytes += Number((yield* fs.lstat(path.join(folder, relative))).size);
        if (bytes > MAX_HANDOFF_BUNDLE_BYTES || paths.length > MAX_SCRATCH_ENTRIES)
          return yield* tooLarge;
        paths.push(`./${relative}`);
      }
    }
    const bundlePath = path.join(outDir, "scratch.tar");
    let refused = false;
    yield* Effect.tryPromise({
      try: () =>
        Tar.create(
          {
            cwd: folder,
            file: bundlePath,
            noDirRecurse: true,
            portable: true,
            strict: true,
            // Check tar's own stat before its async packer queues hardlinks, which can stall forever.
            filter: (_, stat) => {
              if ("isFile" in stat && (stat.isDirectory() || (stat.isFile() && stat.nlink === 1))) {
                return true;
              }
              refused = true;
              return false;
            },
          },
          paths,
        ),
      catch: (cause) =>
        new ThreadHandoffError({
          reason: "failed",
          message: "Could not pack the No project folder.",
          cause,
        }),
    });
    if (refused) return yield* unsupported;
    const bundleBytes = Number((yield* fs.stat(bundlePath)).size);
    if (bundleBytes > MAX_HANDOFF_BUNDLE_BYTES) return yield* tooLarge;
    return { bundlePath, bundleBytes };
  },
  Effect.catchTags({
    PlatformError: (cause) =>
      Effect.fail(
        new ThreadHandoffError({
          reason: "failed",
          message: "Could not read the No project folder.",
          cause,
        }),
      ),
  }),
);

interface Entry {
  readonly path: string;
  readonly directory: boolean;
  readonly mode: number;
  readonly modified: Date | undefined;
  readonly chunks: Array<Uint8Array>;
}

const refusal = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const unsafe = () => refusal("The No project folder could not be unpacked safely.");

/** Every entry of an archive `pack` made, or null for an archive it could not have made. */
const readEntries = (archive: Uint8Array): ReadonlyArray<Entry> | null => {
  // pack always starts with the "./" directory. Reject compression before tar can auto-detect it.
  if (archive.byteLength > MAX_HANDOFF_BUNDLE_BYTES || archive[0] !== 0x2e || archive[1] !== 0x2f) {
    return null;
  }
  const entries: Array<Entry> = [];
  const seen = new Map<string, "file" | "directory">();
  let refused = false;
  let ended = false;
  const refuse = () => {
    refused = true;
  };
  let headerBytes = 0;
  const parser = new Tar.Parser({
    strict: true,
    maxMetaEntrySize: MAX_HEADER_BYTES,
    zstd: false,
    brotli: false,
    filter: (name, entry) => {
      if (refused || !("type" in entry)) return false;
      const directory = entry.type === "Directory";
      if (name === "./" && directory) return false;
      const path = name.replace(/^\.\//, "").replace(/\/$/, "");
      const segments = path.split("/");
      const parent = segments.slice(0, -1).join("/");
      if (
        (entry.type !== "File" && !directory) ||
        (directory && entry.size > 0) ||
        segments.some(invalidName) ||
        seen.has(path) ||
        // pack lists a folder before what is in it, so an unlisted parent never adds folders.
        (parent !== "" && seen.get(parent) !== "directory") ||
        seen.size >= MAX_SCRATCH_ENTRIES
      ) {
        refuse();
        return false;
      }
      seen.set(path, directory ? "directory" : "file");
      return true;
    },
    onReadEntry: (entry) => {
      const chunks: Array<Uint8Array> = [];
      entries.push({
        path: entry.path.replace(/^\.\//, "").replace(/\/$/, ""),
        directory: entry.type === "Directory",
        mode: (entry.mode ?? 0) & 0o777,
        modified: entry.mtime,
        chunks,
      });
      entry.on("data", (chunk) => void chunks.push(chunk));
    },
  });
  parser.on("ignoredEntry", (entry: Tar.ReadEntry) => {
    // An unknown kind of entry never reaches the filter.
    if (entry.path !== "./") refuse();
  });
  parser.on("meta", (header: string) => {
    headerBytes += header.length;
    if (headerBytes > MAX_HEADERS_BYTES) refuse();
  });
  parser.on("error", refuse);
  parser.on("end", () => {
    ended = true;
  });
  try {
    const bytes = Buffer.from(archive.buffer, archive.byteOffset, archive.byteLength);
    // In parts, so a refused archive is not read to its end.
    for (let at = 0; at < bytes.byteLength; at += 1024 * 1024) {
      parser.write(bytes.subarray(at, at + 1024 * 1024));
      if (refused) return null;
    }
    parser.end();
  } catch {
    return null;
  }
  return refused || !ended ? null : entries;
};

/** Why work from a link below full access may not bring these entries, or null. */
const refusedWhenFenced = (entries: ReadonlyArray<Entry>) => {
  const repositoryFiles = new Map<string, Set<string>>();
  for (const { path } of entries) {
    const segments = path.split("/").map(fold);
    if (segments.some(configuresAgent)) {
      return `This link is paired below full access, so it cannot bring "${path}", which agents load as their own settings or tools. Remove it from the folder, or pair the machines with full access, then move the thread again.`;
    }
    const name = segments.pop()!;
    const parent = segments.join("/");
    const names = repositoryFiles.get(parent) ?? new Set();
    repositoryFiles.set(parent, names.add(name));
  }
  // Git takes a folder with these for a repository.
  for (const names of repositoryFiles.values()) {
    if (names.has("head") && (names.has("objects") || names.has("commondir"))) {
      return "This link is paired below full access, so it cannot bring a folder that is itself a Git repository. Remove it from the folder, or pair the machines with full access, then move the thread again.";
    }
  }
  return null;
};

// An archive is held in memory while it is checked, so only one is at a time.
const unpacking = Semaphore.makeUnsafe(1);

/**
 * Writes an uploaded archive into the empty folder `cwd`. The archive comes from another machine,
 * so all of it is read and checked in memory first: a refused one writes nothing.
 * `fenced` says it came over a link below full access.
 */
export const unpack = Effect.fn("HandoffScratch.unpack")(function* (
  file: string,
  cwd: string,
  { fenced }: { readonly fenced: boolean },
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const windows = yield* HostProcess.isWindows;
  if (
    Number((yield* fs.stat(file).pipe(Effect.mapError(unsafe))).size) > MAX_HANDOFF_BUNDLE_BYTES
  ) {
    return yield* unsafe();
  }
  const entries = readEntries(yield* fs.readFile(file).pipe(Effect.mapError(unsafe)));
  if (entries === null) return yield* unsafe();
  const notAllowed = fenced ? refusedWhenFenced(entries) : null;
  if (notAllowed !== null) return yield* refusal(notAllowed);
  const unwritable = windows
    ? entries.find((entry) => entry.path.split("/").some(invalidOnWindows))
    : undefined;
  if (unwritable !== undefined) {
    return yield* refusal(
      `Windows on the other machine cannot store the name "${unwritable.path}". Rename it, then move the thread again.`,
    );
  }
  const failure = (error: PlatformError.PlatformError) =>
    isNoSpaceError(error)
      ? refusal("The other machine does not have enough free space for this folder.")
      : error.reason._tag === "AlreadyExists"
        ? refusal(
            "The other machine cannot keep all file names in this folder. Check for names that differ only by case.",
          )
        : refusal("The No project folder could not be written on the other machine.");
  // Nothing here overwrites, so names the file system treats as one stop the move.
  yield* Effect.forEach(
    entries,
    (entry) =>
      Effect.gen(function* () {
        const target = path.join(cwd, ...entry.path.split("/"));
        if (entry.directory) return yield* fs.makeDirectory(target, { mode: entry.mode | 0o700 });
        yield* fs.writeFile(target, Buffer.concat(entry.chunks), {
          flag: "wx",
          mode: entry.mode | 0o600,
        });
        const modified = entry.modified?.getTime();
        if (modified !== undefined && Number.isFinite(modified)) {
          yield* fs.utimes(target, modified / 1000, modified / 1000).pipe(Effect.ignore);
        }
      }),
    { discard: true },
  ).pipe(Effect.mapError(failure));
}, unpacking.withPermit);
