// @effect-diagnostics nodeBuiltinImport:off - The test compares real files and databases.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { copyDatabase } from "./databaseCopy.ts";

let directory: string;
let source: string;
let destination: string;

beforeEach(() => {
  directory = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-database-copy-"));
  source = NodePath.join(directory, "source.sqlite");
  destination = NodePath.join(directory, "copy.sqlite");
});
afterEach(() => NodeFS.rmSync(directory, { recursive: true, force: true }));

const copy = (isLive: () => boolean) =>
  copyDatabase({ source, destination, isLive, emptyError: () => new Error("empty") });

describe("copyDatabase", () => {
  it("snapshots a database whose server starts during the copy", () => {
    using server = new NodeSqlite.DatabaseSync(source);
    server.exec(
      "PRAGMA journal_mode = WAL; CREATE TABLE notes (text); INSERT INTO notes VALUES (1)",
    );
    let checks = 0;
    const live = copy(() => {
      checks += 1;
      if (checks < 2) return false;
      if (checks === 2) server.exec("INSERT INTO notes VALUES (2)");
      return true;
    });
    expect(live).toBe(true);
    using result = new NodeSqlite.DatabaseSync(destination);
    expect(result.prepare("SELECT count(*) AS notes FROM notes").get()).toEqual({ notes: 2 });
  });

  it("refuses a live database without a shared index, leaving no copy", () => {
    using database = new NodeSqlite.DatabaseSync(source);
    database.exec("CREATE TABLE notes (text)");
    expect(() => copy(() => true)).toThrow("without a WAL shared-memory index");
    expect(NodeFS.existsSync(destination)).toBe(false);
  });
});
