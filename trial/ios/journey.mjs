// アプリを起動し、フォークのサーバーにペアリングして、一覧と会話の写しを取る。
// 使い方: node journey.mjs <.app> <app id> <リンクの形式> <udid> <フォークの場所> <データの場所> <ポート> <出力先>
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const [app, appId, scheme, udid, fork, baseDir, port, out] = process.argv.slice(2);
fs.mkdirSync(out, { recursive: true });
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const simctl = (...args) => execFileSync("xcrun", ["simctl", ...args], { encoding: "utf8", timeout: 180_000 });
const agent = (...args) => {
  const r = spawnSync(
    "agent-device",
    [...args, "--platform", "ios", "--udid", udid, "--session", "trial", "--json"],
    { encoding: "utf8", timeout: 600_000 },
  );
  let parsed;
  try {
    parsed = JSON.parse(r.stdout);
  } catch {
    console.log("agent-device", args[0], "->", (r.stderr || r.stdout || String(r.error)).slice(-600));
    return null;
  }
  if (!parsed.success) console.log("agent-device", args.join(" ").slice(0, 80), "->", parsed.error?.message);
  return parsed.success ? (parsed.data ?? {}) : null;
};
let count = 0;
const shot = (name) => {
  const file = path.join(out, `${String(++count).padStart(2, "0")}-${name}.png`);
  try {
    simctl("io", udid, "screenshot", file);
  } catch (e) {
    console.log("screenshot", name, String(e));
  }
};
const labels = (s) => (s?.nodes ?? []).map((n) => n.label ?? n.value).filter(Boolean);
const snap = () => agent("snapshot");
const find = (s, re) => (s?.nodes ?? []).find((n) => re.test(n.label ?? "") && n.rect);
const tap = (n) =>
  agent("press", String(Math.round(n.rect.x + n.rect.width / 2)), String(Math.round(n.rect.y + n.rect.height / 2)));
const waitFor = async (re, seconds) => {
  let s = null;
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await delay(1000)) {
    s = snap() ?? s;
    const n = find(s, re);
    if (n) return { s, n };
  }
  console.log("not found:", String(re), "| screen:", labels(s).slice(0, 40).join(" | "));
  return { s, n: null };
};
const results = {};
const THREAD = /Make remote coding feel local|Put the command center in your pocket/;

simctl("install", udid, app);
agent("open", appId);
await delay(15_000);
shot("launch");
const first = await waitFor(/Add environment|New (chat|thread)|Get started|Continue|Skip/i, 60);
console.log("first screen:", labels(first.s).slice(0, 40).join(" | "));
results.launched = labels(first.s).length > 0;

const created = JSON.parse(
  execFileSync(
    process.execPath,
    ["apps/server/src/bin.ts", "auth", "pairing", "create", "--base-dir", baseDir, "--base-url", `http://127.0.0.1:${port}`, "--ttl", "15m", "--json"],
    { cwd: fork, encoding: "utf8" },
  ).replace(/^[^{]*/, ""),
);
simctl("openurl", udid, `${scheme}://connections/new?${new URLSearchParams({ pairingUrl: created.pairUrl })}`);
await delay(3000);
agent("alert", "accept");
await delay(4000);
shot("pairing-form");
const form = snap();
console.log("form:", labels(form).slice(0, 40).join(" | "));
// 下の方の説明ではなく、右上の「追加」を押す。
const add = (form?.nodes ?? [])
  .filter((n) => /^(Add environment|Connect|checkmark|Done)$/i.test(n.label ?? "") && n.rect)
  .toSorted((a, b) => b.rect.x - a.rect.x || a.rect.y - b.rect.y);
console.log("candidates:", JSON.stringify(add.map((n) => [n.label, n.type ?? n.kind, n.rect])));
if (add[0]) tap(add[0]);
const list = await waitFor(THREAD, 60);
results.threadList = Boolean(list.n);
await delay(2000);
shot("thread-list");
console.log("list:", labels(list.s).slice(0, 80).join(" | "));
if (list.n) {
  tap(list.n);
  const thread = await waitFor(/T3 Code now treats every machine|The handoff flow preserves|Make three machines feel/i, 45);
  results.conversation = Boolean(thread.n);
  await delay(2000);
  shot("conversation");
  console.log("thread:", labels(thread.s).slice(0, 80).join(" | "));
}
simctl("terminate", udid, appId);
simctl("launch", udid, appId);
await delay(12_000);
shot("relaunch");
console.log("relaunch:", labels(snap()).slice(0, 60).join(" | "));
agent("close");
fs.writeFileSync(path.join(out, "results.json"), JSON.stringify(results, null, 2));
console.log(JSON.stringify(results));
if (!results.threadList || !results.conversation) process.exitCode = 1;
