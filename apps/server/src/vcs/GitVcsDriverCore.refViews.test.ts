import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { isOriginRefShadowedByLocal } from "@t3tools/shared/git";
import { makeTempDirectoryScoped } from "@t3tools/shared/testing/tempDirectory";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";

vi.mock("@t3tools/shared/git", { spy: true });

const layerTest = GitVcsDriver.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-git-ref-views-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

it.effect("sorts out the remote refs once for all pages of one snapshot", () =>
  Effect.gen(function* () {
    const driver = yield* GitVcsDriver.GitVcsDriver;
    const cwd = yield* makeTempDirectoryScoped({ prefix: "git-ref-views-" });
    const git = (...args: ReadonlyArray<string>) =>
      driver.execute({ operation: "test.git", cwd, args, timeoutMs: 10_000 });
    yield* git("init", "-b", "main");
    yield* git("config", "user.email", "test@example.com");
    yield* git("config", "user.name", "Test");
    yield* git("commit", "--allow-empty", "-m", "first");
    yield* git("remote", "add", "origin", "https://example.invalid/repo.git");
    for (const name of ["main", "one", "two"]) {
      yield* git("update-ref", `refs/remotes/origin/${name}`, "HEAD");
    }
    const page = (cursor: number) =>
      driver
        .listRefs({ cwd, cursor, limit: 1 })
        .pipe(Effect.map((result) => result.refs.map((ref) => ref.name)));
    const shadowed = vi.mocked(isOriginRefShadowedByLocal);

    expect(yield* page(0)).toEqual(["main"]);
    const firstPageCalls = shadowed.mock.calls.length;
    expect(firstPageCalls).toBeGreaterThan(0);
    expect([...(yield* page(1)), ...(yield* page(2))]).toEqual(["origin/one", "origin/two"]);
    expect(shadowed.mock.calls.length).toBe(firstPageCalls);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
