// @effect-diagnostics nodeBuiltinImport:off - The import is synchronous Node file and SQLite work.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fsSpies = vi.hoisted(() => ({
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
  return {
    ...original,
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

import { importHome, importHomeAtStartup } from "./DesktopHomeImport.ts";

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
    JSON.stringify({ tailscaleServeEnabled: true }),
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

const imported = (...names: ReadonlyArray<string>) =>
  NodePath.join(destination, "userdata", ...names);

const query = (sql: string) => {
  const connection = database(imported("statev2.sqlite"));
  return connection
    .prepare(sql)
    .all()
    .map((row) => ({ ...row }));
};

describe("DesktopHomeImport", () => {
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
    const state = NodePath.join(source, "userdata");
    NodeFS.mkdirSync(state, { recursive: true });
    const dbPath = NodePath.join(state, "statev2.sqlite");
    const db = database(dbPath);
    db.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE check_fail (id INTEGER PRIMARY KEY, val TEXT);
    `);
    const insert = db.prepare("INSERT INTO check_fail (val) VALUES (?)");
    // One commit for all rows: a commit per row syncs the disk 200 times, which timed out in CI.
    db.exec("BEGIN");
    for (let i = 0; i < 200; i += 1) {
      insert.run(`row-${"x".repeat(100)}-${i}`);
    }
    db.exec("COMMIT");
    for (const connection of open.splice(0)) connection.close();
    const bytes = Buffer.from(NodeFS.readFileSync(dbPath));
    // Overwrite page 2 while keeping sqlite_master on page 1 intact so only PRAGMA quick_check catches it.
    expect(bytes.length).toBeGreaterThan(4096);
    bytes.fill(0xff, 4096, Math.min(bytes.length, 4200));
    NodeFS.writeFileSync(dbPath, bytes);

    expect(() => run()).toThrow();
    expect(NodeFS.existsSync(NodePath.join(destination, "userdata"))).toBe(false);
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
    const healthy = NodeFS.readFileSync(databasePath);
    NodeFS.writeFileSync(databasePath, "not a database".repeat(100));
    // What a killed process leaves behind.
    write(NodePath.join(destination, ".home-import-killed", "userdata", "statev2.sqlite"), "torn");

    expect(() => run()).toThrow();
    expect(NodeFS.existsSync(NodePath.join(destination, "userdata"))).toBe(false);
    expect(
      NodeFS.readdirSync(destination).filter((name) => name.startsWith(".home-import-")),
    ).toEqual([]);

    NodeFS.writeFileSync(databasePath, healthy);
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
