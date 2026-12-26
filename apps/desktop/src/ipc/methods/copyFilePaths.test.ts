// @effect-diagnostics nodeBuiltinImport:off - These functions run on Node's filesystem.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect, it } from "vite-plus/test";

import { copiedFileName, hostFileOutsideState } from "./copyFilePaths.ts";

it("turns any remote name into one safe path segment", () => {
  const names = (platform: NodeJS.Platform, ...values: string[]) =>
    values.map((name) => copiedFileName(name, platform, "/state/copied-files/copy-abc"));
  expect(
    names(
      "linux",
      "..",
      "",
      "../../a.sh",
      "a\\b:c.txt",
      `${"é".repeat(200)}.apk`,
      "a\u202egnp.exe\n",
    ),
  ).toEqual(["file", "file", ".._.._a.sh", "a\\b:c.txt", `${"é".repeat(125)}.apk`, "a_gnp.exe_"]);
  expect(
    names(
      "win32",
      "..\\..\\x.exe",
      "a.txt:stream",
      "nul.txt",
      "nul ",
      "COM¹.txt",
      "conin$",
      "report. ",
      "..",
    ),
  ).toEqual([
    ".._.._x.exe",
    "a.txt_stream",
    "_nul.txt",
    "_nul",
    "_COM¹.txt",
    "_conin$",
    "report",
    "file",
  ]);
});

it("keeps the whole path short enough for Explorer to paste", () => {
  const directory = `C:\\Users\\someone\\${"d".repeat(100)}`;
  const name = copiedFileName(`${"n".repeat(300)}.docx`, "win32", directory);
  expect(name).toMatch(/^n+\.docx$/);
  expect(`${directory}\\${name}`.length).toBeLessThan(260);
});

it("vouches only for regular files outside T3's own state", async () => {
  await using directory = await NodeFSP.mkdtempDisposable(
    NodePath.join(NodeOS.tmpdir(), "t3-copy-file-"),
  );
  const root = await NodeFSP.realpath(directory.path);
  const stateDir = NodePath.join(root, "userdata");
  const file = NodePath.join(root, "report.txt");
  const secret = NodePath.join(stateDir, "statev2.sqlite");
  const link = NodePath.join(root, "link.txt");
  await NodeFSP.mkdir(stateDir);
  await NodeFSP.writeFile(file, "report");
  await NodeFSP.writeFile(secret, "secret");
  await NodeFSP.symlink(secret, link);

  expect(await hostFileOutsideState(file, stateDir, "linux")).toBe(file);
  for (const refused of [secret, link, root, `/${file}`, "report.txt", `${file}.missing`]) {
    expect(await hostFileOutsideState(refused, stateDir, "linux")).toBeNull();
  }
});

// Windows signs in to a share as soon as a link onto it is followed. POSIX reads `//` as `/`, so
// there the link does lead to the file and only the check can refuse it.
it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "refuses a link onto a share",
  async () => {
    await using directory = await NodeFSP.mkdtempDisposable(
      NodePath.join(NodeOS.tmpdir(), "t3-copy-file-"),
    );
    const root = await NodeFSP.realpath(directory.path);
    const stateDir = NodePath.join(root, "userdata");
    const file = NodePath.join(root, "report.txt");
    await NodeFSP.mkdir(stateDir);
    await NodeFSP.writeFile(file, "report");
    const share = NodePath.join(root, "share");
    await NodeFSP.symlink(`/${root}`, share);
    const shared = NodePath.join(share, "report.txt");
    expect(await hostFileOutsideState(shared, stateDir, "linux")).toBe(file);
    expect(await hostFileOutsideState(shared, stateDir, "win32")).toBeNull();
  },
);
