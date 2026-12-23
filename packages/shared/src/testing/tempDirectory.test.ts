import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";

import { makeTempDirectoryScoped } from "./tempDirectory.ts";

it.layer(NodeServices.layer)("makeTempDirectoryScoped", (it) => {
  it.effect("removes a directory that is busy at first", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      let removals = 0;
      const directory = yield* makeTempDirectoryScoped({ prefix: "t3-busy-" }).pipe(
        Effect.tap((created) => fileSystem.writeFileString(`${created}/file`, "text")),
        Effect.provideService(FileSystem.FileSystem, {
          ...fileSystem,
          remove: (path, options) =>
            Effect.suspend(() => {
              removals += 1;
              return removals < 3
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "Busy",
                      module: "FileSystem",
                      method: "remove",
                      pathOrDescriptor: path,
                    }),
                  )
                : fileSystem.remove(path, options);
            }),
        }),
        Effect.scoped,
      );

      assert.equal(removals, 3);
      assert.isFalse(yield* fileSystem.exists(directory));
    }),
  );
});
