// @effect-diagnostics nodeBuiltinImport:off - Effect's FileSystem takes no path that is not UTF-8.
import * as NodeFS from "node:fs";

import { NodeHttpServer } from "@effect/platform-node";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { VcsProcessExitError } from "@t3tools/contracts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";

import * as VcsProcess from "../../vcs/VcsProcess.ts";
import { gitTemplate, pointOriginAt, REMOTE_URL } from "../../vcs/testing/gitFixtures.ts";
import { withWorkspaceLease } from "../../workspace/workspaceLease.ts";
import * as HandoffGit from "./HandoffGit.ts";

// A thread's git work moves from the laptop's checkout to the box's clone of
// the same repository: the commits the remote lacks, the edits, the deletes
// and the new files, exactly, and nothing on the box is overwritten.

const layer = HandoffGit.layer.pipe(
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const sh = (cwd: string, args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "HandoffGit.test",
        command: "git",
        cwd,
        args,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
          ...env,
        },
      }),
    ),
    Effect.map((result) => result.stdout.trim()),
    Effect.orDie,
  );

/** `git status --porcelain`, sorted; untrimmed, since its first column is a space. */
const status = (cwd: string) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "HandoffGit.test",
        command: "git",
        cwd,
        args: ["status", "--porcelain"],
      }),
    ),
    Effect.map((result) =>
      result.stdout
        .split("\n")
        .filter((line) => line !== "")
        .sort(),
    ),
    Effect.orDie,
  );

/** An origin with one commit on main, and the laptop's and the box's clones of it. */
const buildRepos = (root: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const origin = path.join(root, "origin.git");
    const seed = path.join(root, "seed");
    yield* fileSystem.makeDirectory(seed);
    yield* sh(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
    yield* sh(seed, ["init", "--quiet", "--initial-branch=main"]);
    yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const version = 1;\n");
    yield* fileSystem.writeFileString(path.join(seed, "old.ts"), "export const gone = true;\n");
    yield* sh(seed, ["add", "."]);
    yield* sh(seed, ["commit", "--quiet", "-m", "start"]);
    yield* sh(seed, ["remote", "add", "origin", origin]);
    yield* sh(seed, ["push", "--quiet", "origin", "main"]);
    for (const clone of ["laptop", "box"]) {
      yield* sh(root, ["clone", "--quiet", origin, path.join(root, clone)]);
    }
    for (const checkout of ["seed", "laptop", "box"]) {
      yield* sh(path.join(root, checkout), ["remote", "set-url", "origin", REMOTE_URL]);
    }
    yield* fileSystem.makeDirectory(path.join(root, "out"));
  });

let reposTemplate: string | undefined;

/** The repositories of `buildRepos`, copied from a set made once. */
const repos = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (reposTemplate === undefined) {
    const template = gitTemplate("handoff", () => {});
    yield* buildRepos(template);
    reposTemplate = template;
  }
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-handoff-git-" });
  yield* fileSystem.copy(reposTemplate, root, { overwrite: true });
  const origin = path.join(root, "origin.git");
  const laptop = path.join(root, "laptop");
  const box = path.join(root, "box");
  for (const checkout of [path.join(root, "seed"), laptop, box]) pointOriginAt(checkout, origin);
  return { root, origin, laptop, box, outDir: path.join(root, "out") };
});

/** The laptop's thread: an unpushed commit on a branch, then uncommitted work. */
const workOnLaptop = (laptop: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* sh(laptop, ["checkout", "--quiet", "-b", "fix/login"]);
    yield* fileSystem.writeFileString(path.join(laptop, "app.ts"), "export const version = 2;\n");
    yield* sh(laptop, ["commit", "--quiet", "-am", "unpushed: bump version"]);
    yield* fileSystem.writeFileString(path.join(laptop, "app.ts"), "export const version = 3;\n");
    yield* fileSystem.remove(path.join(laptop, "old.ts"));
    yield* fileSystem.writeFileString(path.join(laptop, "new.ts"), "export const fresh = true;\n");
    yield* fileSystem.writeFileString(path.join(laptop, ".env"), "SECRET=1\n");
    yield* fileSystem.writeFileString(path.join(laptop, ".gitignore"), ".env\n");
    yield* sh(laptop, ["add", "new.ts"]);
  });

/** Commits a Git LFS pointer as `file`, with no git-lfs and no real file behind it. */
const commitPointer = (cwd: string, file: string, digit: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* fileSystem.writeFileString(
      path.join(cwd, file),
      `version https://git-lfs.github.com/spec/v1\noid sha256:${digit.repeat(64)}\nsize 123\n`,
    );
    yield* sh(cwd, ["add", file]);
    yield* sh(cwd, ["commit", "--quiet", "-m", `${file} is now ${digit}`]);
  });

/** A clone of `origin` with every commit and tree, but only the files it has checked out. */
const blobless = (root: string, origin: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const partial = path.join(root, "partial");
    yield* sh(root, ["--git-dir", origin, "config", "uploadpack.allowFilter", "true"]);
    yield* sh(root, ["--git-dir", origin, "config", "uploadpack.allowAnySHA1InWant", "true"]);
    yield* sh(root, ["clone", "--quiet", "--filter=blob:none", `file://${origin}`, partial]);
    return partial;
  });

/** The objects in `cwd`'s history that it has not downloaded; asking downloads none. */
const missingObjects = (cwd: string) =>
  sh(cwd, ["rev-list", "--objects", "--all", "--missing=print"]).pipe(
    Effect.map((listed) =>
      listed
        .split("\n")
        .filter((line) => line.startsWith("?"))
        .sort(),
    ),
  );

/** Serves bare git repos under `root` over dumb HTTP for submodule clone tests. */
const serveGitRoot = (root: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const app = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const rel = decodeURIComponent(request.url.split("?")[0] ?? "/").replace(/^\/+/, "");
      const target = path.resolve(root, rel);
      const relativeTarget = path.relative(root, target);
      if (
        relativeTarget === "" ||
        relativeTarget === ".." ||
        relativeTarget.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativeTarget)
      ) {
        return HttpServerResponse.empty({ status: 404 });
      }
      const bytes = yield* fileSystem.readFile(target).pipe(Effect.option);
      return bytes._tag === "None"
        ? HttpServerResponse.empty({ status: 404 })
        : HttpServerResponse.uint8Array(bytes.value, { status: 200 });
    });
    const ctx = yield* HttpServer.serve(app).pipe(
      Layer.provideMerge(NodeHttpServer.layerTest),
      Layer.fresh,
      Layer.build,
    );
    const address = Context.get(ctx, HttpServer.HttpServer).address;
    if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
    return `http://127.0.0.1:${address.port}`;
  });

const makeHttpSubmodule = (
  root: string,
  baseUrl: string,
  name: string,
  files: Record<string, string>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const bare = path.join(root, `${name}.git`);
    const seed = path.join(root, `${name}-seed`);
    yield* fileSystem.makeDirectory(seed);
    yield* sh(root, ["init", "--quiet", "--bare", "--initial-branch=main", bare]);
    yield* sh(seed, ["init", "--quiet", "--initial-branch=main"]);
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(seed, rel);
      yield* fileSystem.makeDirectory(path.dirname(full), { recursive: true });
      yield* fileSystem.writeFileString(full, content);
    }
    yield* sh(seed, ["add", "."]);
    yield* sh(seed, ["commit", "--quiet", "-m", `init ${name}`]);
    yield* sh(seed, ["remote", "add", "origin", bare]);
    yield* sh(seed, ["push", "--quiet", "origin", "main"]);
    yield* sh(bare, ["--git-dir=.", "update-server-info"]);
    return { bare, seed, url: `${baseUrl}/${name}.git` };
  });

it.layer(layer)("handing a thread's git work to another checkout", (it) => {
  it.effect("moves a thread from a subdirectory when Git for Windows cannot open NUL", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const processes = yield* VcsProcess.VcsProcess;
      const { laptop, outDir } = yield* repos;
      const nested = path.join(laptop, "packages");
      yield* fs.makeDirectory(nested);
      yield* fs.writeFileString(path.join(nested, "lib.ts"), "export {};\n");
      const nul = path.join(laptop, "NUL");
      const devicePath =
        HostProcess.Platform.defaultValue() === "win32" ? path.toNamespacedPath(nul) : nul;
      yield* Effect.acquireRelease(fs.writeFileString(devicePath, "stray"), () =>
        fs.remove(devicePath).pipe(Effect.orDie),
      );
      const handoff = yield* HandoffGit.HandoffGit.pipe(
        Effect.provide(
          Layer.fresh(HandoffGit.layer).pipe(
            Layer.provide(Layer.succeed(HostProcess.Platform, "win32")),
            Layer.provide(
              Layer.succeed(VcsProcess.VcsProcess, {
                ...processes,
                run: (input) => {
                  if (
                    !input.args.includes("--all") ||
                    !input.args.includes("add") ||
                    input.args.some((arg) => arg.startsWith(":(exclude,"))
                  ) {
                    return processes.run(input);
                  }
                  const stderr = "error: unable to index file 'NUL'";
                  input.classifyFailure?.(stderr);
                  return Effect.fail(
                    VcsProcessExitError.fromProcessExit(
                      { operation: input.operation, command: input.command, cwd: input.cwd },
                      { exitCode: 128, stderr, stderrTruncated: false },
                      "command-failed",
                    ),
                  );
                },
              }),
            ),
          ),
        ),
      );

      const packed = yield* handoff.pack({ cwd: nested, handoffId: "stray", outDir });

      assert.deepEqual(
        (yield* sh(laptop, ["ls-tree", "-r", "--name-only", packed.snapshot])).split("\n"),
        ["app.ts", "old.ts", "packages/lib.ts"],
      );
      assert.equal(yield* fs.readFileString(devicePath), "stray");
    }),
  );

  it.effect("moves a sparse checkout containing orphaned gitlinks without .gitmodules", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { root, origin, outDir } = yield* repos;
        const seed = path.join(root, "seed");
        const orphanSha = yield* sh(seed, ["rev-parse", "HEAD"]);
        yield* fileSystem.makeDirectory(path.join(seed, ".repos", "ref"), { recursive: true });
        yield* fileSystem.writeFileString(path.join(seed, ".repos", "ref", "README.md"), "ref\n");
        yield* sh(seed, ["add", ".repos/ref/README.md"]);
        yield* sh(seed, [
          "update-index",
          "--add",
          "--cacheinfo",
          `160000,${orphanSha},.repos/ref/submodules/distilled`,
        ]);
        yield* sh(seed, ["commit", "--quiet", "-m", "Add sparse-excluded orphan gitlink"]);
        yield* sh(seed, ["push", "--quiet", "origin", "main"]);

        const sparseLaptop = path.join(root, "sparse-laptop");
        const sparseBox = path.join(root, "sparse-box");
        for (const checkout of [sparseLaptop, sparseBox]) {
          yield* sh(root, ["clone", "--quiet", "--no-checkout", origin, checkout]);
          yield* sh(checkout, ["sparse-checkout", "set", "--no-cone", "/*", "!/.repos/"]);
          yield* sh(checkout, ["checkout", "--quiet", "main"]);
        }
        yield* sh(sparseLaptop, ["checkout", "--quiet", "-b", "sparse-fix"]);
        yield* fileSystem.writeFileString(
          path.join(sparseLaptop, "app.ts"),
          "export const version = 9;\n",
        );

        const packed = yield* handoff.pack({ cwd: sparseLaptop, handoffId: "sparse", outDir });
        const worktree = path.join(root, "sparse-worktree");
        yield* handoff.apply({
          repoRoot: sparseBox,
          worktreePath: worktree,
          handoffId: "sparse",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "app.ts")),
          "export const version = 9;\n",
        );
        assert.deepEqual(yield* status(worktree), [" M app.ts"]);
      }),
    ),
  );

  /** The laptop's clone with folders `b` and `c` committed and pushed, showing only `a`. */
  const sparseLaptop = (laptop: string, mode: "--cone" | "--no-cone") =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const write = (file: string, content: string) =>
        fileSystem
          .makeDirectory(path.dirname(path.join(laptop, file)), { recursive: true })
          .pipe(Effect.andThen(fileSystem.writeFileString(path.join(laptop, file), content)));
      for (const file of ["a/x", "b/edited", "b/gone", "b/left", "b/moved", "b/staged", "c/left"]) {
        yield* write(file, `${file}\n`);
      }
      yield* write("b/d/rm-staged", "rm\n");
      yield* write("b/日本 [x]", "odd\n");
      yield* write("c/日本", "odd\n");
      yield* sh(laptop, ["add", "."]);
      yield* sh(laptop, ["commit", "--quiet", "-m", "folders"]);
      yield* sh(laptop, ["push", "--quiet", "origin", "main"]);
      yield* sh(laptop, ["checkout", "--quiet", "-b", "sparse-work"]);
      yield* sh(laptop, ["sparse-checkout", "set", mode, mode === "--cone" ? "a" : "/a/"]);
      assert.isFalse(yield* fileSystem.exists(path.join(laptop, "b")));
      return write;
    });

  it.effect.each([
    { mode: "--cone", box: "whole", index: "full" },
    { mode: "--cone", box: "whole", index: "sparse" },
    { mode: "--no-cone", box: "whole", index: "full" },
    { mode: "--no-cone", box: "sparse", index: "full" },
  ] as const)("carries changes outside sparse patterns ($mode, $index index, $box box)", (setup) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        const write = yield* sparseLaptop(laptop, setup.mode);
        if (setup.index === "sparse") {
          yield* sh(laptop, ["sparse-checkout", "reapply", "--sparse-index"]);
        }
        yield* sh(box, ["pull", "--quiet"]);
        if (setup.box === "sparse") yield* sh(box, ["sparse-checkout", "set", "--no-cone", "/a/"]);

        yield* write("a/x", "edited in view\n");
        yield* write("b/edited", "edited out of view\n");
        yield* write("b/日本 [x]", "odd, edited\n");
        yield* write("b/new 日本 [!x]", "new\n");
        yield* write("b/-n", "looks like an option\n");
        // Restored by hand, then deleted without staging that.
        yield* write("b/gone", "b/gone\n");
        yield* sh(laptop, ["add", "--sparse", "b/gone"]);
        yield* fileSystem.remove(path.join(laptop, "b/gone"));
        yield* sh(laptop, ["rm", "--quiet", "--sparse", "b/d/rm-staged", "b/moved"]);
        yield* write("b/renamed", "b/moved\n");
        yield* sh(laptop, ["add", "--sparse", "b/renamed"]);
        // Staged, then taken out of view again: only the index has it.
        yield* write("b/staged", "only staged\n");
        yield* sh(laptop, ["add", "--sparse", "b/staged"]);
        yield* sh(laptop, ["update-index", "--skip-worktree", "b/staged"]);
        yield* fileSystem.remove(path.join(laptop, "b/staged"));
        for (let index = 0; index < 1200; index++) yield* write(`b/many/${index}`, `${index}\n`);

        const before = yield* status(laptop);
        const flagsBefore = yield* sh(laptop, ["ls-files", "-t", "--stage"]);
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "out", outDir });
        assert.deepEqual(yield* status(laptop), before);
        assert.equal(yield* sh(laptop, ["ls-files", "-t", "--stage"]), flagsBefore);

        const worktree = path.join(root, "box-worktree");
        yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "out",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        // The same changes, staged and not, and nothing the laptop left out shows as deleted.
        assert.deepEqual(yield* status(worktree), before);
        assert.include(before, " D b/gone");
        assert.include(before, "M  b/staged");
        const read = (file: string) => fileSystem.readFileString(path.join(worktree, file));
        assert.equal(yield* read("a/x"), "edited in view\n");
        assert.equal(yield* read("b/edited"), "edited out of view\n");
        assert.equal(yield* read("b/日本 [x]"), "odd, edited\n");
        assert.equal(yield* read("b/new 日本 [!x]"), "new\n");
        assert.equal(yield* read("b/-n"), "looks like an option\n");
        assert.equal(yield* read("b/renamed"), "b/moved\n");
        assert.equal(yield* read("b/staged"), "only staged\n");
        assert.equal(yield* read("b/left"), "b/left\n");
        assert.equal(yield* read("c/left"), "c/left\n");
        assert.equal(yield* read("b/many/1199"), "1199\n");
        for (const file of ["b/gone", "b/moved", "b/d/rm-staged"]) {
          assert.isFalse(yield* fileSystem.exists(path.join(worktree, file)), file);
        }
      }),
    ),
  );

  it.effect("carries a staged deletion inside a folder a sparse index folds away", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir } = yield* repos;
        yield* sparseLaptop(laptop, "--cone");
        yield* sh(laptop, ["rm", "--quiet", "--cached", "--sparse", "b/left"]);
        yield* sh(laptop, ["sparse-checkout", "reapply", "--sparse-index"]);
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "folded", outDir });
        assert.equal(
          yield* sh(laptop, ["diff", "--name-status", packed.tip, packed.snapshot]),
          "D\tb/left",
        );
      }),
    ),
  );

  it.effect("reads only the changed files of a sparse checkout when packing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir, root } = yield* repos;
        const write = yield* sparseLaptop(laptop, "--no-cone");
        yield* write("a/y", "unchanged\n");
        yield* sh(laptop, ["add", "a/y"]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "another file"]);
        // Older than the index, so Git may trust what it recorded about them.
        for (const file of ["a/x", "a/y"]) {
          yield* fileSystem.utimes(path.join(laptop, file), 1_000_000_000, 1_000_000_000);
        }
        yield* sh(laptop, ["update-index", "--refresh"]);
        const read = path.join(root, "read.log").replaceAll("\\", "/");
        yield* fileSystem.writeFileString(read, "");
        yield* sh(laptop, ["config", "filter.log.clean", `echo %f >> '${read}'; cat`]);
        yield* fileSystem.writeFileString(
          path.join(laptop, ".git", "info", "attributes"),
          "a/* filter=log\n",
        );
        yield* write("a/x", "edited in view\n");
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "cached", outDir });
        assert.equal(
          yield* sh(laptop, ["diff", "--name-status", packed.tip, packed.snapshot]),
          "M\ta/x",
        );
        assert.notInclude(yield* fileSystem.readFileString(read), "a/y");
      }),
    ),
  );

  it.effect("keeps the source checkout's split index readable after packing", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir } = yield* repos;
        yield* sh(laptop, ["config", "core.splitIndex", "true"]);
        yield* sh(laptop, ["config", "splitIndex.sharedIndexExpire", "now"]);
        yield* sh(laptop, ["config", "splitIndex.maxPercentChange", "0"]);
        yield* sh(laptop, ["update-index", "--split-index"]);
        yield* fileSystem.writeFileString(
          path.join(laptop, "app.ts"),
          "export const version = 2;\n",
        );
        yield* handoff.pack({ cwd: laptop, handoffId: "split-index", outDir });
        assert.deepEqual(yield* status(laptop), [" M app.ts"]);
      }),
    ),
  );

  // macOS and Windows cannot hold such a name on disk.
  it.effect.skipIf(HostProcess.Platform.defaultValue() !== "linux")(
    "leaves a file outside sparse patterns alone when its name is not UTF-8",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { laptop, box, outDir, root } = yield* repos;
          const oddNames = ['"b/caf\\351"', '"b/caf\\351 edited"', '"b/caf\\351 staged "'];
          const stage = (content: string, names: ReadonlyArray<string>) =>
            Effect.gen(function* () {
              const oid = yield* sh(laptop, ["rev-parse", `HEAD:${content}`]);
              const processes = yield* VcsProcess.VcsProcess;
              yield* processes.run({
                operation: "HandoffGit.test",
                command: "git",
                cwd: laptop,
                args: ["update-index", "--add", "--index-info"],
                stdin: names.map((name) => `100644 ${oid}\t${name}\n`).join(""),
              });
            });
          yield* stage("app.ts", oddNames);
          yield* sh(laptop, ["commit", "--quiet", "-m", "odd names"]);
          yield* sh(laptop, ["reset", "--quiet", "--hard"]);
          const write = yield* sparseLaptop(laptop, "--no-cone");
          yield* sh(box, ["pull", "--quiet"]);
          yield* write("a/x", "edited in view\n");
          yield* write("b/new", "new\n");
          NodeFS.writeFileSync(
            Buffer.concat([
              Buffer.from(`${laptop}/b/caf`),
              Buffer.from([0xe9]),
              Buffer.from(" edited"),
            ]),
            "edited out of view\n",
          );
          // Only the index has this one's change.
          yield* stage("old.ts", ['"b/caf\\351 staged "']);
          yield* sh(laptop, ["sparse-checkout", "reapply"]);
          const before = yield* status(laptop);

          const packed = yield* handoff.pack({ cwd: laptop, handoffId: "odd", outDir });
          const worktree = path.join(root, "box-worktree");
          yield* handoff.apply({
            repoRoot: box,
            worktreePath: worktree,
            handoffId: "odd",
            bundlePath: packed.bundlePath,
            branch: packed.branch,
            tip: packed.tip,
            snapshot: packed.snapshot,
          });
          assert.deepEqual(yield* status(worktree), before);
          assert.deepEqual(before, [
            ' M "b/caf\\351 edited"',
            " M a/x",
            "?? b/new",
            'M  "b/caf\\351 staged "',
          ]);
          assert.equal(yield* fileSystem.readFileString(path.join(worktree, "b/new")), "new\n");
        }),
      ),
  );

  it.effect("does not delete files whose skip bit outlived the sparse setting", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir } = yield* repos;
        const write = yield* sparseLaptop(laptop, "--no-cone");
        yield* sh(laptop, ["config", "--worktree", "core.sparseCheckout", "false"]);
        yield* write("a/x", "edited in view\n");
        // Without the setting, Git goes by the bit alone and does not show this edit.
        yield* write("b/edited", "edited behind the bit\n");
        assert.deepEqual(yield* status(laptop), [" M a/x"]);
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "bits", outDir });
        assert.equal(
          yield* sh(laptop, ["diff", "--name-status", packed.tip, packed.snapshot]),
          "M\ta/x\nM\tb/edited",
        );
      }),
    ),
  );

  it.effect("names the files a sparse checkout left out when a new file takes their place", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir } = yield* repos;
        const write = yield* sparseLaptop(laptop, "--no-cone");
        yield* write("c", "a file where a folder was left out\n");
        const refused = yield* handoff
          .pack({ cwd: laptop, handoffId: "taken", outDir })
          .pipe(Effect.flip);
        assert.include(refused.message, "in the way of new ones: c/left, c/日本. Rename");
      }),
    ),
  );

  it.effect("refuses a sparse checkout that has no index to tell deleted files by", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir } = yield* repos;
        yield* sparseLaptop(laptop, "--no-cone");
        yield* fileSystem.remove(path.join(laptop, ".git", "index"));
        const refused = yield* handoff
          .pack({ cwd: laptop, handoffId: "bare", outDir })
          .pipe(Effect.flip);
        assert.include(refused.message, "has no Git index");
      }),
    ),
  );

  it.effect("refuses to move a thread mid-merge and keeps the conflict", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir } = yield* repos;
        const app = path.join(laptop, "app.ts");
        yield* sh(laptop, ["checkout", "-qb", "incoming"]);
        yield* fileSystem.writeFileString(app, "export const version = 2;\n");
        yield* sh(laptop, ["commit", "-qam", "incoming change"]);
        yield* sh(laptop, ["checkout", "-qb", "fix/login", "main"]);
        yield* fileSystem.writeFileString(app, "export const version = 3;\n");
        yield* sh(laptop, ["commit", "-qam", "local change"]);
        yield* Effect.exit(sh(laptop, ["merge", "-q", "incoming"]));
        const unmerged = yield* sh(laptop, ["ls-files", "--unmerged"]);
        assert.include(unmerged, "app.ts");

        const refused = yield* Effect.flip(
          handoff.pack({ cwd: laptop, handoffId: "unresolved-merge", outDir }),
        );
        assert.match(refused.message, /Resolve the merge conflicts in app\.ts, then move again\./);
        assert.equal(yield* sh(laptop, ["ls-files", "--unmerged"]), unmerged);
      }),
    ),
  );

  it.effect("refuses files inside an uninitialized orphan gitlink directory", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir } = yield* repos;
        const orphanSha = yield* sh(laptop, ["rev-parse", "HEAD"]);
        const orphanDir = path.join(laptop, "orphan");
        yield* fileSystem.makeDirectory(orphanDir);
        yield* sh(laptop, ["update-index", "--add", "--cacheinfo", `160000,${orphanSha},orphan`]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "Add orphan gitlink"]);
        yield* fileSystem.writeFileString(path.join(orphanDir, "draft.ts"), "export {};\n");

        const refused = yield* Effect.flip(
          handoff.pack({ cwd: laptop, handoffId: "nonempty-orphan", outDir }),
        );
        assert.match(refused.message, /Submodule orphan is not initialized but contains files/);
      }),
    ),
  );

  it.effect("refuses an LFS pointer added to the workspace", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir } = yield* repos;
        yield* fileSystem.writeFileString(
          path.join(laptop, "asset.bin"),
          `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 123\n`,
        );
        const refused = yield* Effect.flip(
          handoff.pack({ cwd: laptop, handoffId: "lfs-pointer", outDir }),
        );
        assert.match(refused.message, /Git LFS files/);
      }),
    ),
  );

  it.effect(
    "moves pushed submodule and nested submodule pins without mutating shared config, and rolls back cleanly",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { root, laptop, box, outDir } = yield* repos;
          const baseUrl = yield* serveGitRoot(root);
          const inner = yield* makeHttpSubmodule(root, baseUrl, "inner", {
            "inner.ts": "export const inner = 1;\n",
          });
          const outer = yield* makeHttpSubmodule(root, baseUrl, "outer", {
            "outer.ts": "export const outer = 1;\n",
          });
          yield* sh(outer.seed, ["submodule", "add", "--quiet", inner.url, "nested"]);
          yield* sh(outer.seed, ["commit", "--quiet", "-m", "Add nested submodule"]);
          yield* sh(outer.seed, ["push", "--quiet", "origin", "main"]);
          yield* sh(outer.bare, ["--git-dir=.", "update-server-info"]);

          yield* sh(laptop, ["checkout", "--quiet", "-b", "with-module"]);
          yield* sh(laptop, ["submodule", "add", "--quiet", outer.url, "module"]);
          // Mix in an unchanged orphan gitlink in the same repo so bare submodule init would fail.
          const orphanSha = yield* sh(laptop, ["rev-parse", "HEAD"]);
          yield* fileSystem.makeDirectory(path.join(laptop, "orphan", "sub"), { recursive: true });
          yield* sh(laptop, [
            "update-index",
            "--add",
            "--cacheinfo",
            `160000,${orphanSha},orphan/sub`,
          ]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Add submodule and orphan"]);
          yield* sh(laptop, [
            "submodule",
            "update",
            "--init",
            "--recursive",
            "--quiet",
            "--",
            "module",
          ]);

          // Push a newer commit to outer, check it out on laptop without committing in parent.
          yield* fileSystem.writeFileString(
            path.join(outer.seed, "outer.ts"),
            "export const outer = 2;\n",
          );
          yield* sh(outer.seed, ["commit", "--quiet", "-am", "bump outer"]);
          yield* sh(outer.seed, ["push", "--quiet", "origin", "main"]);
          yield* sh(outer.bare, ["--git-dir=.", "update-server-info"]);
          const moduleDir = path.join(laptop, "module");
          yield* sh(moduleDir, ["pull", "--quiet", "origin", "main"]);
          const bumped = yield* sh(moduleDir, ["rev-parse", "HEAD"]);
          yield* sh(moduleDir, ["config", "status.showStash", "true"]);
          yield* fileSystem.writeFileString(path.join(moduleDir, "outer.ts"), "saved for later\n");
          yield* sh(moduleDir, ["stash", "push", "--quiet"]);

          const boxConfigBefore = yield* fileSystem.readFileString(
            path.join(box, ".git", "config"),
          );
          const packed = yield* handoff.pack({ cwd: laptop, handoffId: "module", outDir });
          const worktree = path.join(root, "box-worktree");
          const applied = yield* handoff.apply({
            repoRoot: box,
            worktreePath: worktree,
            handoffId: "module",
            bundlePath: packed.bundlePath,
            branch: packed.branch,
            tip: packed.tip,
            snapshot: packed.snapshot,
          });
          assert.equal(yield* sh(path.join(worktree, "module"), ["rev-parse", "HEAD"]), bumped);
          assert.equal(
            yield* fileSystem.readFileString(path.join(worktree, "module", "outer.ts")),
            "export const outer = 2;\n",
          );
          assert.equal(
            yield* fileSystem.readFileString(path.join(worktree, "module", "nested", "inner.ts")),
            "export const inner = 1;\n",
          );
          assert.deepEqual(yield* status(worktree), [" M module"]);
          assert.equal(
            yield* fileSystem.readFileString(path.join(box, ".git", "config")),
            boxConfigBefore,
          );
          yield* applied.undo;
          assert.isFalse(yield* fileSystem.exists(worktree));
          assert.equal(yield* sh(box, ["for-each-ref", "refs/heads/with-module"]), "");
          assert.equal(
            yield* fileSystem.readFileString(path.join(box, ".git", "config")),
            boxConfigBefore,
          );
        }),
      ),
  );

  it.effect(
    "refuses dirty top-level and nested submodules even from a subdirectory or under ignore config",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { root, laptop, outDir } = yield* repos;
          const baseUrl = yield* serveGitRoot(root);
          const inner = yield* makeHttpSubmodule(root, baseUrl, "dirty-inner", {
            "inner.ts": "export const inner = 1;\n",
          });
          const outer = yield* makeHttpSubmodule(root, baseUrl, "dirty-outer", {
            "outer.ts": "export const outer = 1;\n",
          });
          yield* sh(outer.seed, ["submodule", "add", "--quiet", inner.url, "nested"]);
          yield* sh(outer.seed, ["config", "-f", ".gitmodules", "submodule.nested.ignore", "all"]);
          yield* sh(outer.seed, ["commit", "--quiet", "-m", "Add ignored nested submodule"]);
          yield* sh(outer.seed, ["push", "--quiet", "origin", "main"]);
          yield* sh(outer.bare, ["--git-dir=.", "update-server-info"]);

          yield* sh(laptop, ["submodule", "add", "--quiet", outer.url, "module"]);
          const subpkg = path.join(laptop, "packages");
          yield* fileSystem.makeDirectory(subpkg);
          yield* fileSystem.writeFileString(path.join(subpkg, "pkg.ts"), "export {};\n");
          yield* sh(laptop, ["add", "packages/pkg.ts"]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Add module and subdir"]);
          yield* sh(laptop, ["submodule", "update", "--init", "--recursive", "--quiet"]);

          const moduleDir = path.join(laptop, "module");
          yield* sh(moduleDir, ["config", "status.showUntrackedFiles", "no"]);
          yield* fileSystem.writeFileString(path.join(moduleDir, "draft.ts"), "export {};\n");
          // Packing from a sibling subdirectory must still inspect repo-root submodules.
          const dirtyFromSubdir = yield* Effect.flip(
            handoff.pack({ cwd: subpkg, handoffId: "dirty-subdir", outDir }),
          );
          assert.match(dirtyFromSubdir.message, /Submodule module has uncommitted changes/);
          assert.match(dirtyFromSubdir.message, /Commit and push/);
          yield* fileSystem.remove(path.join(moduleDir, "draft.ts"));

          yield* fileSystem.writeFileString(
            path.join(moduleDir, "nested", "draft.ts"),
            "export {};\n",
          );
          const dirtyNested = yield* Effect.flip(
            handoff.pack({ cwd: subpkg, handoffId: "dirty-nested", outDir }),
          );
          assert.match(dirtyNested.message, /Submodule module\/nested has uncommitted changes/);
        }),
      ),
  );

  it.effect(
    "refuses staged submodule pin changes and removals that differ from the working tree, while allowing unstaged deletions",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { root, laptop, box, outDir } = yield* repos;
          const baseUrl = yield* serveGitRoot(root);
          const sub = yield* makeHttpSubmodule(root, baseUrl, "staged-sub", {
            "lib.ts": "export const v = 1;\n",
          });

          yield* sh(laptop, ["submodule", "add", "--quiet", sub.url, "lib"]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Pin v1"]);
          yield* sh(laptop, ["checkout", "--quiet", "-b", "bump"]);
          yield* fileSystem.writeFileString(path.join(sub.seed, "lib.ts"), "export const v = 2;\n");
          yield* sh(sub.seed, ["commit", "--quiet", "-am", "v2"]);
          yield* sh(sub.seed, ["push", "--quiet", "origin", "main"]);
          yield* sh(sub.bare, ["--git-dir=.", "update-server-info"]);
          yield* sh(path.join(laptop, "lib"), ["pull", "--quiet", "origin", "main"]);
          yield* sh(laptop, ["add", "lib"]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Pin v2"]);
          const bumpCommit = yield* sh(laptop, ["rev-parse", "HEAD"]);

          // Staged pin change while initialized checkout stays on v1.
          yield* sh(laptop, ["checkout", "--quiet", "main"]);
          yield* sh(laptop, ["submodule", "update", "--quiet", "--", "lib"]);
          yield* sh(laptop, ["cherry-pick", "--no-commit", bumpCommit]);
          const refusedInit = yield* Effect.flip(
            handoff.pack({ cwd: laptop, handoffId: "staged-init", outDir }),
          );
          assert.match(
            refusedInit.message,
            /Submodule lib has a staged commit change that differs from its working tree/,
          );

          // Same staged pin change after deinitializing the submodule.
          yield* sh(laptop, ["reset", "--quiet", "--", "lib"]);
          yield* sh(laptop, ["submodule", "deinit", "--force", "--quiet", "--", "lib"]);
          yield* sh(laptop, ["cherry-pick", "--no-commit", bumpCommit]);
          const refusedUninit = yield* Effect.flip(
            handoff.pack({ cwd: laptop, handoffId: "staged-uninit", outDir }),
          );
          assert.match(
            refusedUninit.message,
            /Submodule lib has a staged commit change that differs from its working tree/,
          );

          // Staged removal (`git rm --cached`) while initialized directory remains on disk.
          yield* sh(laptop, ["reset", "--quiet", "--", "lib"]);
          yield* sh(laptop, ["submodule", "update", "--init", "--quiet", "--", "lib"]);
          yield* sh(laptop, ["rm", "--cached", "--quiet", "lib"]);
          const refusedCachedRm = yield* Effect.flip(
            handoff.pack({ cwd: laptop, handoffId: "staged-rm", outDir }),
          );
          assert.match(
            refusedCachedRm.message,
            /Submodule lib is staged for removal while its directory remains/,
          );

          // Ordinary unstaged directory deletion (index still matches HEAD) is allowed.
          yield* sh(laptop, ["reset", "--quiet", "--", "lib"]);
          yield* sh(laptop, ["checkout", "--quiet", "-b", "unstaged-delete"]);
          yield* fileSystem.remove(path.join(laptop, "lib"), { recursive: true });
          const packedDelete = yield* handoff.pack({
            cwd: laptop,
            handoffId: "unstaged-delete",
            outDir,
          });
          const worktree = path.join(root, "wt-unstaged-delete");
          yield* handoff.apply({
            repoRoot: box,
            worktreePath: worktree,
            handoffId: "unstaged-delete",
            bundlePath: packedDelete.bundlePath,
            branch: packedDelete.branch,
            tip: packedDelete.tip,
            snapshot: packedDelete.snapshot,
          });
          assert.deepEqual(yield* status(worktree), [" D lib"]);
        }),
      ),
  );

  it.effect("refuses a submodule containing a Git LFS pointer on pack and apply", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { root, laptop, box, outDir } = yield* repos;
        const baseUrl = yield* serveGitRoot(root);
        const lfsSub = yield* makeHttpSubmodule(root, baseUrl, "lfs-sub", {
          "asset.bin": `version https://git-lfs.github.com/spec/v1\r\noid sha256:${"b".repeat(64)}\r\nsize 42\r\n`,
        });

        yield* sh(laptop, ["checkout", "--quiet", "-b", "with-lfs-sub"]);
        yield* sh(laptop, ["submodule", "add", "--quiet", lfsSub.url, "assets"]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "Add LFS submodule"]);

        const refusedPack = yield* Effect.flip(
          handoff.pack({ cwd: laptop, handoffId: "lfs-sub-pack", outDir }),
        );
        assert.match(refusedPack.message, /Git LFS files/);

        // Even if uninitialized on the sender, apply rejects the submodule's LFS pointer and rolls back.
        yield* sh(laptop, ["submodule", "deinit", "--force", "--quiet", "--", "assets"]);
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "lfs-sub-apply", outDir });
        const worktree = path.join(root, "wt-lfs-sub");
        const refusedApply = yield* Effect.flip(
          handoff.apply({
            repoRoot: box,
            worktreePath: worktree,
            handoffId: "lfs-sub-apply",
            bundlePath: packed.bundlePath,
            branch: packed.branch,
            tip: packed.tip,
            snapshot: packed.snapshot,
          }),
        );
        assert.match(refusedApply.message, /Git LFS files/);
        assert.isFalse(yield* fileSystem.exists(worktree));
      }),
    ),
  );

  it.effect("finds an LFS pointer among many files in one pass, but not in one quoting it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const processes = yield* VcsProcess.VcsProcess;
        const contentReads: Array<string> = [];
        const handoff = yield* HandoffGit.HandoffGit.pipe(
          Effect.provide(
            Layer.fresh(HandoffGit.layer).pipe(
              Layer.provide(
                Layer.succeed(
                  VcsProcess.VcsProcess,
                  VcsProcess.VcsProcess.of({
                    run: (input) => {
                      const reads = input.args.find((arg) => arg === "grep" || arg === "--batch");
                      if (reads !== undefined) contentReads.push(reads);
                      return processes.run(input);
                    },
                  }),
                ),
              ),
            ),
          ),
        );
        const { laptop, outDir } = yield* repos;
        const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"c".repeat(64)}\nsize 42\n`;
        yield* fileSystem.makeDirectory(path.join(laptop, "many"));
        for (let index = 0; index < 300; index++) {
          yield* fileSystem.writeFileString(
            path.join(laptop, "many", `${index}.ts`),
            `export const n = ${index};\n`,
          );
        }
        // A pointer is under 1024 bytes, so a larger file quoting one is not a pointer.
        yield* fileSystem.writeFileString(
          path.join(laptop, "lfs-notes.md"),
          `${pointer}${"padding\n".repeat(200)}`,
        );
        yield* fileSystem.writeFileString(path.join(laptop, "zz-pointer.bin"), pointer);

        const refused = yield* Effect.flip(
          handoff.pack({ cwd: laptop, handoffId: "lfs-batched", outDir }),
        );
        assert.match(refused.message, /Git LFS files/);
        assert.lengthOf(contentReads, 1);

        yield* fileSystem.remove(path.join(laptop, "zz-pointer.bin"));
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "lfs-quoted", outDir });
        assert.isTrue(packed.bundleBytes > 0);
      }),
    ),
  );

  it.effect(
    "refuses unpushed submodule commits on pack and rolls back unreachable pins on the receiver",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { root, laptop, box, outDir } = yield* repos;
          const baseUrl = yield* serveGitRoot(root);
          const nested = yield* makeHttpSubmodule(root, baseUrl, "unpushed-nested", {
            "leaf.ts": "export const leaf = 1;\n",
          });
          const sub = yield* makeHttpSubmodule(root, baseUrl, "unpushed-sub", {
            "lib.ts": "export const lib = 1;\n",
          });
          yield* sh(sub.seed, ["submodule", "add", "--quiet", nested.url, "leaf"]);
          yield* sh(sub.seed, ["commit", "--quiet", "-m", "Add nested leaf"]);
          yield* sh(sub.seed, ["push", "--quiet", "origin", "main"]);
          yield* sh(sub.bare, ["--git-dir=.", "update-server-info"]);

          yield* sh(laptop, ["checkout", "--quiet", "-b", "unpushed-module"]);
          yield* sh(laptop, ["submodule", "add", "--quiet", sub.url, "lib"]);
          yield* sh(laptop, ["submodule", "update", "--init", "--recursive", "--quiet"]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Add lib"]);

          // A local-only commit inside a nested submodule is refused during pack even when
          // committed in the outer submodule, so Top-level / Skip cannot record an unpushed pin.
          const libDir = path.join(laptop, "lib");
          const leafDir = path.join(libDir, "leaf");
          yield* fileSystem.writeFileString(
            path.join(leafDir, "leaf.ts"),
            "export const leaf = 2;\n",
          );
          yield* sh(leafDir, ["commit", "--quiet", "-am", "local-only nested commit"]);
          const nestedLocalSha = yield* sh(leafDir, ["rev-parse", "HEAD"]);
          yield* sh(libDir, ["add", "leaf"]);
          yield* sh(libDir, ["commit", "--quiet", "-m", "Bump leaf to unpushed"]);
          yield* sh(libDir, ["push", "--quiet", sub.bare, "HEAD:main"]);
          yield* sh(sub.bare, ["--git-dir=.", "update-server-info"]);
          yield* sh(libDir, ["fetch", "--quiet", "origin"]);
          yield* sh(laptop, ["add", "lib"]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Bump lib"]);

          const refusedNested = yield* Effect.flip(
            handoff.pack({ cwd: laptop, handoffId: "unpushed-nested", outDir }),
          );
          assert.match(
            refusedNested.message,
            new RegExp(`Submodule lib/leaf is at commit ${nestedLocalSha.slice(0, 12)}`),
          );
          assert.match(refusedNested.message, /not on any remote tracking branch/);

          // Push nested so we can test a top-level local-only commit (even with a local-only tag)
          // committed on the branch.
          yield* sh(leafDir, ["push", "--quiet", nested.bare, "HEAD:main"]);
          yield* sh(nested.bare, ["--git-dir=.", "update-server-info"]);
          yield* sh(leafDir, ["fetch", "--quiet", "origin"]);
          yield* fileSystem.writeFileString(path.join(libDir, "lib.ts"), "export const lib = 2;\n");
          yield* sh(libDir, ["commit", "--quiet", "-am", "local-only commit"]);
          yield* sh(libDir, [
            "-c",
            "tag.gpgSign=false",
            "-c",
            "tag.forceSignAnnotated=false",
            "tag",
            "local-only-tag",
          ]);
          const localSha = yield* sh(libDir, ["rev-parse", "HEAD"]);
          yield* sh(laptop, ["add", "lib"]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Commit local-only lib pin"]);

          const refusedTop = yield* Effect.flip(
            handoff.pack({ cwd: laptop, handoffId: "unpushed-top", outDir }),
          );
          assert.match(
            refusedTop.message,
            new RegExp(`Submodule lib is at commit ${localSha.slice(0, 12)}`),
          );
          assert.match(refusedTop.message, /not on any remote tracking branch/);

          // If the commit was pushed only to another remote the destination does not use,
          // packing succeeds and the receiver still refuses and rolls back everything cleanly.
          const forkBare = path.join(root, "unpushed-sub-fork.git");
          yield* sh(root, ["init", "--quiet", "--bare", "--initial-branch=main", forkBare]);
          yield* sh(libDir, ["remote", "add", "fork", forkBare]);
          yield* sh(libDir, ["push", "--quiet", "fork", "HEAD:main"]);

          const boxConfigBefore = yield* fileSystem.readFileString(
            path.join(box, ".git", "config"),
          );
          const packed = yield* handoff.pack({ cwd: laptop, handoffId: "unpushed-sub", outDir });
          const worktree = path.join(root, "box-unpushed-wt");
          const failed = yield* Effect.flip(
            handoff.apply({
              repoRoot: box,
              worktreePath: worktree,
              handoffId: "unpushed-sub",
              bundlePath: packed.bundlePath,
              branch: packed.branch,
              tip: packed.tip,
              snapshot: packed.snapshot,
            }),
          );
          assert.match(
            failed.message,
            new RegExp(`Submodule lib at commit ${localSha.slice(0, 12)}`),
          );
          assert.match(failed.message, /Push the submodule commits/);
          assert.isFalse(yield* fileSystem.exists(worktree));
          assert.equal(yield* sh(box, ["for-each-ref", "refs/heads/unpushed-module"]), "");
          assert.equal(yield* sh(box, ["for-each-ref", "refs/t3code"]), "");
          assert.equal(
            yield* fileSystem.readFileString(path.join(box, ".git", "config")),
            boxConfigBefore,
          );
        }),
      ),
  );

  it.effect("moves an uncommitted first submodule add when HEAD has no .gitmodules", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { root, laptop, box, outDir } = yield* repos;
        const baseUrl = yield* serveGitRoot(root);
        const sub = yield* makeHttpSubmodule(root, baseUrl, "first-sub", {
          "hello.ts": "export const hi = true;\n",
        });

        yield* sh(laptop, ["checkout", "--quiet", "-b", "add-first-sub"]);
        yield* sh(laptop, ["submodule", "add", "--quiet", sub.url, "first"]);
        const subSha = yield* sh(path.join(laptop, "first"), ["rev-parse", "HEAD"]);

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "first-sub", outDir });
        const worktree = path.join(root, "wt-first");
        yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "first-sub",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(yield* sh(path.join(worktree, "first"), ["rev-parse", "HEAD"]), subSha);
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "first", "hello.ts")),
          "export const hi = true;\n",
        );
      }),
    ),
  );

  it.effect(
    "refuses uncommitted submodule changes when destination worktreeSubmodules is none",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { root, laptop, box, outDir } = yield* repos;
          const baseUrl = yield* serveGitRoot(root);
          const sub = yield* makeHttpSubmodule(root, baseUrl, "skip-sub", {
            "hello.ts": "export const hi = true;\n",
          });

          yield* sh(laptop, ["checkout", "--quiet", "-b", "skip-sub"]);
          yield* sh(laptop, ["submodule", "add", "--quiet", sub.url, "first"]);
          const packed = yield* handoff.pack({ cwd: laptop, handoffId: "skip-sub", outDir });

          const skipped = yield* Effect.flip(
            handoff.apply({
              repoRoot: box,
              worktreePath: path.join(root, "wt-skip"),
              handoffId: "skip-sub",
              bundlePath: packed.bundlePath,
              branch: packed.branch,
              tip: packed.tip,
              snapshot: packed.snapshot,
              submodules: "none",
            }),
          );
          assert.match(skipped.message, /worktree submodules are set to Skip/);
          assert.isFalse(yield* fileSystem.exists(path.join(root, "wt-skip")));
        }),
      ),
  );

  it.effect(
    "skips submodules configured with update = none in .gitmodules or local config, including nested submodules, and refuses uncommitted changes to them",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { root, laptop, box, outDir } = yield* repos;
          const baseUrl = yield* serveGitRoot(root);
          const optional = yield* makeHttpSubmodule(root, baseUrl, "opt-sub", {
            "opt.ts": "export const opt = 1;\n",
          });
          const nestedSkipped = yield* makeHttpSubmodule(root, baseUrl, "nested-opt", {
            "nested.ts": "export const nested = 1;\n",
          });
          const outer = yield* makeHttpSubmodule(root, baseUrl, "outer-sub", {
            "outer.ts": "export const outer = 1;\n",
          });
          yield* sh(outer.seed, ["submodule", "add", "--quiet", nestedSkipped.url, "nested-opt"]);
          yield* sh(outer.seed, [
            "config",
            "-f",
            ".gitmodules",
            "submodule.nested-opt.update",
            "none",
          ]);
          yield* sh(outer.seed, ["add", ".gitmodules"]);
          yield* sh(outer.seed, ["commit", "--quiet", "-m", "Add opt-in nested submodule"]);
          yield* sh(outer.seed, ["push", "--quiet", "origin", "main"]);
          yield* sh(outer.bare, ["--git-dir=.", "update-server-info"]);

          // Commit both submodules on main and push so box trusts their declarations in HEAD.
          yield* sh(laptop, ["submodule", "add", "--quiet", optional.url, "vendor/opt"]);
          yield* sh(laptop, ["config", "-f", ".gitmodules", "submodule.vendor/opt.update", "none"]);
          yield* sh(laptop, ["submodule", "add", "--quiet", outer.url, "outer"]);
          yield* sh(laptop, ["add", ".gitmodules"]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Add opt-in and active submodules"]);
          yield* sh(laptop, ["push", "--quiet", "origin", "main"]);
          yield* sh(box, ["pull", "--ff-only", "--quiet", "origin", "main"]);

          // Deinitialize optional submodule on sender and make a normal edit on a feature branch.
          yield* sh(laptop, ["checkout", "--quiet", "-b", "opt-none"]);
          yield* sh(laptop, ["submodule", "deinit", "--force", "--quiet", "--", "vendor/opt"]);
          yield* fileSystem.writeFileString(path.join(laptop, "work.txt"), "ok\n");
          const packed = yield* handoff.pack({ cwd: laptop, handoffId: "opt-none", outDir });

          // 1. Default recursive apply skips both top-level and nested `update = none` submodules.
          const wtDefault = path.join(root, "wt-opt-default");
          yield* handoff.apply({
            repoRoot: box,
            worktreePath: wtDefault,
            handoffId: "opt-none",
            bundlePath: packed.bundlePath,
            branch: packed.branch,
            tip: packed.tip,
            snapshot: packed.snapshot,
            submodules: "recursive",
          });
          assert.isFalse(yield* fileSystem.exists(path.join(wtDefault, "vendor", "opt", ".git")));
          assert.isTrue(yield* fileSystem.exists(path.join(wtDefault, "outer", ".git")));
          assert.isFalse(
            yield* fileSystem.exists(path.join(wtDefault, "outer", "nested-opt", ".git")),
          );

          // 2. Local config `update = none` (here via an included file) skips an active submodule; `update = checkout` opts in.
          const included = path.join(root, "box-included.config");
          yield* sh(box, ["config", "-f", included, "submodule.outer.update", "none"]);
          yield* sh(box, ["config", "--local", "include.path", included]);
          yield* sh(box, ["config", "--local", "submodule.vendor/opt.update", "checkout"]);
          const wtLocal = path.join(root, "wt-opt-local");
          yield* handoff.apply({
            repoRoot: box,
            worktreePath: wtLocal,
            handoffId: "opt-none",
            bundlePath: packed.bundlePath,
            branch: null,
            tip: packed.tip,
            snapshot: packed.snapshot,
            submodules: "recursive",
          });
          assert.isTrue(yield* fileSystem.exists(path.join(wtLocal, "vendor", "opt", ".git")));
          assert.isFalse(yield* fileSystem.exists(path.join(wtLocal, "outer", ".git")));
          yield* sh(box, ["config", "--local", "--unset", "include.path"]);
          yield* sh(box, ["config", "--local", "--unset", "submodule.vendor/opt.update"]);

          // 3. Uncommitted gitlink change to an `update = none` submodule is refused, not dropped.
          yield* sh(optional.seed, ["commit", "--allow-empty", "--quiet", "-m", "Bump opt"]);
          yield* sh(optional.seed, ["push", "--quiet", "origin", "main"]);
          yield* sh(optional.bare, ["--git-dir=.", "update-server-info"]);
          yield* sh(laptop, [
            "-c",
            "submodule.vendor/opt.update=checkout",
            "submodule",
            "update",
            "--init",
            "--quiet",
            "--",
            "vendor/opt",
          ]);
          yield* sh(path.join(laptop, "vendor", "opt"), ["fetch", "--quiet", "origin", "main"]);
          yield* sh(path.join(laptop, "vendor", "opt"), ["checkout", "--quiet", "origin/main"]);
          const packedDirtyPin = yield* handoff.pack({
            cwd: laptop,
            handoffId: "opt-none-dirty",
            outDir,
          });
          const refused = yield* Effect.flip(
            handoff.apply({
              repoRoot: box,
              worktreePath: path.join(root, "wt-opt-dirty"),
              handoffId: "opt-none-dirty",
              bundlePath: packedDirtyPin.bundlePath,
              branch: null,
              tip: packedDirtyPin.tip,
              snapshot: packedDirtyPin.snapshot,
              submodules: "recursive",
            }),
          );
          assert.match(refused.message, /update = none/);
          assert.isFalse(yield* fileSystem.exists(path.join(root, "wt-opt-dirty")));
        }),
      ),
  );

  it.effect(
    "refuses new or changed submodule URLs and untrusted nested submodules over fenced links",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { root, laptop, box, outDir } = yield* repos;
          const baseUrl = yield* serveGitRoot(root);
          const inner = yield* makeHttpSubmodule(root, baseUrl, "fenced-inner", {
            "in.ts": "export {};\n",
          });
          const outer = yield* makeHttpSubmodule(root, baseUrl, "fenced-outer", {
            "out.ts": "export {};\n",
          });

          // Newly added top-level submodule over a fenced link is refused.
          yield* sh(laptop, ["checkout", "--quiet", "-b", "fenced-new"]);
          yield* sh(laptop, ["submodule", "add", "--quiet", outer.url, "outer"]);
          const packedNew = yield* handoff.pack({ cwd: laptop, handoffId: "fenced-new", outDir });
          const refusedNew = yield* Effect.flip(
            handoff.apply({
              repoRoot: box,
              worktreePath: path.join(root, "wt-fenced-new"),
              handoffId: "fenced-new",
              bundlePath: packedNew.bundlePath,
              branch: packedNew.branch,
              tip: packedNew.tip,
              snapshot: packedNew.snapshot,
              fenced: true,
            }),
          );
          assert.match(refusedNew.message, /requires a full-access link/);
          assert.isFalse(yield* fileSystem.exists(path.join(root, "wt-fenced-new")));

          // Push the top-level submodule to origin so box trusts its URL, then verify a changed
          // submodule URL over a fenced link is refused.
          yield* sh(laptop, ["commit", "--quiet", "-m", "Add outer"]);
          yield* sh(laptop, ["push", "--quiet", "origin", "fenced-new:main"]);
          yield* sh(box, ["pull", "--quiet", "origin", "main"]);
          yield* sh(laptop, ["checkout", "--quiet", "-b", "fenced-url-change"]);
          yield* sh(laptop, ["config", "-f", ".gitmodules", "submodule.outer.url", inner.url]);
          const packedUrlChange = yield* handoff.pack({
            cwd: laptop,
            handoffId: "fenced-url-change",
            outDir,
          });
          const refusedUrlChange = yield* Effect.flip(
            handoff.apply({
              repoRoot: box,
              worktreePath: path.join(root, "wt-fenced-url-change"),
              handoffId: "fenced-url-change",
              bundlePath: packedUrlChange.bundlePath,
              branch: packedUrlChange.branch,
              tip: packedUrlChange.tip,
              snapshot: packedUrlChange.snapshot,
              fenced: true,
            }),
          );
          assert.match(refusedUrlChange.message, /requires a full-access link/);
          assert.isFalse(yield* fileSystem.exists(path.join(root, "wt-fenced-url-change")));
          yield* sh(laptop, ["checkout", "--quiet", "--", ".gitmodules"]);

          // Renaming a submodule while keeping the trusted URL must not redirect the clone to
          // another submodule's local URL override in box/.git/config.
          yield* sh(box, ["config", "--local", "submodule.private.url", inner.url]);
          yield* fileSystem.writeFileString(
            path.join(laptop, ".gitmodules"),
            `[submodule "private"]\n\tpath = outer\n\turl = ${outer.url}\n`,
          );
          const packedRename = yield* handoff.pack({
            cwd: laptop,
            handoffId: "fenced-rename",
            outDir,
          });
          const renameWorktree = path.join(root, "wt-fenced-rename");
          const appliedRename = yield* handoff.apply({
            repoRoot: box,
            worktreePath: renameWorktree,
            handoffId: "fenced-rename",
            bundlePath: packedRename.bundlePath,
            branch: packedRename.branch,
            tip: packedRename.tip,
            snapshot: packedRename.snapshot,
            fenced: true,
          });
          assert.equal(
            yield* sh(path.join(renameWorktree, "outer"), ["remote", "get-url", "origin"]),
            outer.url,
          );
          yield* appliedRename.undo;
          yield* sh(box, ["config", "--local", "--unset", "submodule.private.url"]);
          yield* sh(laptop, ["checkout", "--quiet", "--", ".gitmodules"]);

          // Now bump outer to a commit that introduces a nested submodule; fenced link must refuse.
          yield* sh(outer.seed, ["submodule", "add", "--quiet", inner.url, "nested"]);
          yield* sh(outer.seed, ["commit", "--quiet", "-m", "Add nested"]);
          yield* sh(outer.seed, ["push", "--quiet", "origin", "main"]);
          yield* sh(outer.bare, ["--git-dir=.", "update-server-info"]);
          yield* sh(path.join(laptop, "outer"), ["pull", "--quiet", "origin", "main"]);
          yield* sh(laptop, ["checkout", "--quiet", "-b", "fenced-nested"]);
          const packedNested = yield* handoff.pack({
            cwd: laptop,
            handoffId: "fenced-nested",
            outDir,
          });
          const refusedNested = yield* Effect.flip(
            handoff.apply({
              repoRoot: box,
              worktreePath: path.join(root, "wt-fenced-nested"),
              handoffId: "fenced-nested",
              bundlePath: packedNested.bundlePath,
              branch: packedNested.branch,
              tip: packedNested.tip,
              snapshot: packedNested.snapshot,
              fenced: true,
            }),
          );
          assert.match(refusedNested.message, /changed submodule commit.*full-access link/);
          assert.isFalse(yield* fileSystem.exists(path.join(root, "wt-fenced-nested")));
        }),
      ),
  );

  it.effect(
    "resolves relative submodule URLs against the destination remote and suppresses configured hooks during submodule checkout",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { root, outDir } = yield* repos;
          const baseUrl = yield* serveGitRoot(root);
          const relSub = yield* makeHttpSubmodule(root, baseUrl, "rel-sub", {
            "rel.ts": "export const rel = 42;\n",
          });
          // Use a non-`main` default branch to verify submodule hook probing handles any branch name.
          yield* sh(relSub.seed, ["branch", "-m", "main", "develop"]);
          yield* sh(relSub.seed, ["push", "--quiet", "origin", "develop"]);
          yield* sh(relSub.bare, ["--git-dir=.", "symbolic-ref", "HEAD", "refs/heads/develop"]);
          yield* sh(relSub.bare, ["--git-dir=.", "branch", "-D", "main"]);
          yield* sh(relSub.bare, ["--git-dir=.", "update-server-info"]);
          const originBare = path.join(root, "http-origin.git");
          const originSeed = path.join(root, "http-origin-seed");
          yield* fileSystem.makeDirectory(originSeed);
          yield* sh(root, ["init", "--quiet", "--bare", "--initial-branch=main", originBare]);
          yield* sh(originSeed, ["init", "--quiet", "--initial-branch=main"]);
          yield* fileSystem.writeFileString(
            path.join(originSeed, "app.ts"),
            "export const a = 1;\n",
          );
          yield* sh(originSeed, ["add", "."]);
          yield* sh(originSeed, ["commit", "--quiet", "-m", "start"]);
          yield* sh(originSeed, ["remote", "add", "origin", originBare]);
          yield* sh(originSeed, ["push", "--quiet", "origin", "main"]);
          yield* sh(originBare, ["--git-dir=.", "update-server-info"]);

          const httpOriginUrl = `${baseUrl}/http-origin.git`;
          const relLaptop = path.join(root, "rel-laptop");
          const relBox = path.join(root, "rel-box");
          yield* sh(root, ["clone", "--quiet", httpOriginUrl, relLaptop]);
          yield* sh(root, ["clone", "--quiet", httpOriginUrl, relBox]);

          yield* sh(relLaptop, ["checkout", "--quiet", "-b", "rel-branch"]);
          yield* sh(relLaptop, ["submodule", "add", "--quiet", "../rel-sub.git", "rel"]);
          yield* sh(relLaptop, ["commit", "--quiet", "-m", "Add relative submodule"]);
          const expectedSha = yield* sh(relSub.seed, ["rev-parse", "HEAD"]);

          // Configure Git hooks on the destination repo, via a branch-scoped includeIf, and via
          // GIT_TEMPLATE_DIR in an isolated VcsProcess env to prove hooks and templates stay off.
          // Written into Git config files below, where a backslash is an escape.
          const hookMarker = path.join(root, "configured-hook-ran").replaceAll("\\", "/");
          const scopedHookConfig = path.join(root, "scoped-hooks.gitconfig");
          const templateDir = path.join(root, "git-template");
          yield* fileSystem.makeDirectory(templateDir, { recursive: true });
          yield* fileSystem.writeFileString(
            path.join(templateDir, "config"),
            `[hook "t3template"]\n\tevent = reference-transaction\n\tcommand = touch "${hookMarker}"\n`,
          );
          yield* fileSystem.writeFileString(
            scopedHookConfig,
            `[hook "t3scoped"]\n\tevent = post-checkout\n\tcommand = touch "${hookMarker}"\n`,
          );
          yield* sh(relBox, ["config", "hook.t3test.event", "post-checkout"]);
          yield* sh(relBox, ["config", "hook.t3test.command", `touch "${hookMarker}"`]);
          yield* sh(relBox, ["config", "includeIf.onbranch:rel-branch.path", scopedHookConfig]);

          const baseProcesses = yield* VcsProcess.VcsProcess;
          const templateVcsLayer = Layer.succeed(
            VcsProcess.VcsProcess,
            VcsProcess.VcsProcess.of({
              run: (input) =>
                baseProcesses.run({
                  ...input,
                  env: { GIT_TEMPLATE_DIR: templateDir, ...input.env },
                }),
            }),
          );
          const packed = yield* handoff.pack({ cwd: relLaptop, handoffId: "rel-sub", outDir });
          const worktree = path.join(root, "elsewhere", "rel-wt");
          yield* fileSystem.makeDirectory(path.dirname(worktree), { recursive: true });
          yield* HandoffGit.HandoffGit.pipe(
            Effect.flatMap((isolatedHandoff) =>
              isolatedHandoff.apply({
                repoRoot: relBox,
                worktreePath: worktree,
                handoffId: "rel-sub",
                bundlePath: packed.bundlePath,
                branch: packed.branch,
                tip: packed.tip,
                snapshot: packed.snapshot,
              }),
            ),
            Effect.provide(HandoffGit.layer.pipe(Layer.provide(templateVcsLayer))),
          );
          assert.equal(yield* sh(path.join(worktree, "rel"), ["rev-parse", "HEAD"]), expectedSha);
          assert.equal(
            yield* fileSystem.readFileString(path.join(worktree, "rel", "rel.ts")),
            "export const rel = 42;\n",
          );
          const subConfig = yield* sh(path.join(worktree, "rel"), ["config", "--local", "--list"]);
          assert.notInclude(subConfig, "t3template");
          assert.isFalse(yield* fileSystem.exists(hookMarker));
        }),
      ),
  );

  it.effect(
    "refuses untracked embedded repositories, unmerged gitlinks from subdirectories, and file:// submodules",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { root, origin, laptop, box, outDir } = yield* repos;

          const embedded = path.join(laptop, "embedded");
          yield* fileSystem.makeDirectory(embedded);
          yield* sh(embedded, ["init", "--quiet", "--initial-branch=main"]);
          yield* fileSystem.writeFileString(path.join(embedded, "secret.ts"), "export {};\n");
          yield* sh(embedded, ["add", "."]);
          yield* sh(embedded, ["commit", "--quiet", "-m", "embedded"]);
          const refusedEmbedded = yield* Effect.flip(
            handoff.pack({ cwd: laptop, handoffId: "embedded", outDir }),
          );
          assert.match(refusedEmbedded.message, /embedded git repository without a \.gitmodules/);
          yield* fileSystem.remove(embedded, { recursive: true });

          yield* sh(laptop, ["checkout", "--quiet", "-b", "file-sub"]);
          yield* sh(laptop, [
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "add",
            "--quiet",
            origin,
            "localmod",
          ]);
          const subpkg = path.join(laptop, "packages");
          yield* fileSystem.makeDirectory(subpkg);
          yield* fileSystem.writeFileString(path.join(subpkg, "pkg.ts"), "export {};\n");
          yield* sh(laptop, ["add", "packages/pkg.ts"]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Add file submodule"]);
          const packedFile = yield* handoff.pack({ cwd: laptop, handoffId: "file-sub", outDir });
          const refusedFile = yield* Effect.flip(
            handoff.apply({
              repoRoot: box,
              worktreePath: path.join(root, "wt-file-sub"),
              handoffId: "file-sub",
              bundlePath: packedFile.bundlePath,
              branch: packedFile.branch,
              tip: packedFile.tip,
              snapshot: packedFile.snapshot,
            }),
          );
          assert.match(refusedFile.message, /Submodule localmod/);
          assert.isFalse(yield* fileSystem.exists(path.join(root, "wt-file-sub")));

          // Unmerged sibling gitlink must still be refused when packing from a subdirectory.
          const baseSha = yield* sh(laptop, ["rev-parse", "HEAD"]);
          yield* VcsProcess.VcsProcess.pipe(
            Effect.flatMap((processes) =>
              processes.run({
                operation: "HandoffGit.test",
                command: "git",
                cwd: laptop,
                args: ["update-index", "--index-info"],
                stdin: `160000 ${baseSha} 2\tlocalmod\n160000 ${baseSha} 3\tlocalmod\n`,
              }),
            ),
            Effect.orDie,
          );
          const refusedConflict = yield* Effect.flip(
            handoff.pack({ cwd: subpkg, handoffId: "conflict-sub", outDir }),
          );
          assert.match(refusedConflict.message, /Submodule localmod has merge conflicts/);

          // Overlapping submodule metadata names (`foo` and `foo/hooks`) are refused before
          // probing or cloning.
          const baseUrl = yield* serveGitRoot(root);
          const subA = yield* makeHttpSubmodule(root, baseUrl, "overlap-a", {
            "a.ts": "export const a = 1;\n",
          });
          const subB = yield* makeHttpSubmodule(root, baseUrl, "overlap-b", {
            "b.ts": "export const b = 1;\n",
          });
          yield* sh(laptop, ["checkout", "--quiet", "--force", "-b", "overlap-sub", "main"]);
          yield* fileSystem.remove(path.join(laptop, "localmod"), { recursive: true, force: true });
          const shaA = yield* sh(subA.seed, ["rev-parse", "HEAD"]);
          const shaB = yield* sh(subB.seed, ["rev-parse", "HEAD"]);
          yield* sh(laptop, ["update-index", "--add", "--cacheinfo", `160000,${shaA},dir-a`]);
          yield* sh(laptop, ["update-index", "--add", "--cacheinfo", `160000,${shaB},dir-b`]);
          yield* fileSystem.makeDirectory(path.join(laptop, "dir-a"), { recursive: true });
          yield* fileSystem.makeDirectory(path.join(laptop, "dir-b"), { recursive: true });
          yield* fileSystem.writeFileString(
            path.join(laptop, ".gitmodules"),
            [
              '[submodule "foo"]',
              "\tpath = dir-a",
              `\turl = ${subA.url}`,
              '[submodule "foo/hooks"]',
              "\tpath = dir-b",
              `\turl = ${subB.url}`,
              "",
            ].join("\n"),
          );
          yield* sh(laptop, ["add", ".gitmodules"]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Add overlapping submodule names"]);
          const overlapPacked = yield* handoff.pack({
            cwd: laptop,
            handoffId: "overlap-sub",
            outDir,
          });
          const overlapWorktree = path.join(root, "wt-overlap");
          const refusedOverlap = yield* Effect.flip(
            handoff.apply({
              repoRoot: box,
              worktreePath: overlapWorktree,
              handoffId: "overlap-sub",
              bundlePath: overlapPacked.bundlePath,
              branch: overlapPacked.branch,
              tip: overlapPacked.tip,
              snapshot: overlapPacked.snapshot,
            }),
          );
          assert.match(refusedOverlap.message, /overlapping Git metadata names/);
          assert.isFalse(yield* fileSystem.exists(overlapWorktree));

          // Valid sibling names (`deps/objects`, `deps/library`) and `..`-prefixed checkout paths
          // (`..vendor`) are allowed without tripping the metadata or containment guards.
          yield* sh(laptop, ["checkout", "--quiet", "--force", "-b", "valid-names", "main"]);
          yield* fileSystem.remove(path.join(laptop, "dir-a"), { recursive: true, force: true });
          yield* fileSystem.remove(path.join(laptop, "dir-b"), { recursive: true, force: true });
          yield* sh(laptop, [
            "submodule",
            "add",
            "--quiet",
            "--name",
            "deps/objects",
            subA.url,
            "..vendor",
          ]);
          yield* sh(laptop, [
            "submodule",
            "add",
            "--quiet",
            "--name",
            "deps/library",
            subB.url,
            "deps/library",
          ]);
          yield* sh(laptop, [
            "commit",
            "--quiet",
            "-m",
            "Add sibling and dotdot-prefixed submodules",
          ]);
          const validPacked = yield* handoff.pack({
            cwd: laptop,
            handoffId: "valid-names",
            outDir,
          });
          const validWorktree = path.join(root, "wt-valid-names");
          yield* handoff.apply({
            repoRoot: box,
            worktreePath: validWorktree,
            handoffId: "valid-names",
            bundlePath: validPacked.bundlePath,
            branch: validPacked.branch,
            tip: validPacked.tip,
            snapshot: validPacked.snapshot,
          });
          assert.equal(
            yield* sh(path.join(validWorktree, "..vendor"), ["rev-parse", "HEAD"]),
            shaA,
          );
          assert.equal(
            yield* sh(path.join(validWorktree, "deps/library"), ["rev-parse", "HEAD"]),
            shaB,
          );
        }),
      ),
  );

  it.effect("moves Git LFS files the remote has as pointers, and refuses ones it lacks", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        const pointer = (digit: string) =>
          `version https://git-lfs.github.com/spec/v1\noid sha256:${digit.repeat(64)}\nsize 123\n`;
        yield* fileSystem.writeFileString(
          path.join(laptop, ".gitattributes"),
          "*.bin filter=lfs\n",
        );
        yield* fileSystem.writeFileString(path.join(laptop, "asset.bin"), pointer("a"));
        yield* sh(laptop, ["add", ".gitattributes", "asset.bin"]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "an asset in LFS"]);
        // Past git-lfs's own push check, where it is installed: no real file stands behind this.
        yield* sh(laptop, ["push", "--quiet", "--no-verify", "origin", "main"]);

        // Uncommitted work on a pushed commit: the remote has every file that commit names.
        yield* fileSystem.writeFileString(path.join(laptop, "note.md"), "draft\n");
        const onPushed = yield* handoff.pack({ cwd: laptop, handoffId: "lfs-on-pushed", outDir });
        assert.isTrue(onPushed.lfs);
        // Git colors even piped output when told to, and the blobs it names are compared.
        yield* sh(laptop, ["config", "color.ui", "always"]);
        const colored = yield* handoff.pack({ cwd: laptop, handoffId: "lfs-colored", outDir });
        assert.isTrue(colored.lfs);
        yield* sh(laptop, ["config", "--unset", "color.ui"]);
        yield* fileSystem.remove(path.join(laptop, "note.md"));
        yield* workOnLaptop(laptop);

        // No LFS command may run there: the address to download from comes with the move.
        yield* sh(box, ["config", "filter.lfs.process", "false"]);
        yield* sh(box, ["config", "filter.lfs.smudge", "false"]);
        yield* sh(box, ["config", "filter.lfs.required", "true"]);
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "lfs-pushed", outDir });
        const worktree = path.join(root, "box-worktree");
        yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "lfs-pushed",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "asset.bin")),
          pointer("a"),
        );

        // Only this machine holds the file a new or changed pointer stands for.
        yield* fileSystem.writeFileString(path.join(laptop, "asset.bin"), pointer("b"));
        const changed = yield* Effect.flip(
          handoff.pack({ cwd: laptop, handoffId: "lfs-changed", outDir }),
        );
        assert.match(changed.message, /Git LFS files changed here are not on the remote/);
        yield* fileSystem.writeFileString(path.join(laptop, "asset.bin"), pointer("a"));
        yield* fileSystem.makeDirectory(path.join(laptop, "nested"));
        yield* fileSystem.writeFileString(path.join(laptop, "more.bin"), pointer("c"));
        const added = yield* Effect.flip(
          handoff.pack({ cwd: path.join(laptop, "nested"), handoffId: "lfs-added", outDir }),
        );
        assert.match(added.message, /Git LFS files changed here are not on the remote/);
        // Under another name it is still the file the remote has.
        yield* fileSystem.remove(path.join(laptop, "more.bin"));
        yield* fileSystem.rename(path.join(laptop, "asset.bin"), path.join(laptop, " renamed.bin"));
        const unstaged = yield* Effect.flip(
          handoff.pack({ cwd: laptop, handoffId: "lfs-unstaged", outDir }),
        );
        assert.match(unstaged.message, /Stage the changes to Git LFS files/);
        yield* sh(laptop, ["add", "--all"]);
        yield* handoff.pack({ cwd: laptop, handoffId: "lfs-renamed", outDir });

        yield* sh(laptop, ["rm", "--force", " renamed.bin"]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "Remove the asset"]);
        yield* sh(laptop, ["push", "--quiet", "--no-verify", "origin", "HEAD"]);
        // Restore the old pointer directly. Checkout would try to download its synthetic object.
        yield* fileSystem.writeFileString(path.join(laptop, "asset.bin"), pointer("a"));
        yield* sh(laptop, ["add", "asset.bin"]);
        const restored = yield* handoff.pack({ cwd: laptop, handoffId: "lfs-restored", outDir });
        assert.isTrue(restored.lfs);
      }),
    ),
  );

  it.effect("refuses LFS files the remote lacks when only an unpushed commit still has them", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir } = yield* repos;
        yield* sh(laptop, ["checkout", "--quiet", "-b", "drops-asset"]);
        yield* commitPointer(laptop, "asset.bin", "a");
        yield* sh(laptop, ["rm", "--quiet", "asset.bin"]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "drop the asset"]);

        const refused = yield* Effect.flip(
          handoff.pack({ cwd: laptop, handoffId: "lfs-dropped", outDir }),
        );
        assert.match(refused.message, /Unpushed commits here hold Git LFS files/);

        // The same commits on a subagent's branch stay behind, and the thread still moves.
        yield* sh(laptop, ["checkout", "--quiet", "main"]);
        const withBranch = yield* handoff.pack({
          cwd: laptop,
          handoffId: "lfs-dropped-branch",
          outDir,
          extras: [{ branch: "drops-asset" }],
        });
        assert.isNull(withBranch.extras[0]!.commit);
        assert.match(withBranch.extras[0]!.left!, /Unpushed commits here hold Git LFS files/);

        // Pushed, its commits need no check: later work on top moves, without an LFS file in it.
        yield* sh(laptop, ["checkout", "--quiet", "drops-asset"]);
        yield* sh(laptop, ["push", "--quiet", "--no-verify", "origin", "drops-asset"]);
        yield* fileSystem.writeFileString(
          path.join(laptop, "app.ts"),
          "export const version = 2;\n",
        );
        yield* sh(laptop, ["commit", "--quiet", "-am", "unpushed: bump version"]);
        assert.isFalse((yield* handoff.pack({ cwd: laptop, handoffId: "lfs-pushed", outDir })).lfs);

        // Bringing the pushed file back and dropping it again adds nothing the remote lacks.
        yield* commitPointer(laptop, "asset.bin", "a");
        yield* sh(laptop, ["rm", "--quiet", "asset.bin"]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "drop the asset again"]);
        assert.isFalse((yield* handoff.pack({ cwd: laptop, handoffId: "lfs-again", outDir })).lfs);
      }),
    ),
  );

  it.effect("finds a pushed LFS file in a partial clone without downloading its history", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const handoff = yield* HandoffGit.HandoffGit;
        const { root, laptop, origin, outDir } = yield* repos;
        yield* commitPointer(laptop, "asset.bin", "a");
        yield* commitPointer(laptop, "asset.bin", "b");
        yield* sh(laptop, ["rm", "--quiet", "asset.bin"]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "drop the asset"]);
        yield* sh(laptop, ["push", "--quiet", "--no-verify", "origin", "main"]);
        const partial = yield* blobless(root, origin);

        // Only the remote's past commits show that it has this file.
        // Git for Windows fails a checkout that has to download the file itself.
        yield* sh(partial, ["cat-file", "-e", "HEAD~2:asset.bin"]);
        yield* sh(partial, ["checkout", "--quiet", "HEAD~2", "--", "asset.bin"]);
        yield* sh(partial, ["commit", "--quiet", "-m", "bring the asset back"]);
        const lacking = yield* missingObjects(partial);
        assert.isAbove(lacking.length, 0);
        const packed = yield* handoff.pack({ cwd: partial, handoffId: "lfs-partial", outDir });
        assert.isTrue(packed.lfs);
        assert.deepEqual(yield* missingObjects(partial), lacking);

        // A file the remote never had is still refused.
        yield* commitPointer(partial, "asset.bin", "c");
        const refused = yield* Effect.flip(
          handoff.pack({ cwd: partial, handoffId: "lfs-partial-new", outDir }),
        );
        assert.match(refused.message, /Git LFS files changed here are not on the remote/);
        assert.deepEqual(yield* missingObjects(partial), lacking);
      }),
    ),
  );

  it.effect("downloads what a partial clone lacks of unpushed commits, then checks it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { root, laptop, origin, outDir } = yield* repos;
        const upstream = path.join(root, "upstream.git");
        yield* sh(root, ["clone", "--quiet", "--bare", origin, upstream]);
        yield* sh(root, ["--git-dir", upstream, "config", "uploadpack.allowFilter", "true"]);
        yield* sh(root, ["--git-dir", upstream, "config", "uploadpack.allowAnySHA1InWant", "true"]);
        for (const version of [2, 3, 4]) {
          yield* fileSystem.writeFileString(path.join(laptop, "app.ts"), `version ${version}\n`);
          yield* sh(laptop, ["commit", "--quiet", "-am", `version ${version}`]);
        }
        yield* sh(laptop, ["push", "--quiet", upstream, "main"]);

        // A fork's clone, moved on to upstream's main: its origin lacks those commits, and the
        // clone lacks the versions in between.
        const partial = yield* blobless(root, origin);
        const syncUpstream = Effect.gen(function* () {
          yield* sh(partial, ["fetch", "--quiet", "--filter=blob:none", "upstream"]);
          yield* sh(partial, ["merge", "--quiet", "--ff-only", "upstream/main"]);
        });
        yield* sh(partial, ["remote", "add", "upstream", `file://${upstream}`]);
        yield* syncUpstream;
        assert.lengthOf(yield* missingObjects(partial), 2);
        const packed = yield* handoff.pack({ cwd: partial, handoffId: "partial-fork", outDir });
        assert.isFalse(packed.lfs);
        assert.deepEqual(yield* missingObjects(partial), []);

        // What it downloads is checked like the rest.
        yield* commitPointer(laptop, "asset.bin", "a");
        yield* sh(laptop, ["rm", "--quiet", "asset.bin"]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "drop the asset"]);
        yield* sh(laptop, ["push", "--quiet", "--no-verify", upstream, "main"]);
        yield* syncUpstream;
        assert.lengthOf(yield* missingObjects(partial), 1);
        yield* fileSystem.rename(upstream, `${upstream}-away`);
        const unreachable = yield* Effect.flip(
          handoff.pack({ cwd: partial, handoffId: "partial-offline", outDir }),
        );
        assert.match(unreachable.message, /This clone lacks some files in commits/);
        yield* fileSystem.rename(`${upstream}-away`, upstream);
        const refused = yield* Effect.flip(
          handoff.pack({ cwd: partial, handoffId: "partial-lfs", outDir }),
        );
        assert.match(refused.message, /Unpushed commits here hold Git LFS files/);
      }),
    ),
  );

  it.effect("carries a branch with LFS files a partial clone never downloaded", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { root, laptop, origin, outDir } = yield* repos;
        yield* sh(laptop, ["checkout", "--quiet", "-b", "plain"]);
        yield* fileSystem.writeFileString(path.join(laptop, "plain.txt"), "plain\n");
        yield* sh(laptop, ["add", "plain.txt"]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "plain"]);
        yield* sh(laptop, ["checkout", "--quiet", "-b", "assets"]);
        yield* fileSystem.makeDirectory(path.join(laptop, "art"));
        yield* fileSystem.writeFileString(
          path.join(laptop, "art", ".gitattributes"),
          "*.bin filter=lfs -text\n",
        );
        yield* sh(laptop, ["add", "art"]);
        yield* commitPointer(laptop, "art/asset.bin", "a");
        yield* sh(laptop, ["push", "--quiet", "--no-verify", "origin", "plain", "assets"]);
        const partial = yield* blobless(root, origin);
        yield* sh(partial, ["branch", "--quiet", "plain", "origin/plain"]);
        yield* sh(partial, ["branch", "--quiet", "assets", "origin/assets"]);
        const attributes = yield* sh(partial, ["rev-parse", "assets:art/.gitattributes"]);
        const lacking = yield* missingObjects(partial);

        const packed = yield* handoff.pack({
          cwd: partial,
          handoffId: "partial-branch",
          outDir,
          extras: [{ branch: "plain" }, { branch: "assets" }],
        });
        assert.deepEqual(
          packed.extras.map(({ lfs, left }) => [lfs, left]),
          [
            [false, undefined],
            [true, undefined],
          ],
        );
        // Only the attributes that say it uses LFS come down, not its files.
        assert.deepEqual(
          yield* missingObjects(partial),
          lacking.filter((line) => !line.includes(attributes)),
        );
      }),
    ),
  );

  it.effect("finds an LFS file in a submodule that has not downloaded it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { root, laptop, outDir } = yield* repos;
        const assets = path.join(root, "assets");
        yield* fileSystem.makeDirectory(path.join(assets, "art"), { recursive: true });
        yield* sh(assets, ["init", "--quiet", "--initial-branch=main"]);
        yield* sh(assets, ["config", "uploadpack.allowFilter", "true"]);
        yield* sh(assets, ["config", "uploadpack.allowAnySHA1InWant", "true"]);
        yield* commitPointer(assets, "art/asset.bin", "a");
        // A backslash in a Windows path is an escape in .gitmodules.
        const url = `file://${assets.replaceAll("\\", "/")}`;
        yield* sh(laptop, ["clone", "--quiet", "--filter=blob:none", "--sparse", url, "assets"]);
        yield* fileSystem.writeFileString(
          path.join(laptop, ".gitmodules"),
          `[submodule "assets"]\n\tpath = assets\n\turl = ${url}\n`,
        );
        yield* sh(laptop, ["add", ".gitmodules", "assets"]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "add the assets"]);
        assert.lengthOf(yield* missingObjects(path.join(laptop, "assets")), 1);

        const refused = yield* Effect.flip(
          handoff.pack({ cwd: laptop, handoffId: "partial-submodule", outDir }),
        );
        assert.match(refused.message, /Git LFS files inside submodules/);
      }),
    ),
  );

  it.effect("checks LFS files against an only remote of any name, on a branch or detached", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, origin, outDir } = yield* repos;
        yield* commitPointer(laptop, "asset.bin", "a");
        yield* sh(laptop, ["push", "--quiet", "--no-verify", "origin", "main"]);
        yield* sh(laptop, ["remote", "rename", "origin", "mine"]);
        yield* sh(laptop, ["branch", "--unset-upstream"]);
        const pack = (handoffId: string) => handoff.pack({ cwd: laptop, handoffId, outDir });

        const named = yield* pack("lfs-named");
        assert.isTrue(named.lfs);
        // The peer may not have this remote, so the bundle still stands alone.
        assert.isNull(named.baseRemoteUrl);
        yield* sh(laptop, ["checkout", "--quiet", "--detach"]);
        assert.isTrue((yield* pack("lfs-detached")).lfs);
        yield* commitPointer(laptop, "asset.bin", "b");
        const unpushed = yield* Effect.flip(pack("lfs-named-new"));
        assert.match(unpushed.message, /Git LFS files changed here are not on the remote/);

        // Pushing alone would not help where no remote can be told to be the one to compare with.
        yield* sh(laptop, ["remote", "add", "other", origin]);
        const several = yield* Effect.flip(pack("lfs-several"));
        assert.match(several.message, /no remote could be chosen/);
        yield* sh(laptop, ["remote", "remove", "other"]);
        yield* sh(laptop, ["remote", "remove", "mine"]);
        const none = yield* Effect.flip(pack("lfs-no-remote"));
        assert.match(none.message, /no remote could be chosen/);
      }),
    ),
  );

  it.effect("brings the work in a subagent's own checkout as a branch", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* workOnLaptop(laptop);
        // One subagent committed and left an edit; another's checkout has nothing new.
        const busy = path.join(root, "laptop-subagent");
        const idle = path.join(root, "laptop-idle");
        yield* sh(laptop, ["worktree", "add", "--quiet", "-b", "sub/bisect", busy, "main"]);
        yield* sh(laptop, ["worktree", "add", "--quiet", "--detach", idle, "main"]);
        yield* fileSystem.writeFileString(path.join(busy, "bisect.md"), "# first bad commit\n");
        yield* sh(busy, ["add", "bisect.md"]);
        yield* sh(busy, ["commit", "--quiet", "-m", "subagent: bisect notes"]);
        yield* fileSystem.writeFileString(path.join(busy, "scratch.txt"), "half done\n");

        const branch = "t3code/moved/hsub/1-sub-bisect";
        const isolated = { cwd: busy, branch };
        const packed = yield* handoff.pack({
          cwd: laptop,
          handoffId: "h-sub",
          outDir,
          extras: [isolated, { cwd: idle, branch: "t3code/moved/hsub/2-idle" }],
        });
        const [carried, nothing] = packed.extras;
        assert.isTrue(carried?.uncommitted);
        assert.isNull(nothing?.commit);
        assert.equal(yield* sh(laptop, ["for-each-ref", "refs/t3code"]), "");
        assert.deepEqual(yield* status(busy), ["?? scratch.txt"]);

        const worktree = path.join(root, "box-worktree");
        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "h-sub",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
          extras: [{ branch, commit: carried!.commit! }],
        });
        // Its commit and its uncommitted file are on the branch; no checkout was made for it.
        assert.equal(
          yield* sh(box, ["log", "-1", "--format=%s", `${branch}~1`]),
          "subagent: bisect notes",
        );
        assert.equal(yield* sh(box, ["show", `${branch}:scratch.txt`]), "half done");
        assert.equal(yield* sh(box, ["show", `${branch}:bisect.md`]), "# first bad commit");
        assert.equal(yield* sh(box, ["for-each-ref", "refs/t3code"]), "");
        assert.equal(
          (yield* sh(box, ["worktree", "list", "--porcelain"])).split("worktree ").length,
          3,
        );

        const onward = yield* handoff.pack({
          cwd: worktree,
          handoffId: "onward",
          outDir,
          extras: [{ branch }],
        });
        const third = path.join(root, "third");
        yield* sh(root, ["clone", "--quiet", path.join(root, "origin.git"), third]);
        // A previous visit left this branch at an ancestor of the arriving work.
        yield* sh(third, ["branch", branch, "main"]);
        const previous = yield* sh(third, ["rev-parse", branch]);
        const returned = yield* handoff.apply({
          repoRoot: third,
          worktreePath: path.join(root, "third-worktree"),
          handoffId: "onward",
          bundlePath: onward.bundlePath,
          branch: onward.branch,
          tip: onward.tip,
          snapshot: onward.snapshot,
          extras: [{ branch, commit: onward.extras[0]!.commit! }],
        });
        assert.equal(yield* sh(third, ["show", `${branch}:scratch.txt`]), "half done");
        yield* returned.undo;
        assert.equal(yield* sh(third, ["rev-parse", branch]), previous);

        // A name outside the move's own prefix is refused, and undo takes the branch back out.
        const refused = yield* Effect.flip(
          handoff.apply({
            repoRoot: box,
            worktreePath: path.join(root, "box-other"),
            handoffId: "h-sub",
            bundlePath: packed.bundlePath,
            branch: null,
            tip: packed.tip,
            snapshot: packed.snapshot,
            extras: [{ branch: "main", commit: carried!.commit! }],
          }),
        );
        assert.match(refused.message, /subagent work/);
        yield* applied.undo;
        assert.equal(yield* sh(box, ["branch", "--list", "t3code/moved/*"]), "");
        assert.equal(yield* sh(box, ["for-each-ref", "refs/t3code"]), "");

        // The worktree now matches the parent, but the index still holds a new file.
        yield* fileSystem.writeFileString(path.join(idle, "index.md"), "staged only");
        yield* sh(idle, ["add", "index.md"]);
        yield* fileSystem.remove(path.join(idle, "index.md"));
        yield* fileSystem.remove(path.join(busy, "scratch.txt"));
        yield* sh(busy, ["push", "--quiet", "origin", "HEAD"]);
        const staged = yield* handoff.pack({
          cwd: laptop,
          handoffId: "staged-child",
          outDir,
          extras: [{ cwd: idle, branch: "t3code/moved/hsub/2-idle" }, isolated],
        });
        assert.isNull(staged.extras[1]?.commit);
        assert.equal(staged.extras[1]?.pushedCommit, yield* sh(busy, ["rev-parse", "HEAD"]));
        assert.isTrue(staged.extras[0]?.separateIndex);
        assert.equal(
          yield* sh(laptop, ["show", `${staged.extras[0]!.commit}^:index.md`]),
          "staged only",
        );
      }),
    ),
  );

  it.effect("carries an unpushed commit, edits, deletes and new files exactly", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* workOnLaptop(laptop);
        const stagedBefore = yield* sh(laptop, ["diff", "--cached", "--name-only"]);

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h1", outDir });
        assert.equal(packed.branch, "fix/login");
        // Packing leaves the laptop's own staging and refs as they were.
        assert.equal(yield* sh(laptop, ["diff", "--cached", "--name-only"]), stagedBefore);
        assert.equal(yield* sh(laptop, ["for-each-ref", "refs/t3code"]), "");

        const worktree = path.join(root, "box-worktree");
        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "h1",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(applied.branch, "fix/login");
        // The committed work, unpushed on the laptop, is the branch here.
        assert.equal(yield* sh(worktree, ["rev-parse", "HEAD"]), packed.tip);
        assert.equal(yield* sh(worktree, ["log", "-1", "--format=%s"]), "unpushed: bump version");
        // The working tree matches, and shows as uncommitted.
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "app.ts")),
          "export const version = 3;\n",
        );
        assert.isFalse(yield* fileSystem.exists(path.join(worktree, "old.ts")));
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "new.ts")),
          "export const fresh = true;\n",
        );
        assert.deepEqual(yield* status(worktree), [
          " D old.ts",
          " M app.ts",
          "?? .gitignore",
          "A  new.ts",
        ]);
        // Ignored files stay where they were.
        assert.isFalse(yield* fileSystem.exists(path.join(worktree, ".env")));
        assert.equal(yield* sh(box, ["for-each-ref", "refs/t3code"]), "");
      }),
    ),
  );

  it.effect("preserves a branch ending in a nonbreaking space, even when already checked out", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        const branch = "topic\u00a0";
        yield* sh(laptop, ["checkout", "--quiet", "-b", branch]);

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "unicode-branch", outDir });
        const worktree = path.join(root, "box-worktree");
        const input = {
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "unicode-branch",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        };
        const applied = yield* handoff.apply(input);

        const checkedOut = yield* sh(worktree, [
          "for-each-ref",
          "--format=%(HEAD) %(refname) end",
          "refs/heads",
        ]);
        assert.equal(
          checkedOut.split("\n").find((line) => line.startsWith("* ")),
          `* refs/heads/${branch} end`,
        );

        // The destination's only worktree now takes the exact branch at the incoming tip.
        yield* applied.undo;
        yield* sh(box, ["checkout", "--quiet", "-b", branch, packed.tip]);
        yield* handoff.apply(input);
        assert.equal(yield* sh(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]), "HEAD");
        assert.equal(yield* sh(worktree, ["rev-parse", "HEAD"]), packed.tip);
      }),
    ),
  );

  it.effect("keeps the branch name when a tag has the same name", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        const branch = "topic";
        yield* sh(laptop, ["checkout", "--quiet", "-b", branch]);
        yield* sh(laptop, ["update-ref", `refs/tags/${branch}`, "HEAD"]);

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "tagged-branch", outDir });
        const worktree = path.join(root, "box-worktree");
        yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "tagged-branch",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });

        assert.equal(yield* sh(worktree, ["symbolic-ref", "HEAD"]), `refs/heads/${branch}`);
      }),
    ),
  );

  it.effect("carries a staged version that differs from the working tree", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* sh(laptop, ["checkout", "--quiet", "-b", "fix/staged"]);
        yield* fileSystem.writeFileString(path.join(laptop, "app.ts"), "staged content\n");
        yield* sh(laptop, ["add", "app.ts"]);
        yield* fileSystem.writeFileString(path.join(laptop, "app.ts"), "unstaged content\n");

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "staged", outDir });
        const worktree = path.join(root, "box-staged");
        yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "staged",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });

        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "app.ts")),
          "unstaged content\n",
        );
        assert.equal(yield* sh(worktree, ["show", ":app.ts"]), "staged content");
      }),
    ),
  );

  it.effect("moves force-added files but leaves newly untracked ignored files behind", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* sh(laptop, ["checkout", "--quiet", "-b", "fix/force-added"]);
        yield* fileSystem.writeFileString(path.join(laptop, "script.sh"), "#!/bin/sh\n");
        yield* sh(laptop, ["add", "--chmod=+x", "script.sh"]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "add script"]);
        yield* fileSystem.writeFileString(path.join(laptop, ".gitignore"), "fixture.txt\nold.ts\n");
        yield* sh(laptop, ["rm", "--quiet", "--cached", "old.ts", "script.sh"]);
        yield* fileSystem.writeFileString(path.join(laptop, "old.ts"), "local build output\n");
        yield* fileSystem.writeFileString(path.join(laptop, "fixture.txt"), "staged content\n");
        yield* sh(laptop, ["add", "-f", "fixture.txt"]);
        yield* fileSystem.writeFileString(path.join(laptop, "fixture.txt"), "unstaged content\n");

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "force-added", outDir });
        const worktree = path.join(root, "box-force-added");
        yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "force-added",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });

        assert.isFalse(yield* fileSystem.exists(path.join(worktree, "old.ts")));
        assert.equal(
          yield* fileSystem.readFileString(path.join(laptop, "old.ts")),
          "local build output\n",
        );
        assert.include(yield* status(worktree), "D  old.ts");
        assert.include(yield* status(worktree), "D  script.sh");
        assert.match(yield* sh(worktree, ["ls-tree", packed.snapshot, "script.sh"]), /^100755 /);
        assert.equal(yield* sh(worktree, ["show", ":fixture.txt"]), "staged content");
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "fixture.txt")),
          "unstaged content\n",
        );
      }),
    ),
  );

  it.effect("leaves ignored files behind when a force-added file became a directory", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir } = yield* repos;
        yield* fileSystem.writeFileString(path.join(laptop, ".gitignore"), "fixture\n");
        yield* fileSystem.writeFileString(path.join(laptop, "fixture"), "staged content\n");
        yield* sh(laptop, ["add", "-f", "fixture"]);
        yield* fileSystem.remove(path.join(laptop, "fixture"));
        yield* fileSystem.makeDirectory(path.join(laptop, "fixture"));
        yield* fileSystem.writeFileString(path.join(laptop, "fixture", "secret.env"), "token\n");

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "force-dir", outDir });

        const files = yield* sh(laptop, ["ls-tree", "-r", "--name-only", packed.snapshot]);
        assert.notInclude(files.split("\n"), "fixture/secret.env");
      }),
    ),
  );

  it.effect.skipIf(!symlinksSupported)("carries force-added links, wherever they point", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        // Git for Windows checks out links as files unless a config says otherwise.
        for (const checkout of [laptop, box]) {
          yield* sh(checkout, ["config", "core.symlinks", "true"]);
        }
        yield* sh(laptop, ["checkout", "--quiet", "-b", "fix/force-added-links"]);
        yield* fileSystem.writeFileString(
          path.join(laptop, ".gitignore"),
          "dir-link\ndead-link\ntarget/\n",
        );
        yield* fileSystem.makeDirectory(path.join(laptop, "target"));
        yield* fileSystem.writeFileString(path.join(laptop, "target", "secret.env"), "token\n");
        yield* fileSystem.symlink("target", path.join(laptop, "dir-link"));
        yield* fileSystem.symlink("nowhere", path.join(laptop, "dead-link"));
        yield* sh(laptop, ["add", "-f", "dir-link", "dead-link"]);

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "force-links", outDir });
        const worktree = path.join(root, "box-force-links");
        yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "force-links",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });

        assert.equal(yield* fileSystem.readLink(path.join(worktree, "dir-link")), "target");
        assert.equal(yield* fileSystem.readLink(path.join(worktree, "dead-link")), "nowhere");
        assert.isFalse(yield* fileSystem.exists(path.join(worktree, "target")));
      }),
    ),
  );

  it.effect.skipIf(!symlinksSupported)(
    "moves a thread whose force-added file now sits behind a linked folder",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { laptop, box, outDir, root } = yield* repos;
          for (const checkout of [laptop, box]) {
            yield* sh(checkout, ["config", "core.symlinks", "true"]);
          }
          yield* sh(laptop, ["checkout", "--quiet", "-b", "fix/linked-parent"]);
          yield* fileSystem.writeFileString(path.join(laptop, ".gitignore"), "*.local\n");
          const parent = path.join(laptop, "parent");
          yield* fileSystem.makeDirectory(parent);
          yield* fileSystem.writeFileString(path.join(parent, "nested.local"), "nested\n");
          yield* sh(laptop, ["add", "-f", "parent/nested.local"]);
          yield* fileSystem.rename(parent, path.join(laptop, "moved"));
          yield* fileSystem.symlink("moved", parent);
          yield* sh(laptop, ["add", "-f", "moved/nested.local"]);

          const packed = yield* handoff.pack({ cwd: laptop, handoffId: "linked-parent", outDir });
          const worktree = path.join(root, "box-linked-parent");
          yield* handoff.apply({
            repoRoot: box,
            worktreePath: worktree,
            handoffId: "linked-parent",
            bundlePath: packed.bundlePath,
            branch: packed.branch,
            tip: packed.tip,
            snapshot: packed.snapshot,
          });

          assert.equal(yield* fileSystem.readLink(path.join(worktree, "parent")), "moved");
          assert.equal(
            yield* fileSystem.readFileString(path.join(worktree, "moved", "nested.local")),
            "nested\n",
          );
          assert.equal(yield* sh(worktree, ["show", ":parent/nested.local"]), "nested");
        }),
      ),
  );

  it.effect("keeps staged links and scripts from a checkout that shows them as plain files", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        // Git for Windows sets both by default.
        yield* sh(laptop, ["config", "core.symlinks", "false"]);
        yield* sh(laptop, ["config", "core.fileMode", "false"]);
        yield* sh(laptop, ["checkout", "--quiet", "-b", "fix/staged-modes"]);
        yield* fileSystem.writeFileString(path.join(laptop, "link"), "app.ts");
        const target = yield* sh(laptop, ["hash-object", "-w", "link"]);
        yield* sh(laptop, ["update-index", "--add", "--cacheinfo", `120000,${target},link`]);
        yield* fileSystem.writeFileString(path.join(laptop, "run.sh"), "staged\n");
        yield* sh(laptop, ["add", "run.sh"]);
        yield* sh(laptop, ["update-index", "--chmod=+x", "run.sh", "app.ts"]);
        yield* fileSystem.writeFileString(path.join(laptop, "run.sh"), "unstaged\n");
        yield* fileSystem.writeFileString(path.join(laptop, "plain.txt"), "plain\n");
        yield* sh(laptop, ["add", "plain.txt"]);

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "staged-modes", outDir });

        const modes = yield* sh(laptop, [
          "ls-tree",
          "--format=%(objectmode) %(path)",
          packed.snapshot,
        ]);
        assert.includeMembers(modes.split("\n"), [
          "120000 link",
          "100755 run.sh",
          "100755 app.ts",
          "100644 plain.txt",
        ]);
        assert.equal(yield* sh(laptop, ["show", `${packed.snapshot}:run.sh`]), "unstaged");

        const worktree = path.join(root, "box-staged-modes");
        yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "staged-modes",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        const status = yield* sh(worktree, ["status", "--porcelain", "link", "plain.txt"]);
        assert.equal(status, "A  link\nA  plain.txt");
      }),
    ),
  );

  it.effect.skipIf(!symlinksSupported)("carries the file that replaced a staged link", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, outDir } = yield* repos;
        yield* sh(laptop, ["config", "core.symlinks", "true"]);
        yield* fileSystem.symlink("app.ts", path.join(laptop, "link"));
        yield* sh(laptop, ["add", "link"]);
        yield* fileSystem.remove(path.join(laptop, "link"));
        yield* fileSystem.writeFileString(path.join(laptop, "link"), "a file now\n");

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "replaced-link", outDir });

        assert.match(yield* sh(laptop, ["ls-tree", packed.snapshot, "link"]), /^100644 /);
      }),
    ),
  );

  it.effect("applies a retried move over the ref an interrupted try left behind", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* workOnLaptop(laptop);

        // The first try got as far as fetching its snapshot, then the app quit.
        const first = yield* handoff.pack({ cwd: laptop, handoffId: "retry", outDir });
        const ref = "refs/t3code/handoff/retry/snapshot";
        yield* sh(box, ["fetch", "--quiet", "--no-tags", first.bundlePath, `${ref}:${ref}`]);
        assert.equal(yield* sh(box, ["rev-parse", ref]), first.snapshot);

        // The retry packs again, and its snapshot is another commit.
        yield* fileSystem.writeFileString(
          path.join(laptop, "app.ts"),
          "export const version = 4;\n",
        );
        const retry = yield* handoff.pack({ cwd: laptop, handoffId: "retry", outDir });
        assert.notEqual(retry.snapshot, first.snapshot);

        const worktree = path.join(root, "box-retry");
        yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "retry",
          bundlePath: retry.bundlePath,
          branch: retry.branch,
          tip: retry.tip,
          snapshot: retry.snapshot,
        });
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "app.ts")),
          "export const version = 4;\n",
        );
        assert.equal(yield* sh(box, ["for-each-ref", "refs/t3code"]), "");
      }),
    ),
  );

  it.effect("refuses a branch that moved on here, and leaves everything as it was", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* workOnLaptop(laptop);
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h2", outDir });

        // The box has its own commit on the same branch.
        yield* sh(box, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(path.join(box, "box.ts"), "export const mine = 1;\n");
        yield* sh(box, ["add", "."]);
        yield* sh(box, ["commit", "--quiet", "-m", "box-only work"]);
        yield* sh(box, ["checkout", "--quiet", "main"]);
        const boxBranch = yield* sh(box, ["rev-parse", "fix/login"]);
        const worktreesBefore = yield* sh(box, ["worktree", "list", "--porcelain"]);

        const refused = yield* handoff
          .apply({
            repoRoot: box,
            worktreePath: path.join(root, "box-worktree"),
            handoffId: "h2",
            bundlePath: packed.bundlePath,
            branch: packed.branch,
            tip: packed.tip,
            snapshot: packed.snapshot,
          })
          .pipe(Effect.flip);
        assert.equal(refused._tag, "HandoffBranchDivergedError");
        assert.equal(yield* sh(box, ["rev-parse", "fix/login"]), boxBranch);
        assert.equal(yield* sh(box, ["worktree", "list", "--porcelain"]), worktreesBefore);
        assert.equal(yield* sh(box, ["for-each-ref", "refs/t3code"]), "");
        assert.isFalse(yield* fileSystem.exists(path.join(root, "box-worktree")));
      }),
    ),
  );

  it.effect("leaves a branch checked out here alone and detaches the moved work", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        // The thread worked on main itself: an unpushed commit, then an edit.
        yield* fileSystem.writeFileString(
          path.join(laptop, "app.ts"),
          "export const version = 2;\n",
        );
        yield* sh(laptop, ["commit", "--quiet", "-am", "unpushed: bump version"]);
        yield* fileSystem.writeFileString(
          path.join(laptop, "app.ts"),
          "export const version = 3;\n",
        );
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h-main", outDir });
        assert.equal(packed.branch, "main");

        // The box's own checkout is on main too, with a commit and an edit of its own.
        yield* fileSystem.writeFileString(path.join(box, "box.ts"), "export const mine = 1;\n");
        yield* sh(box, ["add", "."]);
        yield* sh(box, ["commit", "--quiet", "-m", "box-only work"]);
        yield* fileSystem.writeFileString(path.join(box, "old.ts"), "export const gone = false;\n");
        const boxMain = yield* sh(box, ["rev-parse", "main"]);

        const worktree = path.join(root, "box-worktree");
        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "h-main",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.isNull(applied.branch);
        assert.equal(yield* sh(worktree, ["rev-parse", "HEAD"]), packed.tip);
        assert.equal(yield* sh(worktree, ["branch", "--show-current"]), "");
        assert.deepEqual(yield* status(worktree), [" M app.ts"]);
        assert.equal(
          yield* fileSystem.readFileString(path.join(worktree, "app.ts")),
          "export const version = 3;\n",
        );
        assert.equal(yield* sh(box, ["rev-parse", "main"]), boxMain);
        assert.deepEqual(yield* status(box), [" M old.ts"]);

        yield* applied.undo;
        assert.equal(yield* sh(box, ["rev-parse", "main"]), boxMain);
        assert.deepEqual(yield* status(box), [" M old.ts"]);
        assert.isFalse(yield* fileSystem.exists(worktree));
      }),
    ),
  );

  it.effect("detaches a thread on a moved subagent branch that is checked out here", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        const branch = "t3code/moved/earlier/1-sub-bisect";
        const other = "t3code/moved/earlier/2-other";
        yield* sh(laptop, ["checkout", "--quiet", "-b", other]);
        yield* sh(laptop, ["commit", "--quiet", "--allow-empty", "-m", "other subagent"]);
        yield* sh(laptop, ["checkout", "--quiet", "-b", branch, "main"]);
        yield* fileSystem.writeFileString(path.join(laptop, "more.md"), "more\n");
        yield* sh(laptop, ["add", "more.md"]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "thread work on the subagent branch"]);
        const packed = yield* handoff.pack({
          cwd: laptop,
          handoffId: "h-overlap",
          outDir,
          extras: [{ branch }, { branch: other }],
        });
        const [same, separate] = packed.extras.map((extra) => extra.commit!);
        assert.equal(packed.branch, branch);
        assert.equal(same, packed.tip);

        const holder = path.join(root, "box-holder");
        yield* sh(box, ["worktree", "add", "--quiet", "-b", branch, holder, "main"]);
        yield* sh(holder, ["commit", "--quiet", "--allow-empty", "-m", "box-only work"]);
        const held = yield* sh(box, ["rev-parse", branch]);
        const applyWith = (name: string, commit: string) =>
          handoff.apply({
            repoRoot: box,
            worktreePath: path.join(root, name),
            handoffId: "h-overlap",
            bundlePath: packed.bundlePath,
            branch: packed.branch,
            tip: packed.tip,
            snapshot: packed.snapshot,
            extras: [
              { branch, commit },
              { branch: other, commit: separate! },
            ],
          });
        // A commit the detached checkout would not hold is refused rather than dropped.
        const refused = yield* Effect.flip(applyWith("box-refused", separate!));
        assert.equal(refused._tag, "HandoffBranchCheckedOutError");
        assert.equal(yield* sh(box, ["branch", "--list", other]), "");

        const applied = yield* applyWith("box-worktree", same!);
        assert.isNull(applied.branch);
        const worktree = path.join(root, "box-worktree");
        assert.equal(yield* sh(worktree, ["rev-parse", "HEAD"]), packed.tip);
        assert.equal(yield* sh(worktree, ["branch", "--show-current"]), "");
        assert.equal(yield* sh(box, ["rev-parse", branch]), held);
        assert.equal(yield* sh(box, ["rev-parse", other]), separate);
      }),
    ),
  );

  it.effect("moves a branch that is behind forward, and undoes it when a later step fails", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* workOnLaptop(laptop);
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h3", outDir });
        // The box has the branch at main, behind the laptop's tip.
        yield* sh(box, ["branch", "fix/login", "main"]);
        const before = yield* sh(box, ["rev-parse", "fix/login"]);

        // Both folders this move may use are taken, so it fails after the branch moved.
        const taken = path.join(root, "taken");
        yield* fileSystem.makeDirectory(taken);
        yield* fileSystem.makeDirectory(`${taken}-h3`);
        yield* fileSystem.writeFileString(path.join(taken, "keep.txt"), "mine\n");
        const failed = yield* handoff
          .apply({
            repoRoot: box,
            worktreePath: taken,
            handoffId: "h3",
            bundlePath: packed.bundlePath,
            branch: packed.branch,
            tip: packed.tip,
            snapshot: packed.snapshot,
          })
          .pipe(Effect.flip);
        assert.equal(failed._tag, "HandoffGitStepError");
        assert.equal(yield* sh(box, ["rev-parse", "fix/login"]), before);
        assert.equal(yield* sh(box, ["for-each-ref", "refs/t3code"]), "");
        assert.equal(yield* fileSystem.readFileString(path.join(taken, "keep.txt")), "mine\n");

        // With a free path it moves forward and applies.
        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: path.join(root, "box-worktree"),
          handoffId: "h3",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(applied.branch, "fix/login");
        assert.equal(yield* sh(box, ["rev-parse", "fix/login"]), packed.tip);
      }),
    ),
  );

  it.effect("leaves a worktree another operation made at its path while it was starting", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const processes = yield* VcsProcess.VcsProcess;
        const { laptop, box, outDir, root } = yield* repos;
        yield* workOnLaptop(laptop);
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "raced", outDir });
        const worktree = path.join(root, "box-worktree");
        const edited = path.join(worktree, "app.ts");
        // The other operation wins the path after the handoff found it free.
        const layerRaced = Layer.succeed(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) =>
              input.args.includes("worktree") && input.args.includes("add")
                ? sh(box, ["worktree", "add", "--quiet", "--detach", worktree, "main"]).pipe(
                    Effect.andThen(fileSystem.writeFileString(edited, "theirs\n")),
                    Effect.orDie,
                    Effect.provideService(VcsProcess.VcsProcess, processes),
                    Effect.andThen(processes.run(input)),
                  )
                : processes.run(input),
          }),
        );
        const failed = yield* HandoffGit.HandoffGit.pipe(
          Effect.flatMap((raced) =>
            raced.apply({
              repoRoot: box,
              worktreePath: worktree,
              handoffId: "raced",
              bundlePath: packed.bundlePath,
              branch: packed.branch,
              tip: packed.tip,
              snapshot: packed.snapshot,
            }),
          ),
          Effect.provide(Layer.fresh(HandoffGit.layer).pipe(Layer.provide(layerRaced))),
          Effect.flip,
        );
        assert.equal(failed._tag, "HandoffGitStepError");
        assert.equal(yield* fileSystem.readFileString(edited), "theirs\n");
        // Git lists the resolved path with forward slashes, on Windows too.
        const listed = (yield* fileSystem.realPath(worktree)).replaceAll("\\", "/");
        assert.include(yield* sh(box, ["worktree", "list", "--porcelain"]), `worktree ${listed}`);
        assert.equal(yield* sh(box, ["branch", "--list", "fix/login"]), "");
      }),
    ),
  );

  it.effect("says where the checkout is when a failed apply cannot remove it", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const processes = yield* VcsProcess.VcsProcess;
        const { laptop, box, outDir, root } = yield* repos;
        yield* workOnLaptop(laptop);
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "kept", outDir });
        const worktree = path.join(root, "box-worktree");
        // Someone locks the new checkout and commits there before the handoff looks at it.
        const layerKept = Layer.succeed(
          VcsProcess.VcsProcess,
          VcsProcess.VcsProcess.of({
            run: (input) =>
              input.args.includes("worktree") && input.args.includes("add")
                ? processes
                    .run(input)
                    .pipe(
                      Effect.tap(() =>
                        sh(box, ["worktree", "lock", worktree]).pipe(
                          Effect.andThen(
                            sh(worktree, ["commit", "--quiet", "--allow-empty", "-m", "theirs"]),
                          ),
                          Effect.provideService(VcsProcess.VcsProcess, processes),
                        ),
                      ),
                    )
                : processes.run(input),
          }),
        );
        const failed = yield* HandoffGit.HandoffGit.pipe(
          Effect.flatMap((git) =>
            git.apply({
              repoRoot: box,
              worktreePath: worktree,
              handoffId: "kept",
              bundlePath: packed.bundlePath,
              branch: packed.branch,
              tip: packed.tip,
              snapshot: packed.snapshot,
            }),
          ),
          Effect.provide(Layer.fresh(HandoffGit.layer).pipe(Layer.provide(layerKept))),
          Effect.flip,
        );
        assert.equal(
          failed.message,
          `The branch moved while the handed-off work was being checked out. The folder made for it could not be removed and is still at ${worktree}.`,
        );
        assert.isTrue(yield* fileSystem.exists(worktree));
      }),
    ),
  );

  it.effect("carries the whole working tree when the thread sits in a subdirectory", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* workOnLaptop(laptop);
        const packages = path.join(laptop, "packages");
        yield* fileSystem.makeDirectory(packages);
        yield* fileSystem.writeFileString(path.join(packages, "lib.ts"), "export const lib = 1;\n");

        const packed = yield* handoff.pack({ cwd: packages, handoffId: "h6", outDir });
        const worktree = path.join(root, "box-worktree");
        yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "h6",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        // Edits above the subdirectory travel too, not only those under it.
        assert.deepEqual(yield* status(worktree), [
          " D old.ts",
          " M app.ts",
          "?? .gitignore",
          "?? packages/",
          "A  new.ts",
        ]);
      }),
    ),
  );

  for (const replacement of [
    "another worktree at its path",
    "a link at its path",
    "a link at its parent folder",
  ] as const) {
    it.effect.skipIf(replacement.startsWith("a link") && !symlinksSupported)(
      `undo leaves someone's own checkout alone behind ${replacement}`,
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const handoff = yield* HandoffGit.HandoffGit;
            const fileSystem = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const { root, laptop, box, outDir } = yield* repos;
            yield* workOnLaptop(laptop);
            const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h-link", outDir });
            const parent = path.join(root, "made");
            yield* fileSystem.makeDirectory(parent);
            const worktree = path.join(parent, "box-worktree");
            const applied = yield* handoff.apply({
              repoRoot: box,
              worktreePath: worktree,
              handoffId: "h-link",
              bundlePath: packed.bundlePath,
              branch: packed.branch,
              tip: packed.tip,
              snapshot: packed.snapshot,
            });
            const samePlace = replacement === "another worktree at its path";
            const theirs = samePlace ? worktree : path.join(root, "theirs", "box-worktree");
            if (samePlace) yield* sh(box, ["worktree", "remove", "--force", worktree]);
            yield* sh(box, ["worktree", "add", "--quiet", "-b", "theirs", theirs]);
            if (replacement === "a link at its path") {
              yield* fileSystem.rename(worktree, path.join(root, "moved-away"));
              yield* fileSystem.symlink(theirs, worktree);
            } else if (replacement === "a link at its parent folder") {
              yield* fileSystem.rename(parent, path.join(root, "moved-away"));
              yield* fileSystem.symlink(path.dirname(theirs), parent);
            }
            const draft = path.join(theirs, "draft.txt");
            yield* fileSystem.writeFileString(draft, "unsaved");
            assert.equal(yield* applied.undo, worktree);
            assert.equal(yield* fileSystem.readFileString(draft), "unsaved");
            assert.include(yield* sh(box, ["worktree", "list"]), "[theirs]");
          }),
        ),
    );
  }

  it.effect("undo waits for whoever holds the worktree it made", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const handoff = yield* HandoffGit.HandoffGit;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptop, box, outDir } = yield* repos;
        yield* workOnLaptop(laptop);
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h-lease", outDir });
        const worktree = path.join(root, "box-worktree");
        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "h-lease",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        const undo = yield* withWorkspaceLease(
          worktree,
          Effect.gen(function* () {
            const undo = yield* applied.undo.pipe(Effect.forkScoped({ startImmediately: true }));
            // Longer than the removal takes; one that does not wait ends the race.
            yield* Effect.raceFirst(
              Fiber.join(undo),
              Effect.sleep("2 seconds").pipe(TestClock.withLive),
            );
            assert.isTrue(yield* fileSystem.exists(path.join(worktree, ".git")));
            return undo;
          }),
        );
        assert.isNull(yield* Fiber.join(undo));
        assert.isFalse(yield* fileSystem.exists(worktree));
      }),
    ),
  );

  it.effect("runs no repository hooks, and its undo keeps a branch someone moved since", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const handoff = yield* HandoffGit.HandoffGit;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        // A developer's global core.hooksPath must not receive the hooks this test installs.
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-handoff-home-" });
        const globalHooks = path.join(home, "global-hooks");
        yield* fileSystem.makeDirectory(globalHooks);
        yield* fileSystem.writeFileString(
          path.join(home, "gitconfig"),
          // Git config reads a backslash as an escape, so a Windows path goes in with `/`.
          `[core]\n\thooksPath = ${globalHooks.replaceAll("\\", "/")}\n`,
        );
        const env = process.env;
        const previousGlobal = env.GIT_CONFIG_GLOBAL;
        env.GIT_CONFIG_GLOBAL = path.join(home, "gitconfig");
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (previousGlobal === undefined) delete env.GIT_CONFIG_GLOBAL;
            else env.GIT_CONFIG_GLOBAL = previousGlobal;
          }),
        );
        const { laptop, box, outDir } = yield* repos;
        yield* workOnLaptop(laptop);
        const ran = path.join(path.dirname(box), "hook-ran");
        const installHook = (repo: string, name: string) =>
          Effect.gen(function* () {
            // `--git-path hooks` would follow a global core.hooksPath; keep hooks in this repo.
            const gitDir = yield* sh(repo, [
              "rev-parse",
              "--path-format=absolute",
              "--git-common-dir",
            ]);
            const hooks = path.join(gitDir, "hooks");
            yield* sh(repo, ["config", "core.hooksPath", hooks]);
            const hook = path.join(hooks, name);
            yield* fileSystem.makeDirectory(hooks, { recursive: true });
            yield* fileSystem.writeFileString(hook, `#!/bin/sh\ntouch "${ran}"\nexit 1\n`);
            yield* fileSystem.chmod(hook, 0o755);
          });
        yield* installHook(laptop, "reference-transaction");
        yield* installHook(laptop, "post-index-change");
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h7", outDir });
        assert.isFalse(yield* fileSystem.exists(ran));
        // Checkout and ref hooks must not run with this machine's rights on content another one sent.
        yield* installHook(box, "post-checkout");
        yield* installHook(box, "reference-transaction");
        yield* installHook(box, "post-index-change");

        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: path.join(path.dirname(box), "box-worktree"),
          handoffId: "h7",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.isFalse(yield* fileSystem.exists(ran));

        // Someone moves the branch the apply created; taking the apply back leaves it theirs.
        const moved = yield* sh(box, ["rev-parse", "main"]);
        yield* sh(box, [
          "-c",
          "core.hooksPath=/dev/null",
          "update-ref",
          "refs/heads/fix/login",
          moved,
        ]);
        // Only Windows reads the worktree's status before removing it.
        const monitor = path.join(home, "fsmonitor");
        yield* fileSystem.writeFileString(monitor, `#!/bin/sh\ntouch "${ran}"\nexit 1\n`);
        yield* fileSystem.chmod(monitor, 0o755);
        yield* sh(box, ["config", "core.fsmonitor", monitor.replaceAll("\\", "/")]);
        assert.isNull(
          yield* applied.undo.pipe(Effect.provideService(HostProcess.Platform, "win32")),
        );
        assert.isFalse(yield* fileSystem.exists(ran));
        assert.isFalse(yield* fileSystem.exists(path.join(path.dirname(box), "box-worktree")));
        assert.equal(yield* sh(box, ["rev-parse", "fix/login"]), moved);
        assert.deepEqual(yield* fileSystem.readDirectory(globalHooks), []);
      }),
    ),
  );

  it.effect("carries commits only another remote has, and takes the whole apply back", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* workOnLaptop(laptop);
        // Pushed to a fork the box has never heard of.
        const fork = path.join(root, "fork.git");
        yield* sh(root, ["init", "--quiet", "--bare", fork]);
        yield* sh(laptop, ["remote", "add", "fork", fork]);
        yield* sh(laptop, ["push", "--quiet", "fork", "fix/login"]);
        yield* sh(laptop, ["fetch", "--quiet", "fork"]);

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h6", outDir });
        const worktree = path.join(root, "box-worktree");
        // A snapshot sent with a tip it was not made on is refused before any branch moves.
        const mismatched = yield* handoff
          .apply({
            repoRoot: box,
            worktreePath: worktree,
            handoffId: "h6",
            bundlePath: packed.bundlePath,
            branch: packed.branch,
            tip: yield* sh(box, ["rev-parse", "main"]),
            snapshot: packed.snapshot,
          })
          .pipe(Effect.flip);
        assert.equal(mismatched._tag, "HandoffGitStepError");
        assert.equal(yield* sh(box, ["for-each-ref", "refs/heads/fix/login"]), "");
        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "h6",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(yield* sh(worktree, ["rev-parse", "HEAD"]), packed.tip);

        // Another move aimed at the same path lands beside the checkout there, in a folder of its
        // own. When that is taken too, the apply fails without touching either.
        const again = handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "h6",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        const beside = yield* again;
        assert.equal(applied.worktreePath, worktree);
        assert.equal(beside.worktreePath, `${worktree}-h6`);
        assert.isNull(beside.branch);
        const occupied = yield* again.pipe(Effect.flip);
        assert.equal(occupied._tag, "HandoffGitStepError");
        assert.include(occupied.message, "already sits");
        assert.equal(yield* sh(beside.worktreePath, ["rev-parse", "HEAD"]), packed.tip);
        yield* beside.undo;
        assert.isFalse(yield* fileSystem.exists(beside.worktreePath));
        assert.equal(yield* sh(worktree, ["rev-parse", "HEAD"]), packed.tip);

        // A caller whose own next step fails leaves neither the checkout nor the branch.
        yield* applied.undo;
        assert.isFalse(yield* fileSystem.exists(worktree));
        assert.equal(yield* sh(box, ["for-each-ref", "refs/heads/fix/login"]), "");
      }),
    ),
  );

  it.effect("fetches the base a bundle builds on, and refuses work over the size limit", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        // The laptop's branch builds on a commit pushed after the box cloned.
        yield* fileSystem.writeFileString(path.join(laptop, "pushed.ts"), "export const p = 1;\n");
        yield* sh(laptop, ["add", "."]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "pushed later"]);
        // Pushed through the remote, so the laptop knows origin has it and the
        // bundle leaves it out: the box has to fetch it.
        yield* sh(laptop, ["push", "--quiet", "origin", "main"]);
        yield* workOnLaptop(laptop);
        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h4", outDir });
        assert.isFalse(
          (yield* sh(path.dirname(packed.bundlePath), [
            "bundle",
            "list-heads",
            packed.bundlePath,
          ])).includes(yield* sh(laptop, ["rev-parse", "main"])),
        );
        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: path.join(root, "box-worktree"),
          handoffId: "h4",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(applied.branch, "fix/login");
        assert.isTrue(yield* fileSystem.exists(path.join(root, "box-worktree", "pushed.ts")));

        // An untracked file bigger than a handoff carries, and incompressible.
        const random = yield* SecureRandom.SecureRandom;
        yield* fileSystem.writeFile(
          path.join(laptop, "big.bin"),
          yield* random.randomBytes(HandoffGit.MAX_HANDOFF_BUNDLE_BYTES + 1024).pipe(Effect.orDie),
        );
        const tooLarge = yield* handoff
          .pack({ cwd: laptop, handoffId: "h5", outDir })
          .pipe(Effect.flip);
        assert.equal(tooLarge._tag, "HandoffTooLargeError");
        assert.isFalse(yield* fileSystem.exists(path.join(outDir, "h5.bundle")));
      }),
    ),
  );

  it.effect("moves a branch its remote deleted, without fetching every remote", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root, origin } = yield* repos;
        yield* workOnLaptop(laptop);
        // Merged and deleted there; the laptop still has the remote-tracking branch.
        yield* sh(laptop, ["push", "--quiet", "origin", "fix/login"]);
        yield* sh(root, ["--git-dir", origin, "update-ref", "-d", "refs/heads/fix/login"]);
        yield* sh(box, ["remote", "add", "fork", path.join(root, "seed")]);
        // Asked first, and lacks the commit.
        yield* sh(box, ["config", "branch.fix/login.remote", "fork"]);

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "deleted", outDir });
        const worktree = path.join(root, "box-worktree");
        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: worktree,
          handoffId: "deleted",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(applied.branch, "fix/login");
        assert.equal(yield* sh(worktree, ["rev-parse", "HEAD"]), packed.tip);
        assert.equal(yield* sh(box, ["for-each-ref", "refs/remotes/fork"]), "");
      }),
    ),
  );

  it.effect("fetches the bundle base from another remote when origin times out", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root, origin } = yield* repos;
        // Both checkouts cloned with `git clone --origin gitlab`.
        yield* sh(laptop, ["remote", "rename", "origin", "gitlab"]);
        yield* sh(box, ["remote", "rename", "origin", "gitlab"]);
        // A branch published after the box cloned; the laptop is clean and 0 ahead of it.
        yield* sh(laptop, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(path.join(laptop, "pushed.ts"), "export const p = 1;\n");
        yield* sh(laptop, ["add", "."]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "pushed"]);
        yield* sh(laptop, ["push", "--quiet", "-u", "gitlab", "fix/login"]);
        const published = yield* sh(laptop, ["rev-parse", "HEAD"]);

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "gitlab", outDir });
        // Published history stays out: the bundle builds on the commit the remote has.
        const header =
          (yield* fileSystem.readFileString(packed.bundlePath, "latin1")).split("\n\n")[0] ?? "";
        assert.isTrue(header.split("\n").some((line) => line.startsWith(`-${published}`)));
        assert.equal(packed.baseRemoteUrl, origin);

        const requested = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const server = yield* HttpServer.serve(
          Deferred.succeed(requested, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as(HttpServerResponse.empty({ status: 503 })),
          ),
        ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.fresh, Layer.build);
        yield* Effect.addFinalizer(() => Deferred.succeed(release, undefined));
        const address = Context.get(server, HttpServer.HttpServer).address;
        if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
        yield* sh(box, ["remote", "add", "origin", `http://127.0.0.1:${address.port}/repo.git`]);
        const applying = yield* Effect.forkScoped(
          handoff
            .apply({
              repoRoot: box,
              worktreePath: path.join(root, "box-worktree"),
              handoffId: "gitlab",
              bundlePath: packed.bundlePath,
              branch: packed.branch,
              tip: packed.tip,
              snapshot: packed.snapshot,
            })
            .pipe(Effect.result),
        );
        yield* Deferred.await(requested);
        yield* TestClock.adjust("2 minutes");
        const moved = yield* Fiber.join(applying);
        assert.equal(moved._tag, "Success", moved._tag === "Failure" ? moved.failure.message : "");
        if (moved._tag === "Success") assert.equal(moved.success.branch, "fix/login");
        assert.isTrue(yield* fileSystem.exists(path.join(root, "box-worktree", "pushed.ts")));
      }),
    ),
  );

  it.effect("keeps commits only a fork remote has when the branch tracks it beside origin", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root, origin } = yield* repos;
        const fork = path.join(root, "fork.git");
        yield* sh(root, ["clone", "--quiet", "--bare", origin, fork]);
        yield* sh(laptop, ["remote", "add", "me", fork]);
        yield* sh(laptop, ["checkout", "--quiet", "-b", "feat"]);
        yield* fileSystem.writeFileString(path.join(laptop, "forked.ts"), "export const f = 1;\n");
        yield* sh(laptop, ["add", "."]);
        yield* sh(laptop, ["commit", "--quiet", "-m", "on the fork"]);
        yield* sh(laptop, ["push", "--quiet", "-u", "me", "feat"]);

        const packed = yield* handoff.pack({ cwd: laptop, handoffId: "fork", outDir });
        assert.equal(packed.baseRemoteUrl, origin);

        // The box cloned upstream only and cannot fetch from the fork.
        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: path.join(root, "box-worktree"),
          handoffId: "fork",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.equal(applied.branch, "feat");
        assert.isTrue(yield* fileSystem.exists(path.join(root, "box-worktree", "forked.ts")));
      }),
    ),
  );

  it.effect("carries deleting every tracked file in a SHA-256 repository", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { root, outDir } = yield* repos;

        const sha256Origin = path.join(root, "sha256-origin.git");
        const sha256Laptop = path.join(root, "sha256-laptop");
        const sha256Box = path.join(root, "sha256-box");
        yield* sh(root, [
          "init",
          "--quiet",
          "--bare",
          "--object-format=sha256",
          "--initial-branch=main",
          sha256Origin,
        ]);
        yield* fileSystem.makeDirectory(sha256Laptop);
        yield* sh(sha256Laptop, [
          "init",
          "--quiet",
          "--object-format=sha256",
          "--initial-branch=main",
        ]);
        yield* fileSystem.writeFileString(
          path.join(sha256Laptop, "only.ts"),
          "export const only = 1;\n",
        );
        yield* sh(sha256Laptop, ["add", "."]);
        yield* sh(sha256Laptop, ["commit", "--quiet", "-m", "start"]);
        yield* sh(sha256Laptop, ["remote", "add", "origin", sha256Origin]);
        yield* sh(sha256Laptop, ["push", "--quiet", "origin", "main"]);
        yield* sh(root, ["clone", "--quiet", sha256Origin, sha256Box]);

        yield* sh(sha256Laptop, ["checkout", "--quiet", "-b", "delete-all"]);
        yield* fileSystem.remove(path.join(sha256Laptop, "only.ts"));
        const packed = yield* handoff.pack({ cwd: sha256Laptop, handoffId: "sha256-del", outDir });
        const worktree = path.join(root, "sha256-wt");
        yield* handoff.apply({
          repoRoot: sha256Box,
          worktreePath: worktree,
          handoffId: "sha256-del",
          bundlePath: packed.bundlePath,
          branch: packed.branch,
          tip: packed.tip,
          snapshot: packed.snapshot,
        });
        assert.deepEqual(yield* status(worktree), [" D only.ts"]);
        assert.isFalse(yield* fileSystem.exists(path.join(worktree, "only.ts")));
      }),
    ),
  );

  /** A snapshot bundle built in the index: a case-insensitive laptop could not hold these names. */
  const snapshotOf = (input: {
    readonly laptop: string;
    readonly outDir: string;
    readonly root: string;
    readonly handoffId: string;
    readonly remove: string | undefined;
    readonly adds: ReadonlyArray<string>;
  }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { laptop, outDir, root, handoffId, remove, adds } = input;
      const tip = yield* sh(laptop, ["rev-parse", "HEAD"]);
      const appBlob = yield* sh(laptop, ["rev-parse", "HEAD:app.ts"]);
      const env = { GIT_INDEX_FILE: path.join(root, `${handoffId}.index`) };
      const exact = ["-c", "core.ignorecase=false", "update-index"];
      yield* sh(laptop, ["read-tree", "HEAD"], env);
      if (remove !== undefined) {
        yield* sh(laptop, [...exact, "--force-remove", remove], env);
      }
      for (const add of adds) {
        yield* sh(laptop, [...exact, "--add", "--cacheinfo", `100644,${appBlob},${add}`], env);
      }
      const tree = yield* sh(laptop, ["write-tree"], env);
      const snapshot = yield* sh(laptop, ["commit-tree", tree, "-p", tip, "-m", "snapshot"]);
      const ref = `refs/t3code/handoff/${handoffId}/snapshot`;
      yield* sh(laptop, ["update-ref", ref, snapshot]);
      const bundlePath = path.join(outDir, `${handoffId}.bundle`);
      yield* sh(laptop, ["bundle", "create", bundlePath, ref, "--not", "--remotes=origin"]);
      return { tip, snapshot, bundlePath };
    });

  it.effect("refuses paths that differ only in case when this checkout ignores case", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        // A case-insensitive checkout (Windows, macOS): git records it at clone time.
        yield* sh(box, ["config", "core.ignorecase", "true"]);

        const cases = [
          // app.ts became App.ts: checking out the new name and removing the old one meet.
          { handoffId: "case-rename", remove: "app.ts", adds: ["App.ts"] },
          // An untracked APP.ts beside the tracked app.ts: one name cannot hold both.
          { handoffId: "case-twins", remove: undefined, adds: ["APP.ts"] },
          // NTFS folds both sigmas to one capital, which lowercasing alone keeps apart.
          { handoffId: "case-sigma", remove: undefined, adds: ["\u03c3.ts", "\u03c2.ts"] },
          // A file and a directory of one name: the directory's files cannot land beside it.
          { handoffId: "case-dir", remove: undefined, adds: ["Docs", "docs/setup.md"] },
          // The same, one directory down.
          { handoffId: "case-deep", remove: undefined, adds: ["a/Docs/x.md", "a/docs/y.md"] },
        ];
        for (const { handoffId, ...shape } of cases) {
          const { tip, snapshot, bundlePath } = yield* snapshotOf({
            laptop,
            outDir,
            root,
            handoffId,
            ...shape,
          });
          const worktreePath = path.join(root, `${handoffId}-checkout`);
          const refused = yield* handoff
            .apply({
              repoRoot: box,
              worktreePath,
              handoffId,
              bundlePath,
              branch: null,
              tip,
              snapshot,
            })
            .pipe(Effect.flip);
          assert.match(refused.message, /differ only in letter case/, handoffId);
          // Refused before anything was made.
          assert.isFalse(yield* fileSystem.exists(worktreePath));
          assert.equal(yield* sh(box, ["for-each-ref", "refs/t3code"]), "");
          assert.notInclude(yield* sh(box, ["worktree", "list", "--porcelain"]), handoffId);
        }
      }),
    ),
  );

  it.effect("keeps paths apart that this checkout's case folding tells apart", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const handoff = yield* HandoffGit.HandoffGit;
        const { laptop, box, outDir, root } = yield* repos;
        yield* sh(box, ["config", "core.ignorecase", "true"]);
        // The Kelvin sign lowercases to k, but NTFS leaves it as its own letter.
        const handoffId = "case-kelvin";
        const { tip, snapshot, bundlePath } = yield* snapshotOf({
          laptop,
          outDir,
          root,
          handoffId,
          remove: undefined,
          adds: ["k.ts", "\u212a.ts"],
        });
        const applied = yield* handoff.apply({
          repoRoot: box,
          worktreePath: path.join(root, `${handoffId}-checkout`),
          handoffId,
          bundlePath,
          branch: null,
          tip,
          snapshot,
        });
        assert.isDefined(applied);
      }),
    ),
  );

  it.effect(
    "gives each submodule its own checkout time instead of one budget the earlier ones use up",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const handoff = yield* HandoffGit.HandoffGit;
          const { root, laptop, box, outDir } = yield* repos;
          // Dumb-HTTP git server whose responses for each submodule can be held back once gated.
          let gated = false;
          const requested = { a: yield* Deferred.make<void>(), b: yield* Deferred.make<void>() };
          const released = { a: yield* Deferred.make<void>(), b: yield* Deferred.make<void>() };
          yield* Effect.addFinalizer(() =>
            Effect.all([
              Deferred.succeed(released.a, undefined),
              Deferred.succeed(released.b, undefined),
            ]),
          );
          const server = yield* HttpServer.serve(
            Effect.gen(function* () {
              const request = yield* HttpServerRequest.HttpServerRequest;
              const rel = decodeURIComponent(request.url.split("?")[0] ?? "/").replace(/^\/+/, "");
              const which = rel.startsWith("sub-a.git/")
                ? "a"
                : rel.startsWith("sub-b.git/")
                  ? "b"
                  : null;
              if (gated && which !== null) {
                yield* Deferred.succeed(requested[which], undefined);
                yield* Deferred.await(released[which]);
              }
              const bytes = yield* fileSystem.readFile(path.join(root, rel)).pipe(Effect.option);
              return bytes._tag === "None"
                ? HttpServerResponse.empty({ status: 404 })
                : HttpServerResponse.uint8Array(bytes.value, { status: 200 });
            }),
          ).pipe(Layer.provideMerge(NodeHttpServer.layerTest), Layer.fresh, Layer.build);
          const address = Context.get(server, HttpServer.HttpServer).address;
          if (address._tag === "UnixPathAddress")
            return yield* Effect.die("expected a TCP address");
          const baseUrl = `http://127.0.0.1:${address.port}`;
          const subA = yield* makeHttpSubmodule(root, baseUrl, "sub-a", { "a.ts": "export {};\n" });
          const subB = yield* makeHttpSubmodule(root, baseUrl, "sub-b", { "b.ts": "export {};\n" });
          yield* sh(laptop, ["checkout", "--quiet", "-b", "two-subs"]);
          yield* sh(laptop, ["submodule", "add", "--quiet", subA.url, "a"]);
          yield* sh(laptop, ["submodule", "add", "--quiet", subB.url, "b"]);
          yield* sh(laptop, ["commit", "--quiet", "-m", "Add two submodules"]);
          const packed = yield* handoff.pack({ cwd: laptop, handoffId: "two-subs", outDir });

          gated = true;
          const worktree = path.join(root, "wt-two-subs");
          const applying = yield* Effect.forkScoped(
            handoff
              .apply({
                repoRoot: box,
                worktreePath: worktree,
                handoffId: "two-subs",
                bundlePath: packed.bundlePath,
                branch: packed.branch,
                tip: packed.tip,
                snapshot: packed.snapshot,
              })
              .pipe(Effect.result),
          );
          // A large first submodule takes 100 s, a small second one 30 s: each fits in two
          // minutes on its own, so neither should be reported as having taken too long.
          yield* Deferred.await(requested.a);
          yield* TestClock.adjust("100 seconds");
          yield* Deferred.succeed(released.a, undefined);
          yield* Deferred.await(requested.b);
          yield* TestClock.adjust("30 seconds");
          yield* Deferred.succeed(released.b, undefined);
          const moved = yield* Fiber.join(applying);
          assert.equal(
            moved._tag,
            "Success",
            moved._tag === "Failure" ? moved.failure.message : "",
          );
          assert.isTrue(yield* fileSystem.exists(path.join(worktree, "a", "a.ts")));
          assert.isTrue(yield* fileSystem.exists(path.join(worktree, "b", "b.ts")));
        }),
      ),
  );
});

// The other program is stood in for by a read-only folder, which only root can empty.
it.live.skipIf(HostProcess.Platform.defaultValue() === "win32" || process.getuid?.() === 0)(
  "takes a checkout back whole after another program had it open for a moment",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptop, box, outDir } = yield* repos;
        const worktree = path.join(root, "box-worktree");
        const held = path.join(worktree, "held");
        const outside = path.join(root, "outside");
        yield* fileSystem.makeDirectory(outside);
        yield* fileSystem.writeFileString(path.join(outside, "kept.txt"), "kept");
        const delegate = yield* ChildProcessSpawner.ChildProcessSpawner;
        let attempts = 0;
        const spawner = ChildProcessSpawner.make((child) =>
          Effect.gen(function* () {
            const handle = yield* delegate.spawn(child);
            if (
              !ChildProcess.isStandardCommand(child) ||
              !child.args.includes("__remove-worktree-contents") ||
              ++attempts > 1
            )
              return handle;
            return ChildProcessSpawner.makeHandle({
              ...handle,
              exitCode: handle.exitCode.pipe(
                Effect.tap(() => fileSystem.chmod(held, 0o755).pipe(Effect.orDie)),
              ),
            });
          }),
        );
        yield* Effect.gen(function* () {
          const handoff = yield* HandoffGit.HandoffGit;
          yield* workOnLaptop(laptop);
          const packed = yield* handoff.pack({ cwd: laptop, handoffId: "h-held", outDir });
          const applied = yield* handoff.apply({
            repoRoot: box,
            worktreePath: worktree,
            handoffId: "h-held",
            bundlePath: packed.bundlePath,
            branch: packed.branch,
            tip: packed.tip,
            snapshot: packed.snapshot,
          });
          // The moved edits are uncommitted here, which must not rule out another try.
          assert.isNotEmpty(yield* status(worktree));
          yield* fileSystem.makeDirectory(held);
          yield* fileSystem.writeFileString(path.join(held, "open.txt"), "open");
          yield* fileSystem.symlink(outside, path.join(worktree, "link"));
          yield* fileSystem.chmod(held, 0o555);
          yield* applied.undo.pipe(Effect.provideService(HostProcess.Platform, "win32"));
        }).pipe(
          Effect.provide(
            Layer.fresh(HandoffGit.layer).pipe(
              Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
            ),
          ),
        );

        assert.equal(attempts, 2);
        assert.deepEqual(
          (yield* fileSystem.readDirectory(root)).filter((name) => name.includes("worktree")),
          [],
        );
        assert.lengthOf((yield* sh(box, ["worktree", "list"])).split("\n"), 1);
        assert.equal(yield* fileSystem.readFileString(path.join(outside, "kept.txt")), "kept");
      }),
    ).pipe(Effect.provide(layer)),
);
