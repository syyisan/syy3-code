import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { readAntigravityClientTextFile } from "./AntigravityClientFiles.ts";
import { readAntigravityPreEditFile } from "./AntigravityEditLocation.ts";

// Elsewhere `//tmp/x` opens `/tmp/x` while reading as a share, so a real link stands in for one.
it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "reads what an agent names without following a link onto another share",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const parent = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ag-share-" }),
      );
      const workspace = path.join(parent, "workspace");
      const added = path.join(parent, "added");
      yield* fileSystem.makeDirectory(workspace);
      yield* fileSystem.makeDirectory(added);
      const file = path.join(workspace, "notes.txt");
      yield* fileSystem.writeFileString(file, "notes");
      const addedFile = path.join(added, "more.txt");
      yield* fileSystem.writeFileString(addedFile, "more");
      const opened = path.join(parent, "opened");
      yield* fileSystem.symlink(workspace, opened);
      yield* fileSystem.symlink("notes.txt", path.join(workspace, "local.txt"));
      const onShare = path.join(workspace, "on-share.txt");
      yield* fileSystem.symlink(`/${file}`, onShare);

      const resolved: Array<string> = [];
      const recording: FileSystem.FileSystem = {
        ...fileSystem,
        realPath: (target) => {
          resolved.push(target);
          return fileSystem.realPath(target);
        },
      };
      const folders = [opened, added];
      const read = (target: string, platform: NodeJS.Platform) =>
        readAntigravityClientTextFile({
          fileSystem: recording,
          path,
          cwd: opened,
          allowedRoots: folders,
          request: { sessionId: "session", path: target },
        }).pipe(
          Effect.map(({ content }) => content),
          Effect.provideService(HostProcess.Platform, platform),
        );
      const preEdit = (target: string, platform: NodeJS.Platform) =>
        readAntigravityPreEditFile(target, { path, platform, folders });

      for (const [target, content] of [
        [path.join(opened, "notes.txt"), "notes"],
        [path.join(opened, "local.txt"), "notes"],
        [file, "notes"],
        [addedFile, "more"],
      ] as const) {
        expect(yield* read(target, "win32")).toBe(content);
        expect(preEdit(target, "win32")).toBe(content);
      }
      expect(yield* read("notes.txt", "win32")).toBe("notes");

      resolved.length = 0;
      for (const target of [onShare, path.join(opened, "on-share.txt")]) {
        const error = yield* read(target, "win32").pipe(Effect.flip);
        expect(error.message).toBe(`Path '${target}' is outside the session workspace.`);
        expect(preEdit(target, "win32")).toBeUndefined();
        expect(yield* read(target, "linux")).toBe("notes");
        expect(preEdit(target, "linux")).toBe("notes");
      }
      expect(resolved.filter((target) => target.endsWith("on-share.txt"))).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
