// 使い捨てのデータでフォークのサーバーを立て、見本の会話を入れる。
// 使い方: node server.mjs <フォークの場所> <上流の場所> <データの場所> <ポート>
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const [fork, upstream, baseDir, portText] = process.argv.slice(2).map((v, i) => (i < 3 ? path.resolve(v) : v));
const port = Number(portText);
const { seedShowcaseEnvironment } = await import(
  pathToFileURL(path.join(upstream, "scripts/mobile-showcase-environment.ts")).href
);
fs.mkdirSync(path.join(baseDir, "workspace/t3code"), { recursive: true });

const start = () =>
  spawn(
    process.execPath,
    [
      "apps/server/src/bin.ts", "serve", "--host", "127.0.0.1", "--port", String(port),
      "--base-dir", baseDir, "--no-browser", "--log-level", "info", path.join(baseDir, "workspace/t3code"),
    ],
    { cwd: fork, stdio: "inherit" },
  );
const listening = async () => {
  for (let i = 0; i < 240; i++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/.well-known/t3/environment`);
      console.log("environment", response.status, (await response.text()).slice(0, 2000));
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  throw new Error("server did not listen");
};

let server = start();
await listening();
await seedShowcaseEnvironment({ baseDir, projectIds: ["t3code"] });
// 古い形の会話は、次の起動の時に V2 へ移される。
await new Promise((resolve) => {
  server.once("exit", resolve);
  server.kill("SIGTERM");
});
server = start();
await listening();
fs.writeFileSync(path.join(baseDir, "ready"), "ok");
process.on("SIGTERM", () => server.kill("SIGTERM"));
server.once("exit", (code) => process.exit(code ?? 0));
