// @effect-diagnostics nodeBuiltinImport:off - The import is synchronous Node file and SQLite work.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import {
  LAST_SHARED_MIGRATION_ID,
  migrationManifest,
} from "@t3tools/shared/databaseMigrationHistory";
import * as Exit from "effect/Exit";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fsSpies = vi.hoisted(() => ({
  /** A database whose link counts, its sidecars' included, the drive does not report. */
  noLinkCount: undefined as string | undefined,
  renameSyncOverride: undefined as ((from: string) => void) | undefined,
  unlinkSyncOverride: undefined as
    | ((path: Parameters<typeof import("node:fs").unlinkSync>[0]) => void)
    | undefined,
  copyFileSyncOverride: undefined as
    | ((
        src: Parameters<typeof import("node:fs").copyFileSync>[0],
        dest: Parameters<typeof import("node:fs").copyFileSync>[1],
        mode: Parameters<typeof import("node:fs").copyFileSync>[2],
        original: typeof import("node:fs").copyFileSync,
      ) => void)
    | undefined,
}));

vi.mock("node:fs", async (importOriginal) => {
  const original = await importOriginal<typeof import("node:fs")>();
  const withoutLinkCount = <T extends { readonly nlink: number | bigint } | undefined>(
    path: unknown,
    stats: T,
  ): T => {
    if (stats === undefined || fsSpies.noLinkCount === undefined) return stats;
    if (!String(path).startsWith(fsSpies.noLinkCount)) return stats;
    return Object.assign(stats, { nlink: typeof stats.nlink === "bigint" ? 0n : 0 });
  };
  return {
    ...original,
    lstatSync: ((path: string, options?: object) =>
      withoutLinkCount(path, original.lstatSync(path, options))) as typeof original.lstatSync,
    statSync: ((path: string, options?: object) =>
      withoutLinkCount(path, original.statSync(path, options))) as typeof original.statSync,
    renameSync: (...args: Parameters<typeof original.renameSync>) => {
      fsSpies.renameSyncOverride?.(String(args[0]));
      return original.renameSync(...args);
    },
    unlinkSync: (path: Parameters<typeof original.unlinkSync>[0]) => {
      fsSpies.unlinkSyncOverride?.(path);
      return original.unlinkSync(path);
    },
    copyFileSync: (
      src: Parameters<typeof original.copyFileSync>[0],
      dest: Parameters<typeof original.copyFileSync>[1],
      mode?: Parameters<typeof original.copyFileSync>[2],
    ) =>
      fsSpies.copyFileSyncOverride
        ? fsSpies.copyFileSyncOverride(src, dest, mode, original.copyFileSync)
        : original.copyFileSync(src, dest, mode),
  };
});

vi.mock("electron", () => ({ app: {} }));

import { sqliteFileUri } from "@t3tools/shared/databaseCopy";
import {
  importHome,
  importHomeAtStartup,
  startupImportHomes,
  type HomeImportOutcome,
} from "./DesktopHomeImport.ts";
import { startAfterHomeImport } from "./DesktopHomeImportStart.ts";

let root: string;
let source: string;
let destination: string;
const open: Array<NodeSqlite.DatabaseSync> = [];

beforeEach(() => {
  root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "home-import-test-"));
  source = NodePath.join(root, ".t3");
  destination = NodePath.join(root, ".syy3code");
});

afterEach(() => {
  fsSpies.copyFileSyncOverride = undefined;
  fsSpies.unlinkSyncOverride = undefined;
  fsSpies.renameSyncOverride = undefined;
  fsSpies.noLinkCount = undefined;
  vi.restoreAllMocks();
  for (const database of open.splice(0)) database.close();
  NodeFS.rmSync(root, { recursive: true, force: true });
});

const write = (file: string, content: string) => {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, content);
};
const read = (file: string) => NodeFS.readFileSync(file, "utf8");
const readJson = (file: string) => JSON.parse(read(file)) as unknown;

const database = (file: string) => {
  const connection = new NodeSqlite.DatabaseSync(file);
  open.push(connection);
  return connection;
};

/** A T3 Code home, with the newest rows still only in the write-ahead log, as while it runs. */
function createSourceHome() {
  const state = NodePath.join(source, "userdata");
  write(
    NodePath.join(state, "settings.json"),
    JSON.stringify({
      enableAssistantStreaming: true,
      autoResumeLimitedThreads: true,
      workflowsEnabled: true,
      worktreesDirectory: "/shared/worktrees",
      previousWorktreesDirectories: ["/older/worktrees"],
      projectSettingsOverrides: {
        project: { continueThreadsAfterServerUpdate: true },
        nullProject: null,
      },
    }),
  );
  write(
    NodePath.join(state, "desktop-settings.json"),
    JSON.stringify({
      tailscaleServeEnabled: true,
      customFrontend: { directory: "/source/checkout/apps/web/dist" },
    }),
  );
  write(NodePath.join(state, "keybindings.json"), "[]");
  write(NodePath.join(state, "environment-id"), "environment");
  write(NodePath.join(state, "connection-catalog.json"), "encrypted");
  write(NodePath.join(state, "secrets", "server-signing-key.bin"), "key");
  write(NodePath.join(state, "secrets", "cloud-relay-environment-credential.bin"), "relay");
  write(NodePath.join(state, "attachments", "thread", "image.png"), "png");
  write(NodePath.join(state, "logs", "server.log"), "log");
  write(NodePath.join(state, "server-runtime.json"), "{}");
  write(NodePath.join(source, "plugins", "plugin", "plugin.json"), "{}");
  write(NodePath.join(source, "worktrees", "repo", "branch", "file"), "work");
  write(NodePath.join(source, "caches", "models.json"), "{}");

  const writer = database(NodePath.join(state, "statev2.sqlite"));
  writer.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE threads (title TEXT);
    CREATE TABLE scheduled_tasks (enabled INTEGER NOT NULL);
    CREATE TABLE orchestration_v2_effect_outbox (
      status TEXT NOT NULL, lease_owner TEXT, completed_at TEXT, updated_at TEXT, last_error TEXT
    );
    CREATE TABLE workflow_runs (
      status TEXT NOT NULL, held INTEGER NOT NULL DEFAULT 0, ended_at TEXT
    );
    INSERT INTO threads VALUES ('only in the log');
    INSERT INTO scheduled_tasks VALUES (1);
    INSERT INTO orchestration_v2_effect_outbox (status) VALUES ('running'), ('succeeded');
    INSERT INTO workflow_runs (status, held, ended_at) VALUES
      ('paused', 0, NULL),
      ('paused', 0, '2026-11-28T00:00:00.000Z'),
      ('running', 0, NULL);
  `);
  return state;
}

/** Holds the ownership lock the way a running server does. */
function runSourceServer() {
  const owner = database(NodePath.join(source, "userdata", "server-owner.sqlite"));
  owner.exec("CREATE TABLE owner (id INTEGER)");
  owner.exec("BEGIN EXCLUSIVE");
}

const sourceFiles = () =>
  NodeFS.readdirSync(source, { recursive: true, encoding: "utf8" })
    // SQLite readers update the shared-memory index; it holds no data.
    .filter((name) => !name.endsWith("-shm") && !name.includes("server-owner.sqlite"))
    .map((name) => NodePath.join(source, name))
    .filter((file) => NodeFS.statSync(file).isFile())
    .toSorted()
    .map((file) => [file, NodeFS.readFileSync(file).toString("base64")]);

const run = (platform: NodeJS.Platform = "win32") =>
  importHome({
    sourceHome: source,
    destinationHome: destination,
    platform,
    now: "2026-11-28T00:00:00.000Z",
  });

const start = (env: Readonly<Record<string, string>> = {}) =>
  importHomeAtStartup({
    env,
    homeDirectory: root,
    isPackaged: true,
    platform: "win32",
    now: "2026-11-28T00:00:00.000Z",
  });

/** Runs startup as main.ts does. `server` is called in place of the app that starts the server. */
function launch(env: Readonly<Record<string, string>> = {}) {
  const server = vi.fn<(outcome: HomeImportOutcome) => void>();
  const showErrorBox = vi.fn<(title: string, detail: string) => void>();
  const exit = vi.fn<(code: number) => void>();
  let result: Exit.Exit<HomeImportOutcome>;
  try {
    result = Exit.succeed(start(env));
  } catch (error) {
    result = Exit.die(error);
  }
  startAfterHomeImport(result, startupImportHomes(root), {
    start: server,
    showErrorBox,
    exit,
  });
  return { server, exit, detail: showErrorBox.mock.calls[0]?.[1] };
}

function writeHistory(file: string, history: ReadonlyArray<readonly [number, string]>) {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  using db = new NodeSqlite.DatabaseSync(file);
  db.exec("CREATE TABLE effect_sql_migrations (migration_id INTEGER PRIMARY KEY, name TEXT)");
  const insert = db.prepare("INSERT INTO effect_sql_migrations VALUES (?, ?)");
  for (const [id, name] of history) insert.run(id, name);
}

function leaveWalAfterServerExit(
  file: string,
  sql = "CREATE TABLE projects (name TEXT); INSERT INTO projects VALUES ('from WAL');",
) {
  const writer = database(file);
  writer.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; ${sql}`);
  const wal = NodeFS.readFileSync(`${file}-wal`);
  const shm = NodeFS.readFileSync(`${file}-shm`);
  const original = NodeFS.readFileSync(file);
  for (const connection of open.splice(0)) connection.close();
  NodeFS.writeFileSync(file, original);
  NodeFS.writeFileSync(`${file}-wal`, wal);
  NodeFS.writeFileSync(`${file}-shm`, shm);
}

/** Stops inside a transaction that already changed the file, so only the journal can undo it. */
function leaveJournalAfterCrash(file: string) {
  const writer = database(file);
  writer.exec(`
    PRAGMA journal_mode = DELETE;
    CREATE TABLE projects (name TEXT);
    INSERT INTO projects
      WITH RECURSIVE rows(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM rows WHERE id < 400)
      SELECT 'committed' || printf('%0500d', id) FROM rows;
    PRAGMA cache_size = 5;
    PRAGMA cache_spill = 5;
    BEGIN IMMEDIATE;
    UPDATE projects SET name = replace(name, 'committed', 'discarded');
  `);
  const journal = NodeFS.readFileSync(`${file}-journal`);
  const halfWritten = NodeFS.readFileSync(file);
  for (const connection of open.splice(0)) connection.close();
  expect(journal.length).toBeGreaterThan(0);
  expect(halfWritten.includes("discarded")).toBe(true);
  NodeFS.writeFileSync(file, halfWritten);
  NodeFS.writeFileSync(`${file}-journal`, journal);
}

function corruptUnrelatedTable(file: string) {
  const db = database(file);
  db.exec(
    "CREATE TABLE check_fail (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO check_fail VALUES (1, 'data');",
  );
  const root = Number(
    db.prepare("SELECT rootpage FROM sqlite_master WHERE name = 'check_fail'").get()?.rootpage,
  );
  const pageSize = Number(db.prepare("PRAGMA page_size").get()?.page_size);
  for (const connection of open.splice(0)) connection.close();
  const bytes = NodeFS.readFileSync(file);
  const offset = (root - 1) * pageSize;
  bytes.fill(0xff, offset, offset + 10);
  NodeFS.writeFileSync(file, bytes);
}

const upstreamHistory = [
  ...migrationManifest.filter(([id]) => id <= LAST_SHARED_MIGRATION_ID),
  [1000, "UpstreamSchema"],
] as const;
const adoptableUpstreamHistory = [
  ...upstreamHistory.slice(0, -1),
  [1000, migrationManifest.find(([id]) => id > LAST_SHARED_MIGRATION_ID)![1]],
] as const;

const release120rc4 = migrationManifest.filter(([id]) => id <= 154);
const release121rc5 = [
  ...release120rc4,
  [155, "ActiveThreadGroupIndex"],
  [156, "ThreadMessageCjkSearch"],
] as const;
const backupFiles = () =>
  NodeFS.readdirSync(imported()).filter((name) => name.startsWith("statev2.sqlite.incompatible-"));

const imported = (...names: ReadonlyArray<string>) =>
  NodePath.join(destination, "userdata", ...names);

/** The empty databases that upstream T3 Code's releases, and its newest checked build, create. */
const UPSTREAM_DATABASES = NodePath.join(
  import.meta.dirname,
  "../../../server/src/persistence/testkit/upstreamDatabases",
);
const upstreamVersions = NodeFS.readdirSync(UPSTREAM_DATABASES)
  .filter((name) => name.endsWith(".sql"))
  .map((name) => name.slice(0, -".sql".length));
const UNREGISTERED = "UnregisteredUpstreamMigration";

function writeUpstreamDatabase(file: string, version: string, unregistered = false) {
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  using db = new NodeSqlite.DatabaseSync(file);
  db.exec(`BEGIN;${read(NodePath.join(UPSTREAM_DATABASES, `${version}.sql`))}COMMIT;`);
  if (!unregistered) return;
  db.prepare(
    "INSERT INTO effect_sql_migrations (migration_id, name) SELECT MAX(migration_id) + 1, ? FROM effect_sql_migrations",
  ).run(UNREGISTERED);
}

const query = (sql: string) => {
  const connection = database(imported("statev2.sqlite"));
  return connection
    .prepare(sql)
    .all()
    .map((row) => ({ ...row }));
};

describe("DesktopHomeImport", () => {
  it("retries the import after a temporarily incomplete database copy", () => {
    const sourceDb = NodePath.join(source, "userdata", "statev2.sqlite");
    writeHistory(sourceDb, release120rc4);
    fsSpies.copyFileSyncOverride = (src, dest, mode, original) => {
      if (src === sourceDb) {
        NodeFS.writeFileSync(dest, "incomplete database copy");
        return;
      }
      original(src, dest, mode);
    };
    expect(start).toThrow();
    expect(NodeFS.existsSync(imported())).toBe(false);
    fsSpies.copyFileSyncOverride = undefined;

    expect(start()).toMatchObject({ _tag: "Imported" });
    expect(query("SELECT count(*) AS count FROM effect_sql_migrations")).toEqual([
      { count: release120rc4.length },
    ]);
  });

  it.each(["closed", "running"])(
    "imports nothing from an empty database of a %s source, then retries once it is restored",
    (state) => {
      const sourceDb = NodePath.join(source, "userdata", "statev2.sqlite");
      write(sourceDb, "");
      if (state === "running") {
        write(`${sourceDb}-shm`, "");
        runSourceServer();
      }

      expect(start).toThrow(/is empty/);
      expect(NodeFS.existsSync(imported())).toBe(false);
      expect(read(sourceDb)).toBe("");

      for (const connection of open.splice(0)) connection.close();
      NodeFS.rmSync(`${sourceDb}-shm`, { force: true });
      writeHistory(sourceDb, release120rc4);
      expect(start()).toMatchObject({ _tag: "Imported" });
      expect(query("SELECT count(*) AS count FROM effect_sql_migrations")).toEqual([
        { count: release120rc4.length },
      ]);
    },
  );

  it.each([
    { state: "closed", older: release120rc4 },
    { state: "running", older: release120rc4 },
    { state: "closed", older: undefined },
    { state: "closed", older: "not a database" },
    { state: "closed", older: "SQLite format 3\0" },
    { state: "closed", older: "schema page only" },
  ])(
    "names the older database only when it has data (source $state)",
    ({ state, older: history }) => {
      const sourceDb = NodePath.join(source, "userdata", "statev2.sqlite");
      const older = NodePath.join(source, "userdata", "state.sqlite");
      write(sourceDb, "");
      if (history === "schema page only") {
        using db = new NodeSqlite.DatabaseSync(older);
        db.exec("PRAGMA user_version = 1");
      } else if (typeof history === "string") write(older, history);
      else if (history) writeHistory(older, history);
      else write(older, "");
      if (state === "running") {
        write(`${sourceDb}-shm`, "");
        runSourceServer();
      }

      const { server, exit, detail } = launch();

      expect(server).not.toHaveBeenCalled();
      expect(exit).toHaveBeenCalledExactlyOnceWith(1);
      expect(detail).toContain(sourceDb);
      expect(detail?.includes(older)).toBe(Array.isArray(history));
      expect(NodeFS.existsSync(imported())).toBe(false);
    },
  );

  it("says an older database stopped inside a transaction may hold data, without claiming it does", () => {
    const sourceDb = NodePath.join(source, "userdata", "statev2.sqlite");
    const older = NodePath.join(source, "userdata", "state.sqlite");
    write(sourceDb, "");
    const writer = database(older);
    writer.exec(`
      PRAGMA journal_mode = DELETE;
      PRAGMA user_version = 1;
      PRAGMA cache_size = 5;
      PRAGMA cache_spill = 5;
      BEGIN IMMEDIATE;
      CREATE TABLE projects (name TEXT);
      INSERT INTO projects
        WITH RECURSIVE rows(id) AS (SELECT 1 UNION ALL SELECT id + 1 FROM rows WHERE id < 400)
        SELECT printf('%0500d', id) FROM rows;
    `);
    const journal = NodeFS.readFileSync(`${older}-journal`);
    const halfWritten = NodeFS.readFileSync(older);
    for (const connection of open.splice(0)) connection.close();
    expect(journal.length).toBeGreaterThan(0);
    NodeFS.writeFileSync(older, halfWritten);
    NodeFS.writeFileSync(`${older}-journal`, journal);

    const { server, detail } = launch();

    expect(server).not.toHaveBeenCalled();
    expect(detail).toContain(older);
    expect(detail).toContain("may still contain data");
    expect(detail).not.toContain("contains data from an older version");
  });

  it("leaves an incompatible history and its attachments at the source while importing settings", () => {
    const sourceDb = NodePath.join(source, "userdata", "statev2.sqlite");
    writeHistory(sourceDb, upstreamHistory);
    write(NodePath.join(source, "userdata", "attachments", "file"), "attachment");
    write(NodePath.join(source, "userdata", "keybindings.json"), "[]");
    const before = sourceFiles();

    expect(start()).toMatchObject({ _tag: "Imported", databaseIssue: "incompatible" });
    expect(NodeFS.existsSync(imported("statev2.sqlite"))).toBe(false);
    expect(NodeFS.existsSync(imported("attachments"))).toBe(false);
    expect(read(imported("keybindings.json"))).toBe("[]");
    expect(sourceFiles()).toEqual(before);
  });

  it("recovers an existing incompatible database and leaves settings and attachments in place", () => {
    const file = imported("statev2.sqlite");
    writeHistory(file, upstreamHistory);
    leaveWalAfterServerExit(file);
    write(imported("settings.json"), "{}");
    write(imported("attachments", "file"), "attachment");

    const outcome = start();
    expect(outcome).toMatchObject({ _tag: "Recovered" });
    expect(outcome).not.toHaveProperty("source");
    expect([file, `${file}-wal`, `${file}-shm`].some(NodeFS.existsSync)).toBe(false);
    expect(read(imported("settings.json"))).toBe("{}");
    expect(read(imported("attachments", "file"))).toBe("attachment");
    const backups = backupFiles();
    expect(backups).toHaveLength(1);
    using db = new NodeSqlite.DatabaseSync(imported(backups[0]!), { readOnly: true });
    expect(
      db.prepare("SELECT name FROM effect_sql_migrations WHERE migration_id = 1000").get()?.name,
    ).toBe("UpstreamSchema");
    expect(db.prepare("SELECT name FROM projects").get()?.name).toBe("from WAL");
  });

  /** syy3code 1.2.0 linked the backup name first, so stopping there left one file with two names. */
  const leaveBothNames = () => {
    const file = imported("statev2.sqlite");
    const backup = imported("statev2.sqlite.incompatible-2026-11-28");
    writeHistory(file, upstreamHistory);
    NodeFS.linkSync(file, backup);
    return { file, backup };
  };

  it("moves the database under one name at a time and keeps an existing backup", () => {
    const file = imported("statev2.sqlite");
    writeHistory(file, upstreamHistory);
    const oldBackup = imported("statev2.sqlite.incompatible-2026-11-27");
    write(oldBackup, "earlier backup");
    fsSpies.unlinkSyncOverride = (path) => {
      if (path === file) throw new Error("interrupted before removing the original name");
    };

    expect(start()._tag).toBe("Recovered");
    expect(NodeFS.existsSync(file)).toBe(false);
    expect(backupFiles()).toHaveLength(2);
    expect(read(oldBackup)).toBe("earlier backup");
  });

  it("finishes a move that an earlier version left with two names", () => {
    const { file, backup } = leaveBothNames();
    leaveWalAfterServerExit(file);

    expect(start()).toMatchObject({ _tag: "Recovered", backup });
    expect(NodeFS.existsSync(file)).toBe(false);
    using db = new NodeSqlite.DatabaseSync(backup, { readOnly: true });
    expect(db.prepare("SELECT name FROM projects").get()?.name).toBe("from WAL");
  });

  it.each([
    { kind: "write-ahead log", suffix: "-wal", leave: leaveWalAfterServerExit, row: "from WAL" },
    {
      kind: "rollback journal",
      suffix: "-journal",
      leave: leaveJournalAfterCrash,
      row: "committed",
    },
  ])("starts no server while the backup has a $kind to apply", ({ suffix, leave, row }) => {
    const { file, backup } = leaveBothNames();
    leave(backup);
    const files = [file, backup, backup + suffix];
    const before = files.map((path) => NodeFS.readFileSync(path));
    const listed = NodeFS.readdirSync(imported());

    const { server, exit, detail } = launch();

    expect(NodeFS.readdirSync(imported())).toEqual(listed);
    expect(server).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(detail).toContain(`${file}\n${backup}`);
    expect(detail).toContain("unsaved changes");
    expect(files.map((path) => NodeFS.readFileSync(path))).toEqual(before);

    // What the message asks for: both names and the log, moved together, keep the data.
    const kept = NodePath.join(root, "kept");
    NodeFS.mkdirSync(kept);
    for (const path of NodeFS.readdirSync(imported()).filter((name) =>
      name.startsWith("statev2"),
    )) {
      NodeFS.renameSync(imported(path), NodePath.join(kept, path));
    }
    expect(launch().server).toHaveBeenCalledExactlyOnceWith({ _tag: "NotNeeded" });
    using db = new NodeSqlite.DatabaseSync(NodePath.join(kept, NodePath.basename(backup)));
    expect(db.prepare("SELECT name FROM projects").get()?.name).toContain(row);
    expect(db.prepare("PRAGMA integrity_check").get()?.integrity_check).toBe("ok");
  });

  it.each([
    {
      reason: "the original name cannot be removed",
      arrange: ({ file }: { file: string }) => {
        fsSpies.unlinkSyncOverride = (path) => {
          if (path === file) throw new Error("in use");
        };
      },
    },
    {
      reason: "another server owns the folder",
      arrange: () => {
        database(imported("server-owner.sqlite")).exec(
          "CREATE TABLE owner (id INTEGER); BEGIN EXCLUSIVE;",
        );
      },
    },
    {
      reason: "the file has a third name",
      arrange: ({ file }: { file: string }) => {
        NodeFS.linkSync(file, NodePath.join(root, "third.sqlite"));
      },
    },
    {
      reason: "the backup name is in another folder",
      arrange: ({ backup }: { backup: string }) => {
        NodeFS.renameSync(backup, NodePath.join(root, "moved.sqlite"));
      },
    },
  ])("starts no server while the database keeps two names because $reason", ({ arrange }) => {
    const names = leaveBothNames();
    arrange(names);

    const { server, exit, detail } = launch();

    expect(server).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(detail).toContain(names.file);
  });

  it("starts no server while a V1 database it would copy has another name elsewhere", () => {
    const file = imported("state.sqlite");
    writeHistory(file, release120rc4);
    NodeFS.linkSync(file, NodePath.join(root, "elsewhere.sqlite"));
    const listed = NodeFS.readdirSync(imported());

    const { server, exit, detail } = launch();

    expect(server).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(detail).toContain(file);
    expect(NodeFS.readdirSync(imported())).toEqual(listed);
  });

  it("tells an unknown link count of a V1 database apart from another name", () => {
    const file = imported("state.sqlite");
    writeHistory(file, release120rc4);
    fsSpies.noLinkCount = file;
    const listed = NodeFS.readdirSync(imported());

    const { server, exit, detail } = launch();

    expect(server).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(detail).toContain(file);
    expect(detail).toContain("does not report");
    expect(detail).not.toContain("another name outside its folder");
    expect(NodeFS.readdirSync(imported())).toEqual(listed);
  });

  it("starts with a usable database that the user hard linked", () => {
    const file = imported("statev2.sqlite");
    writeHistory(file, release120rc4);
    NodeFS.linkSync(file, NodePath.join(root, "my-backup.sqlite"));

    expect(launch().server).toHaveBeenCalledExactlyOnceWith({ _tag: "NotNeeded" });
  });

  it.each([
    { kind: "an incompatible", history: upstreamHistory, starts: false },
    { kind: "a usable", history: release120rc4, starts: true },
  ])("does not call $kind V2 database with an unknown link count two names", (input) => {
    const file = imported("statev2.sqlite");
    writeHistory(file, input.history);
    fsSpies.noLinkCount = file;

    const { server, detail } = launch();

    if (input.starts) {
      expect(server).toHaveBeenCalledExactlyOnceWith({ _tag: "NotNeeded" });
      return;
    }
    expect(server).not.toHaveBeenCalled();
    expect(detail).toContain(file);
    expect(detail).toContain("does not report");
    expect(detail).not.toContain("another name outside its folder");
    expect(NodeFS.existsSync(file)).toBe(true);
    expect(backupFiles()).toEqual([]);
  });

  // regression: on a drive without link counts, a leftover log looked shared with another name.
  it.each([
    { left: "a log and an index", sidecars: ["-wal", "-shm"] },
    { left: "a log", sidecars: ["-wal"] },
  ])("starts with a usable V2 database that has $left and no link counts", ({ sidecars }) => {
    const file = imported("statev2.sqlite");
    writeHistory(file, upstreamHistory);
    leaveWalAfterServerExit(file, "DELETE FROM effect_sql_migrations WHERE migration_id = 1000;");
    if (!sidecars.includes("-shm")) NodeFS.rmSync(`${file}-shm`);
    for (const suffix of sidecars) expect(NodeFS.existsSync(file + suffix)).toBe(true);
    fsSpies.noLinkCount = file;

    expect(launch().server).toHaveBeenCalledExactlyOnceWith({ _tag: "NotNeeded" });
  });

  it("starts no server while a V2 database without link counts has a symlinked log", () => {
    const file = imported("statev2.sqlite");
    writeHistory(file, release120rc4);
    const log = NodePath.join(root, "elsewhere-wal");
    NodeFS.writeFileSync(log, "");
    NodeFS.symlinkSync(log, `${file}-wal`);
    fsSpies.noLinkCount = file;

    const { server, detail } = launch();

    expect(server).not.toHaveBeenCalled();
    expect(detail).toContain(file);
  });

  it("starts no server while a hard linked database shares its index with its other name", () => {
    const file = imported("statev2.sqlite");
    const other = NodePath.join(root, "other.sqlite");
    writeHistory(file, upstreamHistory.slice(0, -1));
    NodeFS.linkSync(file, other);
    leaveWalAfterServerExit(
      file,
      "INSERT INTO effect_sql_migrations VALUES (1000, 'UpstreamSchema');",
    );
    NodeFS.rmSync(`${file}-shm`);
    // A reader of the other name holds its own log and index; the index is linked to this name.
    database(other).prepare("SELECT count(*) FROM effect_sql_migrations").get();
    NodeFS.linkSync(`${other}-shm`, `${file}-shm`);
    const wal = NodeFS.readFileSync(`${file}-wal`);

    const { server, exit, detail } = launch();

    expect(server).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
    expect(detail).toContain(file);
    expect(NodeFS.readFileSync(`${file}-wal`)).toEqual(wal);
  });

  const sharedHistory = upstreamHistory.slice(0, -1);
  it.each([
    {
      kind: "an upstream migration",
      history: sharedHistory,
      log: "INSERT INTO effect_sql_migrations VALUES (1000, 'UpstreamSchema');",
      starts: false,
    },
    {
      kind: "the removal of an upstream migration",
      history: upstreamHistory,
      log: "DELETE FROM effect_sql_migrations WHERE migration_id = 1000;",
      starts: true,
    },
  ])(
    "judges a hard linked database with $kind only in its write-ahead log",
    ({ history, log, starts }) => {
      const file = imported("statev2.sqlite");
      writeHistory(file, history);
      NodeFS.linkSync(file, NodePath.join(root, "my-backup.sqlite"));
      leaveWalAfterServerExit(file, log);
      NodeFS.rmSync(`${file}-shm`);
      const files = [file, `${file}-wal`];
      const before = files.map((path) => NodeFS.readFileSync(path));

      const { server, exit } = launch();

      if (starts) {
        expect(server).toHaveBeenCalledExactlyOnceWith({ _tag: "NotNeeded" });
      } else {
        expect(server).not.toHaveBeenCalled();
        expect(exit).toHaveBeenCalledExactlyOnceWith(1);
      }
      expect(files.map((path) => NodeFS.readFileSync(path))).toEqual(before);
      expect(NodeFS.statSync(file).nlink).toBe(2);
    },
  );

  it("finishes the move when a reader left only an empty write-ahead log beside the backup", () => {
    const { file, backup } = leaveBothNames();
    write(`${backup}-wal`, "");

    expect(start()).toMatchObject({ _tag: "Recovered", backup });
    expect(NodeFS.existsSync(file)).toBe(false);
  });

  it("leaves the database alone while a server owns its folder", () => {
    const file = imported("statev2.sqlite");
    writeHistory(file, upstreamHistory);
    const owner = database(imported("server-owner.sqlite"));
    owner.exec("CREATE TABLE owner (id INTEGER); BEGIN EXCLUSIVE;");
    const before = NodeFS.readFileSync(file);

    expect(start()._tag).toBe("NotNeeded");
    expect(backupFiles()).toEqual([]);
    expect(NodeFS.readFileSync(file)).toEqual(before);
  });

  it("leaves a database in use without a server ownership lock", () => {
    const file = imported("statev2.sqlite");
    writeHistory(file, upstreamHistory);
    const writer = database(file);
    writer.exec("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE;");

    expect(start()._tag).toBe("NotNeeded");
    expect(backupFiles()).toEqual([]);
    expect(NodeFS.existsSync(file)).toBe(true);
  });

  it("keeps the database at its original path when moving it fails", () => {
    const file = imported("statev2.sqlite");
    writeHistory(file, upstreamHistory);
    const before = NodeFS.readFileSync(file);
    fsSpies.renameSyncOverride = (from) => {
      if (from === file) throw new Error("rename failed");
    };

    expect(start()._tag).toBe("NotNeeded");
    expect(backupFiles()).toEqual([]);
    expect(NodeFS.readFileSync(file)).toEqual(before);
  });

  it.each([
    { legacy: release120rc4, outcome: "Recovered" },
    { legacy: upstreamHistory, outcome: "NotNeeded" },
  ])("checks the V1 fallback before recovering V2 ($outcome)", ({ legacy, outcome }) => {
    const file = imported("statev2.sqlite");
    writeHistory(file, upstreamHistory);
    const v1 = imported("state.sqlite");
    writeHistory(v1, legacy);
    const before = NodeFS.readFileSync(v1);

    expect(start()._tag).toBe(outcome);
    expect(NodeFS.existsSync(file)).toBe(outcome === "NotNeeded");
    expect(NodeFS.readFileSync(v1)).toEqual(before);
  });

  it("reports the source path when the original database still exists", () => {
    writeHistory(imported("statev2.sqlite"), upstreamHistory);
    writeHistory(NodePath.join(source, "userdata", "statev2.sqlite"), upstreamHistory);

    expect(start()).toMatchObject({ _tag: "Recovered", source });
  });

  it.each([
    { version: "v1.2.0-rc.4", history: release120rc4 },
    { version: "v1.2.1-rc.5", history: release121rc5 },
    {
      version: "a newer syy3code",
      history: [...release121rc5, [1000, "NewForkMigration"]] as const,
    },
    {
      version: "an upstream ledger with one syy3code migration",
      history: [
        ...upstreamHistory,
        migrationManifest.find(([id]) => id > LAST_SHARED_MIGRATION_ID)!,
      ],
    },
    { version: "an adoptable upstream ledger", history: adoptableUpstreamHistory },
    { version: "an incomplete upstream ledger", history: upstreamHistory.slice(1) },
  ])("preserves the database from $version", ({ history }) => {
    const file = imported("statev2.sqlite");
    writeHistory(file, history);
    const before = NodeFS.readFileSync(file);

    expect(start()._tag).toBe("NotNeeded");
    expect(backupFiles()).toEqual([]);
    expect(NodeFS.readFileSync(file)).toEqual(before);
  });

  it("imports a compatible database history", () => {
    const file = NodePath.join(source, "userdata", "statev2.sqlite");
    writeHistory(file, release120rc4);

    expect(start()).toMatchObject({ _tag: "Imported" });
    expect(query("SELECT migration_id, name FROM effect_sql_migrations")).toEqual(
      release120rc4.map(([migration_id, name]) => ({ migration_id, name })),
    );
  });

  it("imports an upstream history that the server can adopt", () => {
    writeHistory(NodePath.join(source, "userdata", "statev2.sqlite"), adoptableUpstreamHistory);

    expect(start()).toMatchObject({ _tag: "Imported" });
    expect(query("SELECT migration_id, name FROM effect_sql_migrations")).toEqual(
      adoptableUpstreamHistory.map(([migration_id, name]) => ({ migration_id, name })),
    );
  });

  it.each(upstreamVersions)("imports and keeps the database T3 Code %s creates", (version) => {
    const sourceDb = NodePath.join(source, "userdata", "statev2.sqlite");
    writeUpstreamDatabase(sourceDb, version);
    const before = sourceFiles();

    const outcome = start();

    expect(outcome).toMatchObject({ _tag: "Imported", skipped: [] });
    expect(outcome).not.toHaveProperty("databaseIssue");
    expect(sourceFiles()).toEqual(before);
    const ledger = "SELECT migration_id, name FROM effect_sql_migrations ORDER BY migration_id";
    expect(query(ledger)).toEqual(
      database(sourceDb)
        .prepare(ledger)
        .all()
        .map((row) => ({ ...row })),
    );
    // The server adopts it on this launch, so a later one must not move it away before that.
    expect(start()._tag).toBe("NotNeeded");
    expect(backupFiles()).toEqual([]);
  });

  it.each(upstreamVersions)(
    "leaves out, or moves aside, a T3 Code %s database with a migration this build lacks",
    (version) => {
      const sourceDb = NodePath.join(source, "userdata", "statev2.sqlite");
      writeUpstreamDatabase(sourceDb, version, true);
      const before = sourceFiles();

      expect(start()).toMatchObject({ _tag: "Imported", databaseIssue: "incompatible" });
      expect(NodeFS.existsSync(imported("statev2.sqlite"))).toBe(false);
      expect(sourceFiles()).toEqual(before);

      writeUpstreamDatabase(imported("statev2.sqlite"), version, true);
      expect(start()).toMatchObject({ _tag: "Recovered", source });
      expect(NodeFS.existsSync(imported("statev2.sqlite"))).toBe(false);
      const backups = backupFiles();
      expect(backups).toHaveLength(1);
      expect(
        database(imported(backups[0]!))
          .prepare("SELECT name FROM effect_sql_migrations ORDER BY migration_id DESC LIMIT 1")
          .get()?.name,
      ).toBe(UNREGISTERED);
    },
  );

  it("leaves an incompatible database in place if quick_check detects corruption", () => {
    const file = imported("statev2.sqlite");
    writeHistory(file, upstreamHistory);
    corruptUnrelatedTable(file);
    {
      using db = new NodeSqlite.DatabaseSync(file, { readOnly: true });
      expect(db.prepare("SELECT count(*) AS count FROM effect_sql_migrations").get()?.count).toBe(
        upstreamHistory.length,
      );
    }
    const before = NodeFS.readFileSync(file);

    expect(start()._tag).toBe("NotNeeded");
    expect(backupFiles()).toEqual([]);
    expect(NodeFS.readFileSync(file)).toEqual(before);
  });

  it("leaves an unreadable existing database in place", () => {
    write(imported("statev2.sqlite"), "not a database");

    expect(start()._tag).toBe("NotNeeded");
    expect(read(imported("statev2.sqlite"))).toBe("not a database");
    expect(backupFiles()).toEqual([]);
  });

  it("copies a fresh install's data from a T3 Code home without changing it", () => {
    createSourceHome();
    const before = sourceFiles();

    const outcome = run();

    expect(outcome).toMatchObject({
      _tag: "Imported",
      source: NodePath.join(source, "userdata"),
      sourceWasRunning: false,
      leftConnectLink: true,
    });
    expect(sourceFiles()).toEqual(before);
    expect(query("SELECT title FROM threads")).toEqual([{ title: "only in the log" }]);
    // A closed source's unfinished and scheduled work moves over as it was.
    expect(query("SELECT enabled FROM scheduled_tasks")).toEqual([{ enabled: 1 }]);
    expect(query("SELECT status FROM orchestration_v2_effect_outbox")).toEqual([
      { status: "running" },
      { status: "succeeded" },
    ]);
    expect(read(imported("keybindings.json"))).toBe("[]");
    expect(read(imported("connection-catalog.json"))).toBe("encrypted");
    expect(read(imported("secrets", "server-signing-key.bin"))).toBe("key");
    expect(read(imported("attachments", "thread", "image.png"))).toBe("png");
    expect(NodeFS.existsSync(NodePath.join(destination, "plugins", "plugin", "plugin.json"))).toBe(
      true,
    );
    expect(readJson(imported("settings.json"))).toEqual({
      enableAssistantStreaming: true,
      autoResumeLimitedThreads: true,
      workflowsEnabled: true,
      projectSettingsOverrides: {
        project: { continueThreadsAfterServerUpdate: true },
        nullProject: null,
      },
    });
    expect(readJson(imported("desktop-settings.json"))).toEqual({ tailscaleServeEnabled: false });
    for (const left of [
      imported("environment-id"),
      imported("secrets", "cloud-relay-environment-credential.bin"),
      imported("logs"),
      imported("server-runtime.json"),
      imported("server-owner.sqlite"),
      NodePath.join(destination, "worktrees"),
      NodePath.join(destination, "caches"),
    ]) {
      expect(NodeFS.existsSync(left), left).toBe(false);
    }
  });

  it("leaves a running source's work paused in the copy only", () => {
    createSourceHome();
    runSourceServer();
    const before = sourceFiles();

    const outcome = run();

    expect(outcome).toMatchObject({ _tag: "Imported", sourceWasRunning: true });
    expect(sourceFiles()).toEqual(before);
    expect(query("SELECT enabled FROM scheduled_tasks")).toEqual([{ enabled: 0 }]);
    expect(query("SELECT status FROM orchestration_v2_effect_outbox")).toEqual([
      { status: "cancelled" },
      { status: "succeeded" },
    ]);
    expect(query("SELECT status, held FROM workflow_runs")).toEqual([
      { status: "paused", held: 1 },
      { status: "paused", held: 0 },
      { status: "running", held: 0 },
    ]);
    expect(readJson(imported("settings.json"))).toMatchObject({
      autoResumeLimitedThreads: false,
      continueThreadsAfterServerUpdate: false,
      workflowsEnabled: false,
      projectSettingsOverrides: { project: {}, nullProject: null },
    });
    expect(readJson(imported("desktop-settings.json"))).toEqual({ tailscaleServeEnabled: false });
  });

  it("falls back to failed outbox status on older schemas without cancelled in CHECK", () => {
    const state = NodePath.join(source, "userdata");
    NodeFS.mkdirSync(state, { recursive: true });
    const legacyDb = database(NodePath.join(state, "statev2.sqlite"));
    legacyDb.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE orchestration_v2_effect_outbox (
        status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'succeeded', 'failed')),
        lease_owner TEXT,
        completed_at TEXT,
        updated_at TEXT,
        last_error TEXT
      );
      INSERT INTO orchestration_v2_effect_outbox (status) VALUES ('pending'), ('running'), ('succeeded');
    `);
    runSourceServer();

    expect(run()._tag).toBe("Imported");
    expect(query("SELECT status FROM orchestration_v2_effect_outbox")).toEqual([
      { status: "failed" },
      { status: "failed" },
      { status: "succeeded" },
    ]);
  });

  it("ignores a corrupt -shm index when importing a closed WAL database", () => {
    const state = createSourceHome();
    for (const connection of open.splice(0)) connection.close();
    const dbPath = NodePath.join(state, "statev2.sqlite");
    NodeFS.writeFileSync(`${dbPath}-shm`, "corrupt-shm-index".repeat(200));

    expect(run()._tag).toBe("Imported");
    expect(query("SELECT title FROM threads")).toEqual([{ title: "only in the log" }]);
  });

  it("fails safely without committing when a live source lacks a -shm index", () => {
    const state = createSourceHome();
    for (const connection of open.splice(0)) connection.close();
    NodeFS.rmSync(NodePath.join(state, "statev2.sqlite-shm"), { force: true });
    runSourceServer();

    const dbCopies: string[] = [];
    fsSpies.copyFileSyncOverride = (src, dest, mode, original) => {
      if (String(src).endsWith("statev2.sqlite")) dbCopies.push(String(src));
      return original(src, dest, mode);
    };

    expect(() => run()).toThrow(/without a WAL shared-memory index/);
    expect(dbCopies).toEqual([]);
    expect(NodeFS.existsSync(NodePath.join(destination, "userdata"))).toBe(false);
  });

  it.each(["ENOENT", "EBUSY"] as const)(
    "switches to live copy when source starts mid-copy and -wal hits %s",
    (code) => {
      createSourceHome();
      fsSpies.copyFileSyncOverride = (src, dest, mode, original) => {
        if (String(src).endsWith("-wal")) {
          runSourceServer();
          const error = new Error(`mock ${code}`) as NodeJS.ErrnoException;
          error.code = code;
          throw error;
        }
        return original(src, dest, mode);
      };

      const outcome = run();
      expect(outcome).toMatchObject({ _tag: "Imported", sourceWasRunning: true });
      expect(query("SELECT title FROM threads")).toEqual([{ title: "only in the log" }]);
      expect(readJson(imported("settings.json"))).toMatchObject({
        autoResumeLimitedThreads: false,
        continueThreadsAfterServerUpdate: false,
        workflowsEnabled: false,
      });
    },
  );

  it("rethrows -wal copy error when the source is still closed", () => {
    const state = createSourceHome();
    const walPath = NodePath.join(state, "statev2.sqlite-wal");
    const walBytes = NodeFS.readFileSync(walPath);
    for (const connection of open.splice(0)) connection.close();
    NodeFS.writeFileSync(walPath, walBytes);
    fsSpies.copyFileSyncOverride = (src, dest, mode, original) => {
      if (String(src).endsWith("-wal")) {
        const error = new Error("mock EBUSY") as NodeJS.ErrnoException;
        error.code = "EBUSY";
        throw error;
      }
      return original(src, dest, mode);
    };

    expect(() => run()).toThrow(/mock EBUSY/);
    expect(NodeFS.existsSync(NodePath.join(destination, "userdata"))).toBe(false);
  });

  it("rejects a database that fails PRAGMA quick_check even when sqlite_master is readable", () => {
    const file = NodePath.join(source, "userdata", "statev2.sqlite");
    writeHistory(file, upstreamHistory);
    corruptUnrelatedTable(file);

    expect(() => run()).toThrow(/quick_check|malformed/);
    expect(NodeFS.existsSync(imported())).toBe(false);
  });

  it("skips tokens encrypted with another app's keychain key outside Windows", () => {
    createSourceHome();

    const outcome = run("darwin");

    expect(outcome._tag === "Imported" && outcome.skipped).toContain(
      "connection-catalog.json (encrypted with the source app's keychain key)",
    );
    expect(NodeFS.existsSync(imported("connection-catalog.json"))).toBe(false);
    expect(read(imported("secrets", "server-signing-key.bin"))).toBe("key");
  });

  it("imports a closed home with a leftover WAL without creating -shm in source", () => {
    const state = createSourceHome();
    for (const connection of open.splice(0)) connection.close();
    // Recreate a WAL leftover with no -shm alongside it.
    const raw = database(NodePath.join(state, "statev2.sqlite"));
    raw.exec("INSERT INTO threads VALUES ('wal without shm')");
    const walBytes = NodeFS.readFileSync(NodePath.join(state, "statev2.sqlite-wal"));
    const dbBytes = NodeFS.readFileSync(NodePath.join(state, "statev2.sqlite"));
    for (const connection of open.splice(0)) connection.close();
    NodeFS.writeFileSync(NodePath.join(state, "statev2.sqlite"), dbBytes);
    NodeFS.writeFileSync(NodePath.join(state, "statev2.sqlite-wal"), walBytes);
    NodeFS.rmSync(NodePath.join(state, "statev2.sqlite-shm"), { force: true });

    const beforeNames = NodeFS.readdirSync(state).toSorted();
    expect(beforeNames).not.toContain("statev2.sqlite-shm");

    expect(run()._tag).toBe("Imported");
    expect(NodeFS.readdirSync(state).toSorted()).toEqual(beforeNames);
    expect(query("SELECT title FROM threads")).toContainEqual({ title: "wal without shm" });
  });

  it("imports a V1 home's database for the server to upgrade", () => {
    const state = NodePath.join(source, "userdata");
    NodeFS.mkdirSync(state, { recursive: true });
    database(NodePath.join(state, "state.sqlite")).exec("CREATE TABLE v1 (id INTEGER)");

    expect(run()._tag).toBe("Imported");

    expect(NodeFS.existsSync(imported("state.sqlite"))).toBe(true);
    expect(NodeFS.existsSync(imported("statev2.sqlite"))).toBe(false);
  });

  it("does nothing once this app has data", () => {
    createSourceHome();
    expect(run()._tag).toBe("Imported");
    write(imported("keybindings.json"), "changed here");

    expect(run()).toEqual({ _tag: "NotNeeded" });

    expect(read(imported("keybindings.json"))).toBe("changed here");
  });

  it("creates nothing without a source home", () => {
    expect(run()).toEqual({ _tag: "NotNeeded" });
    expect(NodeFS.existsSync(destination)).toBe(false);
  });

  it("starts over after a copy that failed or was interrupted", () => {
    const state = createSourceHome();
    for (const connection of open.splice(0)) connection.close();
    const databasePath = NodePath.join(state, "statev2.sqlite");
    fsSpies.copyFileSyncOverride = (src, dest, mode, original) => {
      if (src === databasePath) throw new Error("copy interrupted");
      return original(src, dest, mode);
    };
    // What a killed process leaves behind.
    write(NodePath.join(destination, ".home-import-killed", "userdata", "statev2.sqlite"), "torn");

    expect(() => run()).toThrow("copy interrupted");
    expect(NodeFS.existsSync(NodePath.join(destination, "userdata"))).toBe(false);
    expect(
      NodeFS.readdirSync(destination).filter((name) => name.startsWith(".home-import-")),
    ).toEqual([]);

    fsSpies.copyFileSyncOverride = undefined;
    expect(run()._tag).toBe("Imported");
    expect(query("SELECT title FROM threads")).toEqual([{ title: "only in the log" }]);
  });

  it.each([
    { label: "a development build", isPackaged: false, env: {} },
    { label: "a chosen T3CODE_HOME", isPackaged: true, env: { T3CODE_HOME: "/elsewhere" } },
    {
      label: "a dev server run",
      isPackaged: true,
      env: { VITE_DEV_SERVER_URL: "http://localhost:5733" },
    },
  ])("never imports for $label", ({ isPackaged, env }) => {
    createSourceHome();

    const outcome = importHomeAtStartup({
      env,
      homeDirectory: root,
      isPackaged,
      platform: "win32",
      now: "2026-11-28T00:00:00.000Z",
    });

    expect(outcome).toEqual({ _tag: "NotNeeded" });
    expect(NodeFS.existsSync(destination)).toBe(false);
  });

  it("does not start on T3 Code's own home, and changes nothing in it", () => {
    writeHistory(NodePath.join(source, "userdata", "statev2.sqlite"), [
      ...migrationManifest.filter(([id]) => id <= 80),
      [81, "ProjectionMessageSearchText"],
    ]);
    const before = NodeFS.readFileSync(NodePath.join(source, "userdata", "statev2.sqlite"));

    const { server, exit, detail } = launch({ T3CODE_HOME: source });

    expect(server).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(1);
    expect(detail).toContain(source);
    expect(detail).toContain("Unset T3CODE_HOME");
    expect(NodeFS.readdirSync(NodePath.join(source, "userdata"))).toEqual(["statev2.sqlite"]);
    expect(NodeFS.readFileSync(NodePath.join(source, "userdata", "statev2.sqlite"))).toEqual(
      before,
    );
    expect(NodeFS.existsSync(destination)).toBe(false);
  });

  it("starts on a ~/.t3 this app already ran on", () => {
    writeHistory(NodePath.join(source, "userdata", "statev2.sqlite"), migrationManifest);
    expect(launch({ T3CODE_HOME: source }).server).toHaveBeenCalled();
  });

  it("imports into the default home when an installed app first starts", () => {
    createSourceHome();

    const outcome = importHomeAtStartup({
      env: {},
      homeDirectory: root,
      isPackaged: true,
      platform: "win32",
      now: "2026-11-28T00:00:00.000Z",
    });

    expect(outcome).toMatchObject({
      _tag: "Imported",
      destination: NodePath.join(destination, "userdata"),
    });
  });

  it("never copies SQLite -shm files anywhere under copied folders", () => {
    const state = createSourceHome();
    const acpDir = NodePath.join(state, "providers", "antigravity", "abc123", "antigravity-acp");
    write(NodePath.join(acpDir, "state.db"), "db");
    write(NodePath.join(acpDir, "state.db-wal"), "wal");
    write(NodePath.join(acpDir, "state.db-shm"), "stale-shm");
    write(NodePath.join(source, "plugins", "plugin", "cache.db"), "plugin-db");
    write(NodePath.join(source, "plugins", "plugin", "cache.db-shm"), "plugin-shm");
    write(NodePath.join(source, "tools", "codex", "index.db"), "tool-db");
    write(NodePath.join(source, "tools", "codex", "index.db-shm"), "tool-shm");

    expect(run()._tag).toBe("Imported");

    const copiedAcpDir = imported("providers", "antigravity", "abc123", "antigravity-acp");
    expect(read(NodePath.join(copiedAcpDir, "state.db"))).toBe("db");
    expect(read(NodePath.join(copiedAcpDir, "state.db-wal"))).toBe("wal");
    expect(NodeFS.existsSync(NodePath.join(copiedAcpDir, "state.db-shm"))).toBe(false);
    expect(read(NodePath.join(destination, "plugins", "plugin", "cache.db"))).toBe("plugin-db");
    expect(NodeFS.existsSync(NodePath.join(destination, "plugins", "plugin", "cache.db-shm"))).toBe(
      false,
    );
    expect(read(NodePath.join(destination, "tools", "codex", "index.db"))).toBe("tool-db");
    expect(NodeFS.existsSync(NodePath.join(destination, "tools", "codex", "index.db-shm"))).toBe(
      false,
    );
  });

  it("imports managed provider tools without overwriting an existing tools directory", () => {
    createSourceHome();
    write(NodePath.join(source, "tools", "antigravity-acp", "win32-x64", "agy.exe"), "agy-bin");
    write(NodePath.join(source, "tools", "codex", "codex.exe"), "codex-bin");

    expect(run()._tag).toBe("Imported");

    expect(
      read(NodePath.join(destination, "tools", "antigravity-acp", "win32-x64", "agy.exe")),
    ).toBe("agy-bin");
    expect(read(NodePath.join(destination, "tools", "codex", "codex.exe"))).toBe("codex-bin");
    expect(NodeFS.existsSync(NodePath.join(destination, "caches"))).toBe(false);

    // If destination already has tools/ before userdata exists, keep the existing tools/.
    NodeFS.rmSync(NodePath.join(destination, "userdata"), { recursive: true, force: true });
    write(NodePath.join(destination, "tools", "codex", "codex.exe"), "existing-codex");
    write(NodePath.join(source, "tools", "codex", "extra.txt"), "from-source");

    expect(run()._tag).toBe("Imported");
    expect(read(NodePath.join(destination, "tools", "codex", "codex.exe"))).toBe("existing-codex");
    expect(NodeFS.existsSync(NodePath.join(destination, "tools", "codex", "extra.txt"))).toBe(
      false,
    );
  });

  it("skips locked files in tools with a note rather than failing the import", () => {
    createSourceHome();
    const lockedBinary = NodePath.join(source, "tools", "antigravity-acp", "win32-x64", "agy.exe");
    write(lockedBinary, "agy-bin");
    write(NodePath.join(source, "tools", "codex", "codex.exe"), "codex-bin");

    fsSpies.copyFileSyncOverride = (src, dest, mode, original) => {
      if (String(src) === lockedBinary) {
        const error = new Error("mock EBUSY") as NodeJS.ErrnoException;
        error.code = "EBUSY";
        throw error;
      }
      return original(src, dest, mode);
    };

    const outcome = run();

    expect(outcome._tag).toBe("Imported");
    expect(outcome._tag === "Imported" && outcome.skipped).toContain(`${lockedBinary} (in use)`);
    expect(
      NodeFS.existsSync(
        NodePath.join(destination, "tools", "antigravity-acp", "win32-x64", "agy.exe"),
      ),
    ).toBe(false);
    expect(read(NodePath.join(destination, "tools", "codex", "codex.exe"))).toBe("codex-bin");
  });
});

describe("sqliteFileUri", () => {
  it.each([
    {
      path: "\\\\server\\share\\home\\statev2 #1.sqlite",
      uri: "file:////server/share/home/statev2%20%231.sqlite?immutable=1",
    },
    {
      path: "\\\\?\\UNC\\server\\share\\statev2.sqlite",
      uri: "file:////server/share/statev2.sqlite?immutable=1",
    },
    {
      path: "C:\\Users\\me\\statev2.sqlite",
      uri: "file:///C:/Users/me/statev2.sqlite?immutable=1",
    },
    {
      path: "\\\\localhost\\share\\statev2.sqlite",
      uri: "file:////localhost/share/statev2.sqlite?immutable=1",
    },
    {
      path: "\\\\?\\UNC\\LocalHost\\share\\statev2.sqlite",
      uri: "file:////LocalHost/share/statev2.sqlite?immutable=1",
    },
    {
      path: "\\\\sérveur\\share\\statev2.sqlite",
      uri: "file:////s%C3%A9rveur/share/statev2.sqlite?immutable=1",
    },
    {
      path: "\\\\?\\C:\\Users\\me\\statev2.sqlite",
      uri: "file:///C:/Users/me/statev2.sqlite?immutable=1",
    },
  ])("keeps the server of $path out of the URI authority on Windows", ({ path, uri }) => {
    expect(sqliteFileUri(path, { immutable: "1" }, true)).toBe(uri);
  });

  // Windows would try to reach the server.
  it.skipIf(NodePath.sep === "\\")("gives SQLite a UNC URI it parses", () => {
    const uri = sqliteFileUri("\\\\server\\share\\statev2.sqlite", { mode: "ro" }, true);
    // On Linux the path names nothing, so SQLite gets as far as trying to open it.
    expect(() => new NodeSqlite.DatabaseSync(uri, { readOnly: true })).toThrow(
      /unable to open database file/,
    );
  });

  it("opens a local database through its URI", () => {
    const file = NodePath.join(root, "a #1%.sqlite");
    writeHistory(file, release120rc4);
    using db = new NodeSqlite.DatabaseSync(sqliteFileUri(file, { immutable: "1" }), {
      readOnly: true,
    });
    expect(db.prepare("SELECT count(*) AS count FROM effect_sql_migrations").get()?.count).toBe(
      release120rc4.length,
    );
  });
});
