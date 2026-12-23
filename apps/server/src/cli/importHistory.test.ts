// @effect-diagnostics nodeBuiltinImport:off - The test compares real files and databases.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeCryptoLayer from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Command } from "effect/cli";
import { vi } from "vite-plus/test";

import { cli } from "../binCli.ts";
import { importedThreadId } from "../historyImport/HistoryImport.ts";
import { holdServerOwnershipLock } from "../serverOwnership.ts";

const NIGHTLY = "v0.1.18-nightly.20261222.6640";
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const at = "2026-01-01T00:00:00.000Z";
const later = "2026-02-01T00:00:00.000Z";
const modelSelection = { instanceId: "codex", model: "gpt-5.4" };

type Row = Record<string, string | number | null>;
const inserter = (db: NodeSqlite.DatabaseSync) => (table: string, row: Row) => {
  const names = Object.keys(row);
  db.prepare(
    `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
  ).run(...Object.values(row));
};

const threads = (db: NodeSqlite.DatabaseSync) => {
  const insert = inserter(db);
  const thread = (id: string, overrides: Record<string, unknown> = {}, project = "project:1") => {
    const payload = {
      createdBy: "user",
      creationSource: "web",
      id,
      projectId: project,
      title: `Title of ${id}`,
      providerInstanceId: "codex",
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "feature",
      worktreePath: "/tmp/upstream-worktree",
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
      forkedFrom: null,
      createdAt: at,
      updatedAt: later,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
      ...overrides,
    };
    insert("orchestration_v2_projection_threads", {
      thread_id: id,
      project_id: project,
      title: payload.title,
      default_provider: "codex",
      provider_instance_id: "codex",
      runtime_mode: "full-access",
      interaction_mode: "default",
      created_at: at,
      updated_at: later,
      archived_at: payload.archivedAt as string | null,
      deleted_at: payload.deletedAt as string | null,
      payload_json: encodeJson(payload),
    });
  };
  const message = (
    threadId: string,
    ordinal: number,
    role: "user" | "assistant",
    text: string,
    fields: Record<string, unknown> = {},
  ) => {
    const id = `item:${threadId}:${ordinal}`;
    const status = (fields.status as string | undefined) ?? "completed";
    const type = role === "user" ? "user_message" : "assistant_message";
    insert("orchestration_v2_projection_turn_items", {
      turn_item_id: id,
      thread_id: threadId,
      run_id: null,
      ordinal,
      type,
      status,
      updated_at: at,
      payload_json: encodeJson({
        id,
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status,
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        type,
        messageId: `message:${threadId}:${ordinal}`,
        text,
        ...(role === "user"
          ? {
              createdBy: "user",
              creationSource: "web",
              inputIntent: "turn_start",
              attachments: [],
            }
          : { streaming: false }),
        ...fields,
      }),
    });
  };
  return { insert, thread, message };
};

const attachment = (id: string) => ({
  type: "file",
  id,
  name: `${id}.txt`,
  mimeType: "text/plain",
  sizeBytes: 5,
});

/** A T3 Code home, an empty home for this app, and a folder both have as a project. */
const homes = Effect.fn(function* (
  seed: (tables: ReturnType<typeof threads>, db: NodeSqlite.DatabaseSync) => void = () => {},
  version = NIGHTLY,
) {
  const fs = yield* FileSystem.FileSystem;
  const root = NodeFS.realpathSync(yield* fs.makeTempDirectoryScoped({ prefix: "t3-history-" }));
  const user = NodePath.join(root, "user");
  const userdata = NodePath.join(user, ".t3", "userdata");
  const workspace = NodePath.join(root, "workspace");
  const baseDir = NodePath.join(root, "current");
  NodeFS.mkdirSync(NodePath.join(userdata, "attachments"), { recursive: true });
  NodeFS.mkdirSync(workspace);
  const database = NodePath.join(userdata, "statev2.sqlite");
  const db = new NodeSqlite.DatabaseSync(database);
  try {
    db.exec(
      NodeFS.readFileSync(
        NodePath.join(
          import.meta.dirname,
          `../persistence/testkit/upstreamDatabases/${version}.sql`,
        ),
        "utf8",
      ),
    );
    const tables = threads(db);
    tables.insert("projection_projects", {
      project_id: "project:1",
      title: "Harbor",
      workspace_root: workspace,
      scripts_json: "[]",
      created_at: at,
      updated_at: at,
    });
    seed(tables, db);
  } finally {
    db.close();
  }
  return { root, user, userdata, workspace, baseDir, database };
});

type Homes = Effect.Success<ReturnType<typeof homes>>;

/** Runs the command and returns what it printed, or its error. */
const run = Effect.fn(function* (
  { user, baseDir }: Pick<Homes, "user" | "baseDir">,
  ...args: ReadonlyArray<string>
) {
  const printed: Array<string> = [];
  const console = yield* Console.Console;
  yield* Command.runWith(cli, { version: "0.0.0" })([
    "import-history",
    ...args,
    "--base-dir",
    baseDir,
  ]).pipe(
    Effect.provideService(Console.Console, {
      ...console,
      log: (...values: ReadonlyArray<unknown>) => void printed.push(values.join(" ")),
    }),
    Effect.provideService(HostProcess.HomeDirectory, user),
  );
  return printed.join("\n");
});

const inCurrent = <A>({ baseDir }: Homes, use: (db: NodeSqlite.DatabaseSync) => A) => {
  using db = new NodeSqlite.DatabaseSync(NodePath.join(baseDir, "userdata", "statev2.sqlite"));
  return use(db);
};

const query = (home: Homes, sql: string) =>
  inCurrent(home, (db) =>
    db
      .prepare(sql)
      .all()
      .map((row) => ({ ...row })),
  );

const payloads = (home: Homes, table: string, order: string) =>
  query(home, `SELECT payload_json FROM ${table} ORDER BY ${order}`).map(
    (row) => JSON.parse(String(row.payload_json)) as Record<string, any>,
  );
const threadPayloads = (home: Homes) =>
  payloads(home, "orchestration_v2_projection_threads", "title");
const messagePayloads = (home: Homes) =>
  payloads(home, "orchestration_v2_projection_messages", "thread_id, message_id");

/** Every file under a folder with its content, times and mode. */
const contents = (directory: string) =>
  Object.fromEntries(
    NodeFS.readdirSync(directory, { recursive: true, encoding: "utf8" })
      .toSorted()
      .map((name) => {
        const path = NodePath.join(directory, name);
        const info = NodeFS.statSync(path, { bigint: true });
        return [
          name,
          info.isFile()
            ? [
                NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(path)).digest("hex"),
                String(info.mtimeNs),
                info.mode,
              ]
            : [],
        ];
      }),
  );

const layer = Layer.mergeAll(NodeServices.layer, NodeCryptoLayer.layer, NetService.layer);

it.layer(layer)("syy3code import-history", (it) => {
  it.effect.each(["v0.1.8", "v0.1.17", NIGHTLY])(
    "adds the conversations and attachments of a %s database, once, and never changes it",
    (version) =>
      Effect.gen(function* () {
        const home = yield* homes(({ thread, message, insert }) => {
          thread("thread:a");
          message("thread:a", 1, "user", "Where is the lighthouse?", {
            attachments: [attachment("found"), attachment("lost")],
            context: {
              version: 1,
              records: [
                {
                  version: 1,
                  contextId: "ctx_1",
                  kind: "file",
                  label: "found.txt",
                  attachmentId: "found",
                  name: "found.txt",
                  mimeType: "text/plain",
                  sizeBytes: 5,
                },
              ],
            },
          });
          message("thread:a", 2, "assistant", "人々は港の灯台に集まる");
          message("thread:a", 3, "user", "Not sent yet", { status: "pending" });
          thread("thread:b", { archivedAt: later });
          for (let index = 1; index <= 120; index++) {
            message("thread:b", index, index % 2 === 1 ? "user" : "assistant", `Line ${index}`);
          }
          thread("thread:gone", { deletedAt: later });
          message("thread:gone", 1, "user", "Deleted");
          thread("thread:child", {
            lineage: {
              parentThreadId: "thread:a",
              relationshipToParent: "subagent",
              rootThreadId: "thread:a",
            },
          });
          message("thread:child", 1, "user", "Subagent work");
          thread("thread:empty");
          insert("projection_projects", {
            project_id: "project:moved",
            title: "Moved",
            workspace_root: "/nonexistent/moved",
            scripts_json: "[]",
            created_at: at,
            updated_at: at,
          });
          thread("thread:moved", {}, "project:moved");
          message("thread:moved", 1, "user", "Elsewhere");
        }, version);
        NodeFS.writeFileSync(NodePath.join(home.userdata, "attachments", "found.txt"), "hello");
        const before = contents(home.userdata);

        const preview = yield* run(home, "--dry-run");
        assert.include(preview, "To import: 2 threads, 122 messages, 1 attachment (1 KiB)");
        assert.include(preview, "1 attachment could not be found or read");
        assert.include(preview, `Adds the project ${home.workspace}`);
        assert.include(preview, "No project folder: /nonexistent/moved");
        assert.include(preview, "Dry run: nothing changed.");
        assert.isFalse(NodeFS.existsSync(NodePath.join(home.baseDir, "userdata/statev2.sqlite")));
        assert.include(yield* run(home), "Pass --yes to import.");

        const imported = yield* run(home, "--yes");
        assert.include(imported, "Imported 2 threads, 122 messages, 1 attachment.");
        assert.include(imported, "1 no messages");
        assert.include(imported, "1 deleted in the source");
        assert.include(imported, "1 subagent, side chat or workflow step");
        assert.deepEqual(contents(home.userdata), before);

        const [a, b, ...others] = threadPayloads(home);
        assert.lengthOf(others, 0);
        assert.equal(a!.id, importedThreadId("thread:a"));
        assert.include(a!, {
          title: "Title of thread:a",
          historyOrigin: "v1_import",
          settledOverride: "settled",
          worktreePath: null,
          branch: null,
          activeProviderThreadId: null,
          createdAt: at,
          updatedAt: later,
          archivedAt: null,
        });
        assert.equal(b!.archivedAt, later);

        const messages = messagePayloads(home);
        const ofA = messages.filter((message) => message.threadId === a!.id);
        assert.deepEqual(
          ofA.map((message) => [message.role, message.text]),
          [
            ["user", "Where is the lighthouse?"],
            ["assistant", "人々は港の灯台に集まる"],
          ],
        );
        assert.deepEqual(
          messages.filter((message) => message.threadId === b!.id).map((message) => message.text),
          Array.from({ length: 120 }, (_, index) => `Line ${index + 1}`),
        );
        const [found, lost] = ofA[0]!.attachments;
        const attachments = NodePath.join(home.baseDir, "userdata", "attachments");
        assert.equal(
          NodeFS.readFileSync(NodePath.join(attachments, `${found.id}.txt`), "utf8"),
          "hello",
        );
        assert.equal(lost.name, "lost.txt");
        assert.equal(ofA[0]!.context.records[0].attachmentId, found.id);

        assert.deepEqual(query(home, "SELECT title, workspace_root FROM projection_projects"), [
          { title: "Harbor", workspace_root: home.workspace },
        ]);
        // Nothing here makes a provider start, now or when the server next opens this database.
        for (const table of [
          "orchestration_v2_projection_runs",
          "orchestration_v2_effect_outbox",
          "orchestration_v2_projection_provider_sessions",
          "orchestration_v2_projection_provider_threads",
        ]) {
          assert.deepEqual(query(home, `SELECT COUNT(*) AS rows FROM ${table}`), [{ rows: 0 }]);
        }

        const again = yield* run(home, "--yes");
        assert.include(again, "2 already here");
        assert.include(again, "Nothing to import.");
        assert.deepEqual(messagePayloads(home), messages);
        assert.deepEqual(contents(home.userdata), before);
      }),
  );

  it.effect("continues after a stop partway, and never brings a deleted thread back", () =>
    Effect.gen(function* () {
      const home = yield* homes(({ thread, message }) => {
        for (const id of ["thread:a", "thread:b", "thread:c"]) {
          thread(id);
          for (let index = 1; index <= 60; index++) message(id, index, "user", `${id} ${index}`);
        }
      });
      // Creates this app's database, with the project already in it.
      yield* Command.runWith(cli, { version: "0.0.0" })([
        "project",
        "add",
        home.workspace,
        "--title",
        "Mine",
        "--base-dir",
        home.baseDir,
      ]);
      const second = importedThreadId("thread:b");
      inCurrent(home, (db) =>
        db.exec(`CREATE TRIGGER stop_partway BEFORE INSERT ON orchestration_v2_projection_messages
          WHEN NEW.message_id = '${second}:000055' BEGIN SELECT RAISE(ABORT, 'stopped'); END`),
      );
      const error = yield* Effect.flip(run(home, "--yes"));
      assert.include(String(error), "after importing 1 threads");
      // The second thread's first page was written before the stop, and must not be left behind.
      assert.deepEqual(
        threadPayloads(home).map((thread) => thread.title),
        ["Title of thread:a"],
      );
      assert.lengthOf(messagePayloads(home), 60);

      inCurrent(home, (db) => {
        db.exec("DROP TRIGGER stop_partway");
        db.prepare(
          "UPDATE orchestration_v2_projection_threads SET deleted_at = ? WHERE thread_id = ?",
        ).run(later, importedThreadId("thread:a"));
      });
      const output = yield* run(home, "--yes");
      assert.include(output, "Imported 2 threads, 120 messages");
      assert.include(output, "1 deleted here since");
      assert.lengthOf(messagePayloads(home), 180);
      assert.deepEqual(query(home, "SELECT title, workspace_root FROM projection_projects"), [
        { title: "Mine", workspace_root: home.workspace },
      ]);
      assert.deepEqual(
        [...new Set(threadPayloads(home).map((thread) => thread.projectId))],
        query(home, "SELECT project_id FROM projection_projects").map((row) => row.project_id),
      );
    }),
  );

  it.effect("leaves out a thread it cannot read and imports the others", () =>
    Effect.gen(function* () {
      const home = yield* homes(({ thread, message }, db) => {
        thread("thread:good");
        message("thread:good", 1, "user", "Hello");
        thread("thread:broken");
        message("thread:broken", 1, "user", "Hello");
        db.exec(`UPDATE orchestration_v2_projection_turn_items SET payload_json = '{"type":"user_message"}'
          WHERE thread_id = 'thread:broken'`);
      });
      const output = yield* run(home, "--yes");
      assert.include(output, "Imported 1 thread, 1 message");
      assert.include(output, 'Could not read "Title of thread:broken"');
    }),
  );

  it.effect("adds threads the source app itself has yet to convert from its first format", () =>
    Effect.gen(function* () {
      const home = yield* homes(({ insert }) => {
        insert("projection_threads", {
          thread_id: "thread:v1",
          project_id: "project:1",
          title: "Old",
          created_at: at,
          updated_at: later,
          model_selection_json: encodeJson(modelSelection),
        });
        for (const [index, role] of ["user", "assistant"].entries()) {
          insert("projection_thread_messages", {
            message_id: `message:${index}`,
            thread_id: "thread:v1",
            role,
            text: `Old ${role}`,
            is_streaming: 0,
            created_at: `2026-01-01T00:00:0${index}.000Z`,
            updated_at: at,
          });
        }
      });
      // A home from before the second format has only this file.
      NodeFS.renameSync(home.database, NodePath.join(home.userdata, "state.sqlite"));
      const before = contents(home.userdata);
      assert.include(yield* run(home, "--yes"), "Imported 1 thread, 2 messages");
      assert.deepEqual(
        messagePayloads(home).map((message) => message.text),
        ["Old user", "Old assistant"],
      );
      assert.deepEqual(contents(home.userdata), before);
    }),
  );

  it.effect("imports nothing when the disk cannot hold it, for the copy or for the threads", () =>
    Effect.gen(function* () {
      const home = yield* homes(({ thread, message }) => {
        thread("thread:a");
        message("thread:a", 1, "user", "x".repeat(2 ** 20));
      });
      const statfs = vi.spyOn(process.getBuiltinModule("node:fs"), "statfsSync");
      NodeModule.syncBuiltinESMExports();
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          statfs.mockRestore();
          NodeModule.syncBuiltinESMExports();
        }),
      );
      const free = (mebibytes: number) =>
        ({ bavail: mebibytes, bsize: 2 ** 20 }) as unknown as ReturnType<typeof NodeFS.statfsSync>;
      statfs.mockReturnValue(free(1));
      assert.include(String(yield* Effect.flip(run(home, "--yes"))), "for a working copy");
      statfs.mockReturnValueOnce(free(1024)).mockReturnValue(free(8));
      assert.include(String(yield* Effect.flip(run(home, "--yes"))), "Nothing was imported.");
      assert.deepEqual(threadPayloads(home), []);
    }),
  );

  it.effect("imports only the projects it is asked for", () =>
    Effect.gen(function* () {
      const home = yield* homes(({ thread, message }) => {
        thread("thread:a");
        message("thread:a", 1, "user", "Hello");
      });
      assert.include(
        yield* run(home, "--yes", "--project", home.root),
        "1 in another project\nNothing to import.",
      );
      assert.include(
        yield* run(home, "--yes", "--project", `${home.workspace}/`),
        "Imported 1 thread",
      );
    }),
  );

  it.effect("refuses a history it does not know and writes nothing", () =>
    Effect.gen(function* () {
      const home = yield* homes(({ thread, message }, db) => {
        thread("thread:a");
        message("thread:a", 1, "user", "Hello");
        db.exec(`INSERT INTO effect_sql_migrations (migration_id, name)
          VALUES (9000, 'FromTheFuture')`);
      });
      const before = contents(home.userdata);
      const error = yield* Effect.flip(run(home, "--yes"));
      assert.include(String(error), "nothing was changed");
      assert.deepEqual(contents(home.userdata), before);
      assert.isFalse(NodeFS.existsSync(NodePath.join(home.baseDir, "userdata/statev2.sqlite")));
      assert.deepEqual(
        NodeFS.readdirSync(NodePath.join(home.baseDir, "userdata")).filter((name) =>
          name.startsWith(".history-import-"),
        ),
        [],
      );
    }),
  );

  it.effect("reads what a running T3 Code has only in its log", () =>
    Effect.gen(function* () {
      const home = yield* homes();
      const live = new NodeSqlite.DatabaseSync(home.database);
      yield* Effect.addFinalizer(() => Effect.sync(() => live.close()));
      live.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
      const { thread, message } = threads(live);
      thread("thread:live");
      message("thread:live", 1, "user", "Only in the log");
      yield* holdServerOwnershipLock(NodePath.join(home.userdata, "server-runtime.json"));
      assert.isAbove(NodeFS.statSync(`${home.database}-wal`).size, 0);
      const files = () => {
        // Any reader of a live database takes a slot in this shared index.
        const { "statev2.sqlite-shm": _shared, ...rest } = contents(home.userdata);
        return rest;
      };
      const before = files();
      assert.include(yield* run(home, "--yes"), "Imported 1 thread, 1 message");
      assert.equal(messagePayloads(home)[0]!.text, "Only in the log");
      assert.deepEqual(files(), before);
    }),
  );

  it.effect("finds a database set aside in this app's own folder", () =>
    Effect.gen(function* () {
      const home = yield* homes(({ thread, message }) => {
        thread("thread:a");
        message("thread:a", 1, "user", "Hello", { attachments: [attachment("kept")] });
      });
      const userdata = NodePath.join(home.baseDir, "userdata");
      NodeFS.mkdirSync(NodePath.join(userdata, "attachments"), { recursive: true });
      NodeFS.writeFileSync(NodePath.join(userdata, "attachments", "kept.txt"), "hello");
      const setAside = NodePath.join(userdata, "statev2.sqlite.incompatible-20260101-abc");
      NodeFS.renameSync(home.database, setAside);
      const before = NodeFS.readFileSync(setAside);
      const output = yield* run(home, "--yes");
      assert.include(output, `Reading ${setAside}`);
      assert.include(output, "Imported 1 thread, 1 message, 1 attachment.");
      assert.isTrue(before.equals(NodeFS.readFileSync(setAside)));

      NodeFS.copyFileSync(setAside, `${setAside}2`);
      assert.include(yield* run(home, "--yes"), "Found more than one database.");
    }),
  );

  it.effect("only previews while this app's own server runs", () =>
    Effect.gen(function* () {
      const home = yield* homes(({ thread, message }) => {
        thread("thread:a");
        message("thread:a", 1, "user", "Hello");
      });
      NodeFS.mkdirSync(NodePath.join(home.baseDir, "userdata"), { recursive: true });
      yield* holdServerOwnershipLock(NodePath.join(home.baseDir, "userdata/server-runtime.json"));
      const error = yield* Effect.flip(run(home, "--yes"));
      assert.include(String(error), "Nothing was changed.");
      assert.include(yield* run(home, "--dry-run"), "To import: 1 thread");
    }),
  );
});
