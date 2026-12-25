#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off globalConsole:off - A one-shot CI check; synchronous Node APIs keep it small.
// Fails when a committed GT catalog drifts from the source: `gt generate` would write a different
// en.json, or a locale catalog's keys differ from en.json. Needs no GT credentials or network.
// Checks every app, or only the ones named: `vp run i18n:check apps/web`.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

// Desktop only depends on gt-i18n, so the gt CLI hides `generate` there; its script adds it back.
// The gt CLI runs through Node because the `.bin/gt` shim is a shell script Windows cannot spawn.
const GENERATE: Record<string, readonly string[]> = {
  "apps/web": ["node_modules/gt/bin/main.js", "generate"],
  "apps/desktop": ["scripts/i18n-generate.mjs"],
};
const named = process.argv.slice(2);
const unknown = named.filter((app) => !Object.hasOwn(GENERATE, app));
if (unknown.length > 0) {
  console.error(
    `Unknown app: ${unknown.join(", ")}. Expected ${Object.keys(GENERATE).join(" or ")}.`,
  );
  process.exit(1);
}
const APPS = named.length > 0 ? [...new Set(named)] : Object.keys(GENERATE);

// JSX entries (`<T>`) are arrays and objects, so values compare by their JSON text.
type Catalog = Record<string, unknown>;
const readJson = (file: string) => JSON.parse(NodeFS.readFileSync(file, "utf8"));
const missingFrom = (from: Catalog, catalog: Catalog) =>
  Object.keys(from).filter((key) => !Object.hasOwn(catalog, key));

const root = NodePath.resolve(import.meta.dirname, "..");
const problems: string[] = [];
let drifted = false;
const drift = (problem: string) => {
  drifted = true;
  problems.push(problem);
};

const generate = (args: readonly string[], cwd: string) =>
  new Promise<{ readonly problem?: string; readonly status: number | null; output: string }>(
    (resolve) => {
      const child = NodeChildProcess.spawn(process.execPath, args, {
        cwd,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.setEncoding("utf8").on("data", (text: string) => (output += text));
      child.stderr.setEncoding("utf8").on("data", (text: string) => (output += text));
      child.once("error", (error) => resolve({ problem: error.message, status: null, output }));
      child.once("close", (status, signal) =>
        resolve({ ...(signal ? { problem: signal } : {}), status, output }),
      );
    },
  );

const check = async (app: string) => {
  const args = GENERATE[app]!;
  const appDir = NodePath.join(root, app);
  if (!NodeFS.existsSync(NodePath.join(appDir, "node_modules/gt/bin/main.js"))) {
    problems.push(
      `${app}: GT CLI is missing. Install this app's dependencies before checking catalogs.`,
    );
    return;
  }
  const config = readJson(NodePath.join(appDir, "gt.config.json"));
  const catalogDir = NodePath.join(appDir, NodePath.dirname(config.files.gt.output));
  const source: Catalog = readJson(NodePath.join(catalogDir, `${config.defaultLocale}.json`));

  // Same scan as `vp run i18n:generate`, but it writes only the source catalog, to a temp dir.
  const tmp = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "i18n-check-"));
  try {
    const tmpConfig = NodePath.join(tmp, "gt.config.json");
    NodeFS.writeFileSync(
      tmpConfig,
      JSON.stringify({ ...config, locales: [], files: { gt: { output: `${tmp}/[locale].json` } } }),
    );
    const gt = await generate([...args, "--config", tmpConfig], appDir);
    if (gt.problem !== undefined) {
      problems.push(`${app}: gt generate did not complete: ${gt.problem}`);
      return;
    }
    if (gt.status !== 0) {
      problems.push(`${app}: gt generate failed\n${gt.output}`);
      return;
    }
    const generated: Catalog = readJson(NodePath.join(tmp, `${config.defaultLocale}.json`));
    for (const [key, text] of Object.entries(generated)) {
      if (!Object.hasOwn(source, key)) {
        drift(`${app}: ${key} ${JSON.stringify(text)} is missing from en.json`);
      } else if (JSON.stringify(source[key]) !== JSON.stringify(text)) {
        drift(
          `${app}: en.json has ${key} ${JSON.stringify(source[key])}, source says ${JSON.stringify(text)}`,
        );
      }
    }
    for (const key of missingFrom(source, generated)) {
      drift(`${app}: ${key} ${JSON.stringify(source[key])} in en.json is stale`);
    }
  } finally {
    NodeFS.rmSync(tmp, { recursive: true, force: true });
  }

  for (const locale of config.locales) {
    const catalog: Catalog = readJson(NodePath.join(catalogDir, `${locale}.json`));
    for (const key of missingFrom(source, catalog)) {
      drift(`${app}: ${locale}.json is missing ${key} ${JSON.stringify(source[key])}`);
    }
    for (const key of missingFrom(catalog, source)) {
      drift(`${app}: ${locale}.json has ${key}, which en.json lacks`);
    }
  }
};
await Promise.all(APPS.map(check));

if (problems.length > 0) {
  console.error(problems.join("\n"));
  if (drifted) {
    console.error(
      "\nRun `vp run i18n:generate` in the app, then translate any new keys in every locale catalog.",
    );
  }
  process.exitCode = 1;
} else {
  console.log(`i18n catalogs match the source in ${APPS.join(", ")}.`);
}
