// @effect-diagnostics nodeBuiltinImport:off - Signs test manifests with Node's Ed25519.
import * as NodeCrypto from "node:crypto";

import { describe, expect, it } from "vite-plus/test";

import {
  announcesNewerVersion,
  findManifestProblem,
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

describe("pointManifestAt", () => {
  it("points every installer reference at the version's GitHub Release", () => {
    expect(pointManifestAt(manifest("1.1.100"), "1.1.100", RELEASE)).toBe(
      manifest("1.1.100").replaceAll(" syy3code-1.1.100-x64.exe", ` ${INSTALLER_URL}`),
    );
    const crlf = manifest("1.1.100").replaceAll("\n", "\r\n");
    expect(pointManifestAt(crlf, "1.1.100", RELEASE)).toBe(
      crlf.replaceAll(" syy3code-1.1.100-x64.exe", ` ${INSTALLER_URL}`),
    );
  });

  it("keeps the tag when the release folder lacks its final slash", () => {
    expect(pointManifestAt(manifest("1.1.100"), "1.1.100", RELEASE.slice(0, -1))).toBe(
      pointManifestAt(manifest("1.1.100"), "1.1.100", RELEASE),
    );
  });

  it("refuses a manifest that names another installer", () => {
    expect(() => pointManifestAt(manifest("1.1.99"), "1.1.100", RELEASE)).toThrow(
      "does not name syy3code-1.1.100-x64.exe",
    );
  });
});

describe("findManifestProblem", () => {
  const { privateKey, publicKey } = NodeCrypto.generateKeyPairSync("ed25519");
  const pointed = (version: string) => pointManifestAt(manifest(version), version, RELEASE);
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
