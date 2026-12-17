// @effect-diagnostics nodeBuiltinImport:off - Tests standalone Node release script.

import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  PINNED_LGPL_SOURCE_ARCHIVES,
  downloadAndVerifyArchive,
  downloadUbuntuSourcePackage,
  parseDscSha256Checksums,
  sanitizeReleaseAssetSegment,
  verifyDscDirectory,
  verifyInstalledPackageVersion,
} from "./collect-release-license-sources.ts";

const tempDirs: Array<string> = [];

function makeTempDir(prefix: string): string {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

describe("collect-release-license-sources", () => {
  it("parses and verifies Ubuntu .dsc Checksums-Sha256 entries and rejects tampering", () => {
    const dir = makeTempDir("t3-dsc-test-");
    const origBytes = Buffer.from("orig-source-tarball-content");
    const debianBytes = Buffer.from("debian-packaging-content");
    NodeFS.writeFileSync(NodePath.join(dir, "gcc-14_14.2.0.orig.tar.gz"), origBytes);
    NodeFS.writeFileSync(NodePath.join(dir, "gcc-14_14.2.0-4ubuntu2.debian.tar.xz"), debianBytes);

    const origSha = NodeCrypto.createHash("sha256").update(origBytes).digest("hex");
    const debianSha = NodeCrypto.createHash("sha256").update(debianBytes).digest("hex");
    const dscContent = [
      "Format: 3.0 (quilt)",
      "Source: gcc-14",
      "Checksums-Sha256:",
      ` ${origSha} ${origBytes.length} gcc-14_14.2.0.orig.tar.gz`,
      ` ${debianSha} ${debianBytes.length} gcc-14_14.2.0-4ubuntu2.debian.tar.xz`,
      "Files:",
      " 00000000000000000000000000000000 1 gcc-14_14.2.0.orig.tar.gz",
      "",
    ].join("\n");
    NodeFS.writeFileSync(NodePath.join(dir, "gcc-14_14.2.0-4ubuntu2.dsc"), dscContent, "utf8");

    expect(parseDscSha256Checksums(dscContent)).toEqual([
      { sha256: origSha, size: origBytes.length, fileName: "gcc-14_14.2.0.orig.tar.gz" },
      {
        sha256: debianSha,
        size: debianBytes.length,
        fileName: "gcc-14_14.2.0-4ubuntu2.debian.tar.xz",
      },
    ]);

    const verified = verifyDscDirectory(dir);
    expect(verified.dscFileName).toBe("gcc-14_14.2.0-4ubuntu2.dsc");
    expect(verified.files).toEqual([
      "gcc-14_14.2.0-4ubuntu2.dsc",
      "gcc-14_14.2.0.orig.tar.gz",
      "gcc-14_14.2.0-4ubuntu2.debian.tar.xz",
    ]);

    // Tampering with a byte of the same length must fail SHA-256 verification.
    NodeFS.writeFileSync(
      NodePath.join(dir, "gcc-14_14.2.0.orig.tar.gz"),
      Buffer.from("Xrig-source-tarball-content"),
    );
    expect(() => verifyDscDirectory(dir)).toThrow(/SHA-256 mismatch/);

    for (const unsafeName of [".", "..", "sub/file", "sub\\file"]) {
      const unsafeDir = makeTempDir("t3-dsc-unsafe-");
      NodeFS.writeFileSync(
        NodePath.join(unsafeDir, "x.dsc"),
        `Checksums-Sha256:\n ${origSha} 1 ${unsafeName}\n`,
        "utf8",
      );
      expect(() => verifyDscDirectory(unsafeDir)).toThrow(/Unsafe file name/);
    }
  });

  it("downloads the exact Ubuntu source version from Launchpad and rejects a mismatched .dsc", async () => {
    const version = "14.2.0-4ubuntu2~24.04.1";
    const origBytes = Buffer.from("orig-source-tarball-content");
    const debianBytes = Buffer.from("debian-packaging-content");
    const sha = (bytes: Buffer) => NodeCrypto.createHash("sha256").update(bytes).digest("hex");
    const dscFor = (dscVersion: string) =>
      Buffer.from(
        [
          "-----BEGIN PGP SIGNED MESSAGE-----",
          "Hash: SHA512",
          "",
          "Format: 3.0 (quilt)",
          "Source: gcc-14",
          `Version: ${dscVersion}`,
          "Checksums-Sha256:",
          ` ${sha(origBytes)} ${origBytes.length} gcc-14_14.2.0.orig.tar.gz`,
          ` ${sha(debianBytes)} ${debianBytes.length} gcc-14_${version}.debian.tar.xz`,
          "Files:",
          " 00000000000000000000000000000000 1 gcc-14_14.2.0.orig.tar.gz",
          "",
        ].join("\n"),
      );
    const base =
      "https://launchpad.net/ubuntu/+archive/primary/+sourcefiles/gcc-14/14.2.0-4ubuntu2~24.04.1";
    const requests: Array<string> = [];
    const fetcherFor = (dscBytes: Buffer, flakyUrl?: string) => {
      const files = new Map([
        [`${base}/gcc-14_14.2.0-4ubuntu2~24.04.1.dsc`, dscBytes],
        [`${base}/gcc-14_14.2.0.orig.tar.gz`, origBytes],
        [`${base}/gcc-14_14.2.0-4ubuntu2~24.04.1.debian.tar.xz`, debianBytes],
      ]);
      return (async (url: string | URL | Request) => {
        requests.push(String(url));
        if (String(url) === flakyUrl && requests.filter((r) => r === flakyUrl).length === 1) {
          return new Response(null, { status: 503 });
        }
        const bytes = files.get(String(url));
        return bytes
          ? new Response(new Uint8Array(bytes), { status: 200 })
          : new Response(null, { status: 404 });
      }) as typeof fetch;
    };

    const dir = makeTempDir("t3-launchpad-src-");
    const origUrl = `${base}/gcc-14_14.2.0.orig.tar.gz`;
    await downloadUbuntuSourcePackage(
      "gcc-14",
      version,
      dir,
      fetcherFor(dscFor(version), origUrl),
      0,
    );
    expect(requests.filter((url) => url === origUrl)).toHaveLength(2);
    expect(verifyDscDirectory(dir).files).toEqual([
      "gcc-14_14.2.0-4ubuntu2~24.04.1.dsc",
      "gcc-14_14.2.0.orig.tar.gz",
      "gcc-14_14.2.0-4ubuntu2~24.04.1.debian.tar.xz",
    ]);

    await expect(
      downloadUbuntuSourcePackage(
        "gcc-14",
        version,
        makeTempDir("t3-launchpad-src-"),
        fetcherFor(dscFor("14.2.0-4ubuntu2~24.04.2")),
        0,
      ),
    ).rejects.toThrow(/expected gcc-14 14\.2\.0-4ubuntu2~24\.04\.1/);
    await expect(
      downloadUbuntuSourcePackage(
        "gcc-14",
        "14.2.0-4ubuntu2~24.04.2",
        makeTempDir("t3-launchpad-src-"),
        fetcherFor(dscFor(version)),
        0,
      ),
    ).rejects.toThrow(/HTTP 404/);
    expect(requests.filter((url) => url.endsWith("~24.04.2.dsc"))).toHaveLength(1);
  });

  it("downloads and verifies pinned archives and rejects SHA-256 mismatches", async () => {
    const outDir = makeTempDir("t3-archive-dl-");
    const payload = Buffer.from("tarball-bytes");
    const expectedSha = NodeCrypto.createHash("sha256").update(payload).digest("hex");

    const archive = {
      id: "demo",
      version: "1.0.0",
      fileName: "source-demo-1.0.0.tar.gz",
      url: "https://example.invalid/demo.tar.gz",
      sha256: expectedSha,
    };

    const okFetcher = (async () => new Response(payload, { status: 200 })) as typeof fetch;
    const result = await downloadAndVerifyArchive(archive, outDir, okFetcher);
    expect(result).toEqual({ fileName: "source-demo-1.0.0.tar.gz", sha256: expectedSha });
    expect(NodeFS.readFileSync(NodePath.join(outDir, "source-demo-1.0.0.tar.gz"))).toEqual(payload);

    const badFetcher = (async () =>
      new Response(Buffer.from("corrupted-bytes"), { status: 200 })) as typeof fetch;
    await expect(
      downloadAndVerifyArchive({ ...archive, fileName: "source-bad.tar.gz" }, outDir, badFetcher),
    ).rejects.toThrow(/SHA-256 mismatch/);
    expect(NodeFS.existsSync(NodePath.join(outDir, "source-bad.tar.gz"))).toBe(false);
  });

  it("verifies pinned heic-to version matches the installed workspace package and sanitizes asset names", () => {
    const repoRoot = NodePath.resolve(
      NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
      "..",
    );
    for (const archive of PINNED_LGPL_SOURCE_ARCHIVES) {
      expect(() => verifyInstalledPackageVersion(repoRoot, archive)).not.toThrow();
    }
    expect(() =>
      verifyInstalledPackageVersion(repoRoot, {
        ...PINNED_LGPL_SOURCE_ARCHIVES[0]!,
        version: "9.9.9",
      }),
    ).toThrow(/Installed heic-to version/);
    expect(sanitizeReleaseAssetSegment("14.2.0-4ubuntu2~24.04")).toBe("14.2.0-4ubuntu2_24.04");
  });
});
