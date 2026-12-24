import { assert, describe, it } from "@effect/vitest";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";

import * as OriginCli from "./OriginCli.ts";
import * as OriginSourceControlProvider from "./OriginSourceControlProvider.ts";

type HostService = SourceControlHost.SourceControlHost["Service"];

const unusedService = <T extends object>(name: string): T =>
  new Proxy({} as T, {
    get: (_, property) => () => Effect.die(`unexpected ${name}.${String(property)} call`),
  });

const makeProvider = (api: OriginCli.OriginCli["Service"]["api"]) =>
  OriginSourceControlProvider.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeFileSystem.layer,
        Layer.succeed(SourceControlHost.SourceControlHost, {
          settings: unusedService<HostService["settings"]>("host.settings"),
          process: unusedService<HostService["process"]>("host.process"),
          git: unusedService<HostService["git"]>("host.git"),
        }),
        Layer.mock(OriginCli.OriginCli)({ api }),
      ),
    ),
  );

describe("OriginSourceControlProvider.getRepositoryCloneUrls", () => {
  it.effect("normalizes owner/name and Cursor Origin URLs before querying the API", () =>
    Effect.gen(function* () {
      const requestedPaths: Array<string> = [];
      const provider = yield* makeProvider((input, schema) => {
        requestedPaths.push(input.path);
        return Schema.decodeEffect(schema)({ name: "mic-mute-tray" }).pipe(Effect.orDie);
      });

      const validInputs = [
        "bedair81/mic-mute-tray",
        "  bedair81/mic-mute-tray.git  ",
        "https://origin.cursor.com/bedair81/mic-mute-tray.git",
        "https://origin.cursor.com/bedair81/mic-mute-tray/",
        "git@origin.cursor.com:bedair81/mic-mute-tray.git",
        "ssh://git@origin.cursor.com/bedair81/mic-mute-tray.git",
        "https://cursor.com/codebase/bedair81/mic-mute-tray",
        "https://www.cursor.com/codebase/bedair81/mic-mute-tray/",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/tree/main",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/blob/main/README.md",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/tree",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/pulls",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/pull/42/files",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/commits",
        "https://cursor.com/codebase/bedair81/mic-mute-tray/commit/abc1234",
      ];

      for (const repository of validInputs) {
        const result = yield* provider.getRepositoryCloneUrls({ cwd: "/repo", repository });
        assert.deepStrictEqual(
          result,
          {
            nameWithOwner: "bedair81/mic-mute-tray",
            url: "https://origin.cursor.com/bedair81/mic-mute-tray.git",
            sshUrl: "https://origin.cursor.com/bedair81/mic-mute-tray.git",
          },
          repository,
        );
      }

      assert.deepStrictEqual(
        requestedPaths,
        validInputs.map(() => "/v1/origin/repos/bedair81/mic-mute-tray"),
      );
    }),
  );

  it.effect("asks for any other input as it is written and passes the answer on unchanged", () =>
    Effect.gen(function* () {
      const requestedPaths: Array<string> = [];
      const refused = new OriginCli.OriginCliError({
        operation: "getRepositoryCloneUrls",
        cwd: "/repo",
        reason: "not-found",
        httpStatus: 404,
        detail: "repository not found",
      });
      const provider = yield* makeProvider((input) => {
        requestedPaths.push(input.path);
        return Effect.fail(refused);
      });
      for (const repository of [
        "https://cursor.com/codebase/bedair81/mic-mute-tray/issues",
        "https://github.com/bedair81/mic-mute-tray/pull/42",
        "bedair81/missing",
      ]) {
        const error = yield* Effect.flip(
          provider.getRepositoryCloneUrls({ cwd: "/repo", repository }),
        );
        assert.strictEqual(error.detail, refused.detail);
        assert.strictEqual(
          SourceControlProvider.userFacingSourceControlDetail(error.cause),
          undefined,
        );
      }
      assert.deepStrictEqual(
        requestedPaths,
        [
          "https://cursor.com/codebase/bedair81/mic-mute-tray/issues",
          "https://github.com/bedair81/mic-mute-tray/pull/42",
          "bedair81/missing",
        ].map(OriginCli.originRepositoryPath),
      );
    }),
  );
});
