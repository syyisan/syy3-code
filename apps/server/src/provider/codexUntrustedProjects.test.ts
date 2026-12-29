import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { codexUntrustedProjects } from "./codexUntrustedProjects.ts";

/** How the keys spell a folder on the machine running the test. */
const keyOf = (folder: string) =>
  HostProcess.Platform.defaultValue() === "win32" ? folder.toLowerCase() : folder;

it.layer(NodeServices.layer)("codexUntrustedProjects", (it) => {
  it.effect("covers every parent of the folder and of the folder a link leads to", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-codex-untrusted-" }),
      );
      const target = path.join(root, "repo", "packages", "app");
      yield* fileSystem.makeDirectory(target, { recursive: true });
      const link = path.join(root, "link");
      yield* fileSystem.symlink(target, link);

      const projects = yield* codexUntrustedProjects(link);
      for (const folder of [link, target, path.join(root, "repo"), root, path.parse(root).root]) {
        assert.deepEqual(projects[keyOf(folder)], { trust_level: "untrusted" });
      }
    }),
  );

  it.effect("covers what a linked parent folder leads to", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-codex-untrusted-" }),
      );
      const [repo, outside, start] = [
        path.join(root, "repo"),
        path.join(root, "outside"),
        path.join(root, "start"),
      ];
      yield* fileSystem.makeDirectory(path.join(outside, "app"), { recursive: true });
      yield* fileSystem.makeDirectory(repo);
      yield* fileSystem.makeDirectory(start);
      yield* fileSystem.symlink(repo, path.join(start, "middle"));
      yield* fileSystem.symlink(path.join(outside, "app"), path.join(repo, "app"));

      const projects = yield* codexUntrustedProjects(path.join(start, "middle", "app"));
      assert.containsAllKeys(
        projects,
        [repo, outside, path.join(outside, "app"), start].map(keyOf),
      );
    }),
  );

  const windowsKeys = (cwd: string, links: Readonly<Record<string, string>> = {}) =>
    codexUntrustedProjects(cwd).pipe(
      Effect.map((projects) => Object.keys(projects).sort()),
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provide(
        FileSystem.layerNoop({ realPath: (folder) => Effect.succeed(links[folder] ?? folder) }),
      ),
    );

  it.effect("uses the spellings Codex looks up on Windows", () =>
    Effect.gen(function* () {
      const drive = [
        "c:\\",
        "c:\\work",
        "c:\\work\\Äpp",
        "\\\\?\\c:\\",
        "\\\\?\\c:\\work",
        "\\\\?\\c:\\work\\Äpp",
      ].sort();
      for (const cwd of ["C:\\Work\\ÄPP", "c:/Work/ÄPP/", "\\\\?\\C:\\Work\\ÄPP"]) {
        assert.deepEqual(yield* windowsKeys(cwd), drive, cwd);
      }
      const share = [
        "\\\\?\\unc\\server\\share\\",
        "\\\\?\\unc\\server\\share\\repo",
        "\\\\server\\share\\",
        "\\\\server\\share\\repo",
      ].sort();
      for (const cwd of ["\\\\Server\\Share\\Repo", "\\\\?\\UNC\\Server\\Share\\Repo"]) {
        assert.deepEqual(yield* windowsKeys(cwd), share, cwd);
      }
      assert.containsAllKeys(
        Object.fromEntries(
          (yield* windowsKeys("C:\\Link\\App", { "C:\\Link": "\\\\?\\D:\\Repo\\Real" })).map(
            (key) => [key, true],
          ),
        ),
        ["d:\\repo\\real", "d:\\repo", "c:\\link\\app"],
      );
    }),
  );
});
