// @effect-diagnostics nodeBuiltinImport:off - Signs test manifests with Node's Ed25519.
import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import {
  announcesNewerVersion,
  findManifestProblem,
  installerName,
  pointManifestAt,
} from "./syy3code-update-feed.ts";

const manifest = (version: string) => `version: ${version}
files:
  - url: syy3code-${version}-x64.exe
    sha512: bmVzdGVk
    size: 7
path: syy3code-${version}-x64.exe
sha512: aW5zdGFsbGVy
releaseDate: '2026-12-01T00:00:00.000Z'
`;

const RELEASE = "https://github.com/owner/repo/releases/download/v1.1.100/";
const INSTALLER_URL = `${RELEASE}syy3code-1.1.100-x64.exe`;

const point = (version: string, text = manifest(version), releaseUrl = RELEASE) =>
  pointManifestAt(text, `syy3code-${version}-x64.exe`, releaseUrl);

describe("installerName", () => {
  it.each([
    { file: "latest.yml", name: "syy3code-1.1.100-x64.exe" },
    { file: "nightly.yml", name: "syy3code-1.1.100-x64.exe" },
    { file: "rc.yml", name: "syy3code-1.1.100-x64.exe" },
    { file: "latest-linux.yml", name: "syy3code-x86_64.AppImage" },
    { file: "nightly-linux.yml", name: "syy3code-x86_64.AppImage" },
    { file: "rc-linux.yml", name: "syy3code-x86_64.AppImage" },
  ])("$file names $name", ({ file, name }) => {
    expect(installerName(file, "1.1.100")).toBe(name);
  });
});

describe("pointManifestAt", () => {
  it("points every installer reference at the version's GitHub Release", () => {
    expect(point("1.1.100")).toBe(
      manifest("1.1.100").replaceAll(" syy3code-1.1.100-x64.exe", ` ${INSTALLER_URL}`),
    );
    const crlf = manifest("1.1.100").replaceAll("\n", "\r\n");
    expect(point("1.1.100", crlf)).toBe(
      crlf.replaceAll(" syy3code-1.1.100-x64.exe", ` ${INSTALLER_URL}`),
    );
  });

  it("keeps the tag when the release folder lacks its final slash", () => {
    expect(point("1.1.100", manifest("1.1.100"), RELEASE.slice(0, -1))).toBe(point("1.1.100"));
  });

  it("refuses a manifest that names another installer", () => {
    expect(() => point("1.1.100", manifest("1.1.99"))).toThrow(
      "does not name syy3code-1.1.100-x64.exe",
    );
  });
});

describe("findManifestProblem", () => {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ed25519");
  const pointed = (version: string) => point(version);
  const signed = (text: string) => ({
    manifest: text,
    signature: NodeCrypto.sign(null, Buffer.from(text), privateKey).toString("base64"),
    installerSha512: "aW5zdGFsbGVy",
    installerUrl: INSTALLER_URL,
    version: "1.1.100",
    publicKeys: [publicKey.export({ type: "spki", format: "pem" }).toString()],
  });

  it("accepts the signed manifest of the release, with either line ending", () => {
    expect(findManifestProblem(signed(pointed("1.1.100")))).toBeNull();
    expect(findManifestProblem(signed(pointed("1.1.100").replaceAll("\n", "\r\n")))).toBeNull();
  });

  it.each([
    {
      name: "a signature apps would refuse",
      input: { ...signed(pointed("1.1.100")), manifest: pointed("1.1.101") },
      reason: "signature does not verify",
    },
    {
      name: "another version",
      input: signed(manifest("1.1.99")),
      reason: "does not announce 1.1.100",
    },
    {
      name: "an installer outside the release",
      input: signed(manifest("1.1.100")),
      reason: `does not point at ${INSTALLER_URL}`,
    },
    {
      name: "a file entry outside the release",
      input: signed(
        pointed("1.1.100").replace(`- url: ${INSTALLER_URL}`, "- url: syy3code-1.1.100-x64.exe"),
      ),
      reason: `does not point at ${INSTALLER_URL}`,
    },
    {
      name: "a different installer build",
      input: { ...signed(pointed("1.1.100")), installerSha512: "b3RoZXI=" },
      reason: "sha512",
    },
  ])("refuses $name", ({ input, reason }) => {
    expect(findManifestProblem(input)).toContain(reason);
  });
});

describe("the Linux manifest", () => {
  // electron-builder also records the size of the blockmap embedded in the AppImage.
  const linux = `version: 1.1.100
files:
  - url: syy3code-x86_64.AppImage
    sha512: bmVzdGVk
    size: 7
    blockMapSize: 3
path: syy3code-x86_64.AppImage
sha512: aW5zdGFsbGVy
releaseDate: '2026-12-01T00:00:00.000Z'
`;
  const appImageUrl = `${RELEASE}syy3code-x86_64.AppImage`;

  it("points at the AppImage in the version's Release and passes the check", () => {
    const pointed = pointManifestAt(linux, "syy3code-x86_64.AppImage", RELEASE);
    expect(pointed).toBe(linux.replaceAll(" syy3code-x86_64.AppImage", ` ${appImageUrl}`));
    const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ed25519");
    expect(
      findManifestProblem({
        manifest: pointed,
        signature: NodeCrypto.sign(null, Buffer.from(pointed), privateKey).toString("base64"),
        installerSha512: "aW5zdGFsbGVy",
        installerUrl: appImageUrl,
        version: "1.1.100",
        publicKeys: [publicKey.export({ type: "spki", format: "pem" }).toString()],
      }),
    ).toBeNull();
  });

  it("refuses a manifest that names the Windows installer", () => {
    expect(() => pointManifestAt(manifest("1.1.100"), "syy3code-x86_64.AppImage", RELEASE)).toThrow(
      "does not name syy3code-x86_64.AppImage",
    );
  });
});

describe("announcesNewerVersion", () => {
  it.each([
    { published: "1.1.101", version: "1.1.100", newer: true },
    { published: "1.10.0", version: "1.9.9", newer: true },
    { published: "1.1.100", version: "1.1.100", newer: false },
    { published: "1.1.99", version: "1.1.100", newer: false },
    { published: "1.1.100-rc.10", version: "1.1.100-rc.9", newer: true },
    { published: "1.1.100", version: "1.1.100-rc.10", newer: true },
    { published: "1.1.100-rc.10", version: "1.1.100", newer: false },
    { published: "1.1.101-rc.1", version: "1.1.100", newer: true },
    { published: "'1.2.0'", version: "1.1.100", newer: true },
    { published: "not-a-version", version: "1.1.100", newer: false },
  ])("$published against $version: $newer", ({ published, version, newer }) => {
    expect(announcesNewerVersion(manifest(published), version)).toBe(newer);
  });
});
