import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { findAppHomeWork } from "./appHomeWork.ts";

it.layer(NodeServices.layer)("findAppHomeWork", (it) => {
  it.effect("reports only folders that hold work", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "syy3-home-work-" });
      assert.deepStrictEqual(yield* findAppHomeWork(home), {
        projects: null,
        scratch: null,
        worktreesPath: null,
      });

      yield* fs.makeDirectory(path.join(home, "projects", "app"), { recursive: true });
      yield* fs.writeFileString(path.join(home, "projects", ".DS_Store"), "");
      yield* fs.makeDirectory(path.join(home, "scratch"));
      yield* fs.makeDirectory(path.join(home, "worktrees", "repo", "feature"), { recursive: true });
      assert.deepStrictEqual(yield* findAppHomeWork(home), {
        projects: { path: path.join(home, "projects"), count: 1 },
        scratch: null,
        worktreesPath: path.join(home, "worktrees"),
      });
    }),
  );
});
