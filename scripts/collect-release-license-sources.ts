// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalFetch:off - Standalone release CI script invoked directly by Node.

import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";

export interface PinnedSourceArchive {
  readonly id: string;
  readonly version: string;
  readonly fileName: string;
  readonly url: string;
  readonly sha256: string;
  readonly packageJsonPath?: string;
}

export const PINNED_LGPL_SOURCE_ARCHIVES: ReadonlyArray<PinnedSourceArchive> = [
  {
    id: "heic-to",
    version: "1.5.2",
    fileName: "source-heic-to-1.5.2.tar.gz",
    url: "https://github.com/hoppergee/heic-to/archive/refs/tags/v1.5.2.tar.gz",
    sha256: "8beb13f9f09e444a2955a4e1f129f5a1458e15b6e7fd898ec38c857090296544",
    packageJsonPath: "apps/web/node_modules/heic-to/package.json",
  },
  {
    id: "libheif",
    version: "1.22.2",
    fileName: "source-libheif-1.22.2.tar.gz",
    url: "https://github.com/strukturag/libheif/releases/download/v1.22.2/libheif-1.22.2.tar.gz",
    sha256: "eea48e4841f83fbe51d029337ffd2d14512d0203015dad40b90213d872958af3",
  },
];

export interface DscChecksumEntry {
  readonly sha256: string;
  readonly size: number;
  readonly fileName: string;
}

export function sha256File(filePath: string): string {
  const hash = NodeCrypto.createHash("sha256");
  hash.update(NodeFS.readFileSync(filePath));
  return hash.digest("hex");
}

export function verifyInstalledPackageVersion(
  repoRoot: string,
  archive: PinnedSourceArchive,
): void {
  if (!archive.packageJsonPath) {
    return;
  }
  const fullPath = NodePath.resolve(repoRoot, archive.packageJsonPath);
  if (!NodeFS.existsSync(fullPath)) {
    throw new Error(
      `Expected installed ${archive.id} package manifest at ${fullPath} to verify version ${archive.version}.`,
    );
  }
  const pkg = JSON.parse(NodeFS.readFileSync(fullPath, "utf8")) as { version?: unknown };
  if (pkg.version !== archive.version) {
    throw new Error(
      `Installed ${archive.id} version is ${String(pkg.version)}, but pinned source tarball is for ${archive.version}. Update PINNED_LGPL_SOURCE_ARCHIVES in scripts/collect-release-license-sources.ts.`,
    );
  }
}

export function parseDscSha256Checksums(dscContent: string): ReadonlyArray<DscChecksumEntry> {
  const lines = dscContent.split(/\r?\n/);
  const entries: Array<DscChecksumEntry> = [];
  let inSection = false;
  for (const line of lines) {
    if (!inSection) {
      if (line.trim() === "Checksums-Sha256:") {
        inSection = true;
      }
      continue;
    }
    if (!/^[ \t]+/.test(line)) {
      break;
    }
    const match = /^[ \t]+([0-9a-fA-F]{64})[ \t]+(\d+)[ \t]+(\S+)$/.exec(line);
    if (!match) {
      throw new Error(`Malformed Checksums-Sha256 entry in .dsc file: ${line}`);
    }
    entries.push({
      sha256: match[1]!.toLowerCase(),
      size: Number(match[2]),
      fileName: match[3]!,
    });
  }
  if (entries.length === 0) {
    throw new Error("No Checksums-Sha256 entries found in Ubuntu .dsc file.");
  }
  return entries;
}

function assertSafeDscFileName(fileName: string): void {
  if (
    fileName === "" ||
    fileName === "." ||
    fileName === ".." ||
    fileName.includes("\\") ||
    NodePath.basename(fileName) !== fileName
  ) {
    throw new Error(`Unsafe file name in .dsc Checksums-Sha256: ${fileName}`);
  }
}

export function verifyDscDirectory(dir: string): {
  readonly dscFileName: string;
  readonly files: ReadonlyArray<string>;
} {
  const dirEntries = NodeFS.readdirSync(dir);
  const dscFiles = dirEntries.filter((name) => name.endsWith(".dsc"));
  if (dscFiles.length !== 1) {
    throw new Error(`Expected exactly one .dsc file in ${dir}, found ${dscFiles.length}.`);
  }
  const dscFileName = dscFiles[0]!;
  const dscContent = NodeFS.readFileSync(NodePath.join(dir, dscFileName), "utf8");
  const checksums = parseDscSha256Checksums(dscContent);
  for (const entry of checksums) {
    assertSafeDscFileName(entry.fileName);
    const targetPath = NodePath.join(dir, entry.fileName);
    if (!NodeFS.existsSync(targetPath)) {
      throw new Error(`Missing source file listed in ${dscFileName}: ${entry.fileName}`);
    }
    const stat = NodeFS.statSync(targetPath);
    if (stat.size !== entry.size) {
      throw new Error(
        `Size mismatch for ${entry.fileName}: expected ${entry.size} bytes, got ${stat.size} bytes.`,
      );
    }
    const actualSha = sha256File(targetPath);
    if (actualSha !== entry.sha256) {
      throw new Error(
        `SHA-256 mismatch for ${entry.fileName}: expected ${entry.sha256}, got ${actualSha}.`,
      );
    }
  }
  return {
    dscFileName,
    files: [dscFileName, ...checksums.map((entry) => entry.fileName)],
  };
}

export function sanitizeReleaseAssetSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

export async function downloadAndVerifyArchive(
  archive: PinnedSourceArchive,
  outputDir: string,
  fetcher: typeof fetch = fetch,
): Promise<{ readonly fileName: string; readonly sha256: string }> {
  const response = await fetcher(archive.url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(`Failed to download ${archive.url}: HTTP ${response.status}`);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  const actualSha = NodeCrypto.createHash("sha256").update(bytes).digest("hex");
  if (actualSha !== archive.sha256) {
    throw new Error(
      `SHA-256 mismatch for ${archive.fileName} (${archive.url}): expected ${archive.sha256}, got ${actualSha}.`,
    );
  }
  const destPath = NodePath.join(outputDir, archive.fileName);
  NodeFS.writeFileSync(destPath, bytes);
  return { fileName: archive.fileName, sha256: actualSha };
}

const FETCH_ATTEMPTS = 3;
const FETCH_TIMEOUT_MS = 5 * 60_000;

// Launchpad's librarian returns occasional transient 5xx responses, so those and network errors retry.
async function fetchBytes(
  url: string,
  fetcher: typeof fetch,
  retryDelayMs: number,
): Promise<Buffer> {
  for (let attempt = 1; ; attempt += 1) {
    const result = await fetcher(url, {
      redirect: "follow",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
      .then(async (response) =>
        response.ok ? Buffer.from(await response.arrayBuffer()) : response.status,
      )
      .catch((error: unknown) => (error instanceof Error ? error : new Error(String(error))));
    if (Buffer.isBuffer(result)) {
      return result;
    }
    const reason = typeof result === "number" ? `HTTP ${result}` : result.message;
    if ((typeof result === "number" && result < 500) || attempt >= FETCH_ATTEMPTS) {
      throw new Error(`Failed to download ${url}: ${reason}`);
    }
    console.warn(`[license-sources] ${url}: ${reason}; retrying (${attempt}/${FETCH_ATTEMPTS}).`);
    await NodeTimersPromises.setTimeout(retryDelayMs * 2 ** (attempt - 1));
  }
}

export function launchpadSourceFileUrl(
  sourcePackage: string,
  sourceVersion: string,
  fileName: string,
): string {
  return `https://launchpad.net/ubuntu/+archive/primary/+sourcefiles/${[sourcePackage, sourceVersion, fileName].map(encodeURIComponent).join("/")}`;
}

/**
 * Downloads the exact source package version from Ubuntu's primary archive on Launchpad.
 * apt only serves the newest version of each pocket, but the shipped binary comes from the
 * runner image, which can lag behind a newer upload.
 */
export async function downloadUbuntuSourcePackage(
  sourcePackage: string,
  sourceVersion: string,
  dir: string,
  fetcher: typeof fetch = fetch,
  retryDelayMs = 2_000,
): Promise<void> {
  // Debian source file names omit the epoch.
  const dscFileName = `${sourcePackage}_${sourceVersion.replace(/^\d+:/, "")}.dsc`;
  const dscBytes = await fetchBytes(
    launchpadSourceFileUrl(sourcePackage, sourceVersion, dscFileName),
    fetcher,
    retryDelayMs,
  );
  const dsc = dscBytes.toString("utf8");
  const source = /^Source: (\S+)\r?$/m.exec(dsc)?.[1];
  const version = /^Version: (\S+)\r?$/m.exec(dsc)?.[1];
  if (source !== sourcePackage || version !== sourceVersion) {
    throw new Error(
      `${dscFileName} describes ${String(source)} ${String(version)}, expected ${sourcePackage} ${sourceVersion}.`,
    );
  }
  NodeFS.writeFileSync(NodePath.join(dir, dscFileName), dscBytes);
  for (const entry of parseDscSha256Checksums(dsc)) {
    assertSafeDscFileName(entry.fileName);
    const bytes = await fetchBytes(
      launchpadSourceFileUrl(sourcePackage, sourceVersion, entry.fileName),
      fetcher,
      retryDelayMs,
    );
    NodeFS.writeFileSync(NodePath.join(dir, entry.fileName), bytes);
  }
}

function execStdout(command: string, args: ReadonlyArray<string>, cwd?: string): string {
  return NodeChildProcess.execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function resolveUbuntuLibatomicSourcePackage(executablePath: string): {
  readonly sourcePackage: string;
  readonly sourceVersion: string;
} {
  const ldd = execStdout("ldd", [executablePath]);
  const libPath = /libatomic\.so\.1 => (\/\S+)/.exec(ldd)?.[1];
  if (!libPath) {
    throw new Error(`ldd did not resolve libatomic.so.1 for ${executablePath}.`);
  }
  const owner = execStdout("dpkg-query", ["-S", NodeFS.realpathSync(libPath)]);
  const [, qualifiedPkg] = /^(([^:\s]+)(?::[^:\s]+)?): /.exec(owner) ?? [];
  if (!qualifiedPkg) {
    throw new Error(`dpkg-query could not resolve owning package for ${libPath}.`);
  }
  const versions = execStdout("dpkg-query", [
    "-W",
    "-f=${source:Package} ${source:Version}",
    qualifiedPkg,
  ]).trim();
  const [sourcePackage, sourceVersion] = versions.split(" ");
  if (!sourcePackage || !sourceVersion) {
    throw new Error(`dpkg-query did not return source package/version for ${qualifiedPkg}.`);
  }
  return { sourcePackage, sourceVersion };
}

async function collectUbuntuLibatomicSource(
  executablePath: string,
  outputDir: string,
): Promise<{ readonly fileName: string; readonly sha256: string }> {
  const { sourcePackage, sourceVersion } = resolveUbuntuLibatomicSourcePackage(executablePath);
  const workDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-libatomic-src-"));
  try {
    await downloadUbuntuSourcePackage(sourcePackage, sourceVersion, workDir);
    const verified = verifyDscDirectory(workDir);
    const fileName = `source-libatomic-${sanitizeReleaseAssetSegment(sourcePackage)}_${sanitizeReleaseAssetSegment(sourceVersion)}.tar.gz`;
    const destPath = NodePath.join(outputDir, fileName);
    NodeChildProcess.execFileSync("tar", ["-czf", destPath, ...verified.files], {
      cwd: workDir,
      env: { ...process.env, GZIP: "-1" },
      stdio: "inherit",
    });
    return { fileName, sha256: sha256File(destPath) };
  } finally {
    NodeFS.rmSync(workDir, { recursive: true, force: true });
  }
}

async function runCli(argv: ReadonlyArray<string>): Promise<void> {
  let outputDir: string | undefined;
  let libatomicExecutable: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--output-dir") {
      outputDir = argv[i + 1];
      i += 1;
    } else if (arg === "--libatomic-exe") {
      libatomicExecutable = argv[i + 1];
      i += 1;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!outputDir) {
    throw new Error("Missing required --output-dir <dir> argument.");
  }
  const repoRoot = NodePath.resolve(NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)), "..");
  const resolvedOutputDir = NodePath.resolve(outputDir);
  NodeFS.mkdirSync(resolvedOutputDir, { recursive: true });

  const collected: Array<{ readonly fileName: string; readonly sha256: string }> = [];
  for (const archive of PINNED_LGPL_SOURCE_ARCHIVES) {
    verifyInstalledPackageVersion(repoRoot, archive);
    const result = await downloadAndVerifyArchive(archive, resolvedOutputDir);
    console.log(`[license-sources] verified ${result.fileName} (${result.sha256})`);
    collected.push(result);
  }
  if (libatomicExecutable) {
    const result = await collectUbuntuLibatomicSource(
      NodePath.resolve(libatomicExecutable),
      resolvedOutputDir,
    );
    console.log(`[license-sources] verified ${result.fileName} (${result.sha256})`);
    collected.push(result);
  }

  const checksumLines = collected.map((entry) => `${entry.sha256}  ${entry.fileName}`).join("\n");
  NodeFS.writeFileSync(
    NodePath.join(resolvedOutputDir, "source-SHA256SUMS.txt"),
    `${checksumLines}\n`,
    "utf8",
  );
}

if (import.meta.main) {
  runCli(process.argv.slice(2)).catch((error) => {
    console.error(`[license-sources] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
