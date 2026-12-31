import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../../config.ts";
import * as GitVcsDriver from "../GitVcsDriver.ts";
import { copyEmptyRepository, fixtureGit } from "./gitFixtures.ts";

const layer = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "git-fixtures-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("a failed setup command reports what Git printed", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "git-fixtures-" });
    copyEmptyRepository(cwd);
    const git = fixtureGit(yield* GitVcsDriver.GitVcsDriver, "git-fixtures-test");
    yield* git(cwd, ["commit", "--allow-empty", "-m", "initial"]);

    yield* fileSystem.writeFileString(path.join(cwd, ".git", "config.lock"), "");
    const error = yield* git(cwd, ["config", "core.bare", "false"]).pipe(Effect.flip);
    assert.include(error.message, "git config core.bare false exited with 255");
    assert.include(error.message, "could not lock config file");
  }).pipe(Effect.provide(layer), Effect.scoped),
);
