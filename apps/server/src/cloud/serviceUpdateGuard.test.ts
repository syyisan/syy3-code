// @effect-diagnostics nodeBuiltinImport:off - CLI integration exercises the filesystem boundary.
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as NetService from "@t3tools/shared/Net";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import { Command } from "effect/cli";
import * as SqlClient from "effect/sql/SqlClient";

import { cli } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import { SERVICE_LAUNCHER_PROTOCOL, type ServiceUpdateRecord } from "./serviceProtocol.ts";
import { outsideServiceUpdate } from "./serviceUpdateGuard.ts";

const runCli = (args: ReadonlyArray<string>) => Command.runWith(cli, { version: "0.0.0" })(args);

const makeHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-guard-" });
  const paths = yield* ServerConfig.deriveServerPaths(baseDir, undefined);
  yield* fs.makeDirectory(NodePath.join(baseDir, "runtime"), { recursive: true });
  const statePath = NodePath.join(baseDir, "runtime", "service-state.json");
  const record = (id: string, status: ServiceUpdateRecord["status"]) =>
    fs.writeFileString(
      statePath,
      JSON.stringify({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: status === "committed" ? "1.1.0" : "1.0.0",
        update: {
          id,
          fromVersion: "1.0.0",
          targetVersion: "1.1.0",
          status,
          ...(status === "pending" ? { dbPath: paths.dbPath } : {}),
        },
      }),
    );
  const rows = Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    return {
      links: yield* sql`SELECT id, revoked_at FROM auth_pairing_links ORDER BY id`,
      sessions: yield* sql`SELECT session_id, revoked_at FROM auth_sessions ORDER BY session_id`,
      projects: yield* sql`SELECT project_id, title FROM projection_projects ORDER BY project_id`,
      peers: yield* sql`SELECT environment_id FROM peer_environment_links`,
    };
  }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: paths.dbPath, readonly: true })));
  return { fs, baseDir, statePath, paths, record, rows };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "CLI changes around a service update",
  (it) => {
    it.effect("refuses changes while an update is pending, and still answers reads", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { fs, baseDir, paths, record, rows } = yield* makeHome;
          const inHome = (...args: ReadonlyArray<string>) =>
            runCli([...args, "--base-dir", baseDir]);
          const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-workspace-" });
          const other = yield* fs.makeTempDirectoryScoped({ prefix: "t3-update-workspace-" });

          yield* record("earlier", "rolled-back");
          yield* inHome("project", "add", workspace, "--title", "Kept");
          yield* inHome("auth", "pairing", "create");
          const before = yield* rows;
          assert.lengthOf(before.projects, 1);
          assert.lengthOf(before.links, 1);
          const { id } = before.links[0] as { readonly id: string };
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            yield* sql`
              INSERT INTO peer_environment_links (
                environment_id, secret_name, label, urls_json, access, linked_at, expires_at, fenced
              ) VALUES (
                'peer-1', 'peer-secret', 'Peer', '[]', 'auto',
                '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 1
              )
            `;
          }).pipe(Effect.provide(NodeSqliteClient.layer({ filename: paths.dbPath })));
          const linked = yield* rows;

          yield* record("trial", "pending");
          for (const args of [
            ["project", "add", other],
            ["project", "rename", workspace, "Lost"],
            ["auth", "pairing", "create"],
            ["auth", "pairing", "revoke", id],
            ["auth", "session", "issue"],
            ["environment", "link", "http://127.0.0.1:1", "--pairing-code", "unused"],
            ["environment", "unlink", "peer-1"],
          ]) {
            const refused = yield* inHome(...args).pipe(Effect.flip);
            assert.propertyVal(refused, "_tag", "ServiceUpdateInProgressError", args.join(" "));
            assert.include(String((refused as Error).message), "Wait for the update to finish");
          }
          assert.deepEqual(yield* rows, linked);

          yield* inHome("auth", "pairing", "list");
          yield* inHome("auth", "session", "list");
          yield* inHome("environment", "list");

          yield* record("trial", "rolled-back");
          yield* inHome("project", "rename", workspace, "Renamed");
          assert.propertyVal((yield* rows).projects[0], "title", "Renamed");
        }),
      ),
    );

    it.effect("does not report success for a change an update started during", () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { fs, statePath, paths, record } = yield* makeHome;
          const change = (during: Effect.Effect<void, PlatformError.PlatformError>) =>
            during.pipe(Effect.as("changed"), outsideServiceUpdate(paths.serverRuntimeStatePath));

          assert.equal(yield* change(Effect.void), "changed");
          yield* record("first", "committed");
          assert.equal(yield* change(Effect.void), "changed");
          for (const status of ["pending", "rolled-back"] as const) {
            const failed = yield* change(record(`during-${status}`, status)).pipe(Effect.flip);
            assert.propertyVal(failed, "_tag", "ServiceUpdateStartedError");
            yield* record("first", "committed");
          }
          for (const during of [
            record("first", "pending"),
            fs.writeFileString(statePath, JSON.stringify({ activeVersion: "1.1.0" })),
            fs.remove(statePath),
          ]) {
            const failed = yield* change(during).pipe(Effect.flip);
            assert.propertyVal(failed, "_tag", "ServiceUpdateStartedError");
            yield* record("first", "committed");
          }
        }),
      ),
    );
  },
);

it.live("waits out a briefly unreadable service state, and refuses one that stays unreadable", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const { fs, statePath, paths, record } = yield* makeHome;
      let changes = 0;
      const change = (failures: number) => {
        let left = failures;
        return Effect.sync(() => ++changes).pipe(
          outsideServiceUpdate(paths.serverRuntimeStatePath),
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            readFileString: (path, encoding) =>
              Effect.suspend(() =>
                left-- > 0
                  ? Effect.fail(
                      PlatformError.systemError({
                        _tag: "Busy",
                        module: "FileSystem",
                        method: "readFileString",
                        pathOrDescriptor: path,
                      }),
                    )
                  : fs.readFileString(path, encoding),
              ),
          }),
        );
      };

      yield* record("trial", "pending");
      assert.propertyVal(
        yield* change(2).pipe(Effect.flip),
        "_tag",
        "ServiceUpdateInProgressError",
      );
      yield* record("trial", "committed");
      assert.propertyVal(
        yield* change(Infinity).pipe(Effect.flip),
        "_tag",
        "ServiceStateUnreadableError",
      );
      for (const contents of ["{", "null", '{"update":{"status":"pending"}}']) {
        yield* fs.writeFileString(statePath, contents);
        assert.deepInclude(yield* change(0).pipe(Effect.flip), {
          _tag: "ServiceStateUnreadableError",
          changeMade: false,
        });
      }
      assert.equal(changes, 0);

      yield* record("trial", "committed");
      assert.equal(yield* change(2), 1);
      const corrupted = yield* fs
        .writeFileString(statePath, "{")
        .pipe(outsideServiceUpdate(paths.serverRuntimeStatePath), Effect.flip);
      assert.deepInclude(corrupted, { _tag: "ServiceStateUnreadableError", changeMade: true });
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
