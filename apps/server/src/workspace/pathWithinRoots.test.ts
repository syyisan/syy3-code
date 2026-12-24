import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { realPathWithinRoots } from "./pathWithinRoots.ts";

it.layer(NodeServices.layer)("realPathWithinRoots", (it) => {
  it.effect("follows links only while they stay inside the roots", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "roots-" }));
      const at = (...names: string[]) => path.join(base, ...names);
      for (const folder of ["work", "work-other", "temp", "outside"])
        yield* fs.makeDirectory(at(folder));
      for (const file of ["work", "work-other", "temp", "outside"])
        yield* fs.writeFileString(at(file, "a.png"), "");
      yield* fs.symlink(at("work"), at("alias"));
      yield* fs.symlink("a.png", at("work", "same.png"));
      yield* fs.symlink(at("temp"), at("work", "to-temp"));
      yield* fs.symlink(at("outside", "a.png"), at("work", "out.png"));
      yield* fs.symlink(at("outside"), at("work", "out"));
      // Ends inside the root, but only by passing through a folder outside it.
      yield* fs.symlink(at("work", "a.png"), at("outside", "back.png"));
      yield* fs.symlink(at("outside", "back.png"), at("work", "round.png"));
      // The system follows `out` before `..`, which leaves the root; `work/a.png` is a decoy.
      yield* fs.symlink("out/../a.png", at("work", "up.png"));
      yield* fs.symlink(`${at("work")}/out/../a.png`, at("work", "up-absolute.png"));
      yield* fs.symlink("to-temp/../temp/a.png", at("work", "via-temp.png"));
      yield* fs.symlink("../temp/a.png", at("work", "sibling.png"));
      yield* fs.symlink("../outside/../work/a.png", at("work", "past-outside.png"));
      yield* fs.symlink("loop.png", at("work", "loop.png"));

      const resolve = (target: string, work = at("work")) =>
        Effect.promise(() => realPathWithinRoots({ path, target, roots: [work, at("temp")] }));
      assert.equal(yield* resolve(at("work", "a.png")), at("work", "a.png"));
      assert.equal(yield* resolve(at("work", "same.png")), at("work", "a.png"));
      assert.equal(yield* resolve(at("work", "to-temp", "a.png")), at("temp", "a.png"));
      assert.equal(yield* resolve(at("work", "via-temp.png")), at("temp", "a.png"));
      assert.equal(yield* resolve(at("work", "sibling.png")), at("temp", "a.png"));
      assert.equal(yield* resolve(at("alias", "a.png"), at("alias")), at("work", "a.png"));
      assert.equal(yield* resolve(at("work", "a.png"), at("alias")), at("work", "a.png"));
      for (const refused of [
        at("outside", "a.png"),
        at("work-other", "a.png"),
        `${at("work")}/../outside/a.png`,
        at("work", "out.png"),
        at("work", "out", "a.png"),
        at("work", "round.png"),
        at("work", "up.png"),
        // Node resolves `..` in an absolute target before it writes a Windows link.
        ...(path.sep === "\\" ? [] : [at("work", "up-absolute.png")]),
        at("work", "past-outside.png"),
        at("work", "loop.png"),
        at("work", "missing.png"),
      ]) {
        assert.isNull(yield* resolve(refused), refused);
      }
    }),
  );
});
