#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - The workflow runs this without installed packages.
// The manifest edits and checks of the Windows release workflow's update feed job, which runs this
// file without installing dependencies: import only Node built-ins and dependency-free modules.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import { APP_UPDATE_PUBLIC_KEYS } from "../packages/shared/src/appIdentity.ts";
import { compareSemverVersions, parseSemver } from "../packages/shared/src/semver.ts";
import { isSignedUpdateManifest } from "../packages/shared/src/updateSignature.ts";

const installerName = (version: string) => `syy3code-${version}-x64.exe`;

// A top-level scalar of electron-builder's manifest; nested keys are indented.
const manifestField = (manifest: string, key: "version" | "path" | "sha512") =>
  new RegExp(`^${key}:[ \\t]*(['"]?)([^'"\\r\\n]+)\\1[ \\t]*\\r?$`, "m").exec(manifest)?.[2];

const FILE_URL = /^([ \t]*- url:[ \t]*)(['"]?)([^'"\r\n]+)\2([ \t]*\r?)$/gm;
const fileUrls = (manifest: string) => [...manifest.matchAll(FILE_URL)].map((match) => match[3]);

/**
 * The manifest electron-builder wrote for `version`, with its installer references (each file's
 * `url` and the top-level `path`) pointing into `releaseUrl`, the version's GitHub Release
 * download folder. The feed holds no installers, so a relative reference would not resolve.
 */
export function pointManifestAt(manifest: string, version: string, releaseUrl: string): string {
  const name = installerName(version);
  // Without the final slash, URL resolution would replace the tag instead of adding to it.
  const installerUrl = new URL(name, releaseUrl.endsWith("/") ? releaseUrl : `${releaseUrl}/`).href;
  if (manifestField(manifest, "path") !== name || !fileUrls(manifest).includes(name)) {
    throw new Error(`The manifest does not name ${name}.`);
  }
  return manifest
    .replace(FILE_URL, (line, prefix: string, _quote, url: string, end: string) =>
      url === name ? `${prefix}${installerUrl}${end}` : line,
    )
    .replace(/^(path:[ \t]*)(['"]?)([^'"\r\n]+)\2([ \t]*\r?)$/m, `$1${installerUrl}$4`);
}

/** Why the signed manifest must not be published for `version`, or `null` when it may be. */
export function findManifestProblem(input: {
  readonly manifest: string;
  readonly signature: string;
  readonly installerSha512: string;
  readonly installerUrl: string;
  readonly version: string;
  readonly publicKeys: ReadonlyArray<string>;
}): string | null {
  const { manifest, version, installerUrl } = input;
  if (!isSignedUpdateManifest(manifest, input.signature, input.publicKeys)) {
    return "The signature does not verify with the public keys apps embed. Check the UPDATE_SIGNING_KEY secret against APP_UPDATE_PUBLIC_KEYS.";
  }
  if (manifestField(manifest, "version") !== version) {
    return `The manifest does not announce ${version}.`;
  }
  const urls = fileUrls(manifest);
  if (
    manifestField(manifest, "path") !== installerUrl ||
    urls.length === 0 ||
    urls.some((url) => url !== installerUrl)
  ) {
    return `The manifest does not point at ${installerUrl}.`;
  }
  if (manifestField(manifest, "sha512") !== input.installerSha512) {
    return `The manifest sha512 does not match ${installerName(version)}.`;
  }
  return null;
}

/**
 * Whether the published manifest announces a version newer than `version`, so publishing would
 * move apps backwards. A manifest without a readable version counts as older: replacing it is
 * a repair.
 */
export function announcesNewerVersion(manifest: string, version: string): boolean {
  const published = manifestField(manifest, "version");
  return (
    published !== undefined &&
    parseSemver(published) !== null &&
    compareSemverVersions(published, version) > 0
  );
}

const read = (path: string) => NodeFS.readFileSync(path, "utf8");

function run(args: ReadonlyArray<string>): void {
  const [command, ...rest] = args;
  if (command === "point" && rest.length === 3) {
    const [manifest, version, releaseUrl] = rest as [string, string, string];
    NodeFS.writeFileSync(manifest, pointManifestAt(read(manifest), version, releaseUrl));
    return;
  }
  if (command === "check" && rest.length === 5) {
    const [manifest, signature, installer, version, installerUrl] = rest as [
      string,
      string,
      string,
      string,
      string,
    ];
    const problem = findManifestProblem({
      manifest: read(manifest),
      signature: read(signature),
      installerSha512: NodeCrypto.createHash("sha512")
        .update(NodeFS.readFileSync(installer))
        .digest("base64"),
      installerUrl,
      version,
      publicKeys: APP_UPDATE_PUBLIC_KEYS,
    });
    if (problem !== null) throw new Error(problem);
    return;
  }
  if (command === "is-newer" && rest.length === 2) {
    const [manifest, version] = rest as [string, string];
    process.stdout.write(`${announcesNewerVersion(read(manifest), version)}\n`);
    return;
  }
  throw new Error(
    "Usage: point <yml> <version> <release-url> | check <yml> <sig> <exe> <version> <installer-url> | is-newer <yml> <version>",
  );
}

if (import.meta.main) {
  run(process.argv.slice(2));
}
