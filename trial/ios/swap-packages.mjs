// 上流の packages/ を、フォークのものに置き換える。フォークにない物は上流のまま残す。
// 使い方: node swap-packages.mjs <フォークの場所> <上流の場所>
import * as fs from "node:fs";
import * as path from "node:path";

const [fork, upstream] = process.argv.slice(2);
for (const name of fs.readdirSync(path.join(fork, "packages"))) {
  const to = path.join(upstream, "packages", name);
  fs.rmSync(to, { recursive: true, force: true });
  fs.cpSync(path.join(fork, "packages", name), to, {
    recursive: true,
    filter: (source) => path.basename(source) !== "node_modules",
  });
}
// 上流と違う版の SDK に当てる後処理を外す。型検査と束ねには要らない。
const cursor = path.join(upstream, "packages/provider-cursor/package.json");
const manifest = JSON.parse(fs.readFileSync(cursor, "utf8"));
delete manifest.scripts?.postinstall;
fs.writeFileSync(cursor, JSON.stringify(manifest, null, 2));
// 上流の catalog にない版だけを足す。両方にある物は上流の版を使う。
const catalog = (file) => {
  const lines = fs.readFileSync(file, "utf8").split("\n");
  const start = lines.indexOf("catalog:");
  const end = lines.findIndex((line, i) => i > start && /^\S/.test(line));
  return { lines, start, entries: lines.slice(start + 1, end).filter((line) => /^ {2}[^\s#]/.test(line)) };
};
const key = (line) => line.trim().replace(/^"([^"]+)".*|^([^:]+):.*/, "$1$2");
const ours = catalog(path.join(fork, "pnpm-workspace.yaml"));
const file = path.join(upstream, "pnpm-workspace.yaml");
const theirs = catalog(file);
const known = new Map(theirs.entries.map((line) => [key(line), line.trim()]));
const missing = ours.entries.filter((line) => !known.has(key(line)));
const differing = ours.entries.filter((line) => known.has(key(line)) && known.get(key(line)) !== line.trim());
theirs.lines.splice(theirs.start + 1, 0, ...missing);
fs.writeFileSync(file, theirs.lines.join("\n"));
console.log("added catalog entries:", missing.map((l) => l.trim()));
console.log("different versions (upstream kept):", differing.map((l) => `${l.trim()} <- ${known.get(key(l))}`));
