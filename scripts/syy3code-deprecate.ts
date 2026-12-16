#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off - The workflow runs this without installed packages.
// What the `Deprecate release` workflow changes: the signed list on the update feed and the GitHub
// Release. The workflow runs this file without installing dependencies: import only Node built-ins
// and dependency-free modules.
import * as NodeFS from "node:fs";

import { APP_UPDATE_PUBLIC_KEYS } from "../packages/shared/src/appIdentity.ts";
import {
  DEPRECATION_LIST_KIND,
  DEPRECATION_LIST_MAX_BYTES,
  deprecatedReleases,
  parseDeprecationList,
  withoutVersionPrefix,
  type DeprecatedRelease,
  type DeprecationList,
  type DeprecationSeverity,
} from "../packages/shared/src/deprecationList.ts";
import {
  compareSemverVersions,
  isFinalReleaseVersion,
  isReleaseCandidateVersion,
} from "../packages/shared/src/semver.ts";
import { isSignedUpdateManifest } from "../packages/shared/src/updateSignature.ts";

const REASON_MAX_LENGTH = 500;
const TITLE_PREFIX = "[非推奨] ";
const NOTE_START = "<!-- syy3code-deprecated -->";
const NOTE_END = "<!-- /syy3code-deprecated -->";
// The warning and the blank line after it, however GitHub stored the line endings.
const NOTE_BLOCK = new RegExp(`${NOTE_START}[\\s\\S]*?${NOTE_END}(?:\\r?\\n){0,2}`, "g");
const SEVERITY_LABELS: Record<DeprecationSeverity, string> = {
  critical: "critical（重大）",
  warning: "warning（注意）",
};

export type DeprecationRequest =
  | {
      readonly action: "deprecate";
      readonly version: string;
      readonly severity: DeprecationSeverity;
      readonly reason: string;
      readonly fixedIn?: string;
    }
  | { readonly action: "undeprecate"; readonly version: string };

/** The workflow's inputs, from the environment. Throws on anything the list must not hold. */
export function parseDeprecationRequest(
  inputs: Readonly<Record<string, string | undefined>>,
): DeprecationRequest {
  const parseVersion = (name: string, value: string, allowReleaseCandidate: boolean) => {
    const version = withoutVersionPrefix(value);
    if (
      !isFinalReleaseVersion(version) &&
      !(allowReleaseCandidate && isReleaseCandidateVersion(version))
    ) {
      const expected = allowReleaseCandidate
        ? "a final release or release candidate"
        : "a final release";
      throw new Error(`${name} must be ${expected}, not '${value}'.`);
    }
    return version;
  };
  const version = parseVersion("version", inputs.VERSION ?? "", true);
  const action = inputs.ACTION;
  // Undeprecating needs the version only; the other inputs keep their form defaults.
  if (action === "undeprecate") return { action, version };
  if (action !== "deprecate") throw new Error("action must be deprecate or undeprecate.");
  const severity = inputs.SEVERITY;
  if (severity !== "critical" && severity !== "warning") {
    throw new Error("severity must be critical or warning.");
  }
  const reason = (inputs.REASON ?? "").trim();
  if (reason === "") throw new Error("reason is required to deprecate a release.");
  if (reason.length > REASON_MAX_LENGTH) {
    throw new Error(`reason must be at most ${REASON_MAX_LENGTH} characters.`);
  }
  // One line of text: line breaks would break the release note, and a comment its markers.
  if (/\p{Cc}/u.test(reason) || reason.includes("<!--") || reason.includes("-->")) {
    throw new Error("reason must be one line without HTML comments.");
  }
  const fixedInput = (inputs.FIXED_IN ?? "").trim();
  if (fixedInput === "") return { action, version, severity, reason };
  const fixedIn = parseVersion("fixed_in", fixedInput, isReleaseCandidateVersion(version));
  if (compareSemverVersions(fixedIn, version) <= 0) {
    throw new Error(`fixed_in (${fixedIn}) must be newer than ${version}.`);
  }
  return { action, version, severity, reason, fixedIn };
}

/** Throws unless `json` is a list signed by one of `publicKeys` in a format apps accept. */
export function readSignedDeprecationList(
  json: string,
  signature: string,
  publicKeys: ReadonlyArray<string>,
): DeprecationList {
  if (!isSignedUpdateManifest(json, signature, publicKeys)) {
    throw new Error(
      "The signature of deprecations.json does not verify with the public keys apps embed.",
    );
  }
  const list = parseDeprecationList(json);
  if (list === null) throw new Error("deprecations.json is not a deprecation list apps accept.");
  return list;
}

/**
 * The next `deprecations.json`. `current` is the published file with its signature, or `null` while
 * the feed has none; it is only edited once verified. Repeating a request changes nothing.
 */
export function editDeprecationList(input: {
  readonly current: { readonly json: string; readonly signature: string } | null;
  readonly request: DeprecationRequest;
  /** `YYYY-MM-DD` */
  readonly date: string;
  readonly publicKeys: ReadonlyArray<string>;
}): string {
  const { current, request, date } = input;
  const releases =
    current === null
      ? []
      : deprecatedReleases(
          readSignedDeprecationList(current.json, current.signature, input.publicKeys),
        );
  const others = releases.filter((release) => release.version !== request.version);
  const previous = releases.find((release) => release.version === request.version);
  const added: DeprecatedRelease[] =
    request.action === "undeprecate"
      ? []
      : [
          {
            version: request.version,
            severity: request.severity,
            reason: request.reason,
            ...(request.fixedIn === undefined ? {} : { fixedIn: request.fixedIn }),
            // The day it was first withdrawn, kept when its entry is updated.
            deprecatedAt: previous?.deprecatedAt ?? date,
          },
        ];
  const sorted = [...others, ...added].sort((left, right) =>
    compareSemverVersions(left.version, right.version),
  );
  const candidates = sorted.filter(({ version }) => isReleaseCandidateVersion(version));
  const list: DeprecationList = {
    kind: DEPRECATION_LIST_KIND,
    schemaVersion: 1,
    deprecated: sorted.filter(({ version }) => isFinalReleaseVersion(version)),
    ...(candidates.length > 0 ? { deprecatedReleaseCandidates: candidates } : {}),
  };
  const json = `${JSON.stringify(list, null, 2)}\n`;
  if (Buffer.byteLength(json) > DEPRECATION_LIST_MAX_BYTES) {
    throw new Error(`The list would exceed the ${DEPRECATION_LIST_MAX_BYTES} bytes apps read.`);
  }
  return json;
}

function renderReleaseWarning(release: DeprecatedRelease, repository: string): string {
  const fix =
    release.fixedIn === undefined
      ? "まだありません"
      : `[${release.fixedIn}](https://github.com/${repository}/releases/tag/v${release.fixedIn})`;
  return [
    NOTE_START,
    "> [!CAUTION]",
    `> **このリリースは非推奨です。** 危険度: ${SEVERITY_LABELS[release.severity]}`,
    ">",
    `> 理由: ${release.reason}`,
    ">",
    `> 修正版: ${fix}`,
    ">",
    `> 非推奨にした日: ${release.deprecatedAt ?? "不明"}`,
    NOTE_END,
  ].join("\n");
}

/**
 * The GitHub Release's title and notes, marked with `release`'s warning, or without any mark for
 * `null`. Marking twice leaves one mark, and unmarking restores what was there before.
 */
export function markRelease(
  current: { readonly title: string; readonly notes: string },
  release: DeprecatedRelease | null,
  repository: string,
): { readonly title: string; readonly notes: string } {
  let title = current.title;
  while (title.startsWith(TITLE_PREFIX)) title = title.slice(TITLE_PREFIX.length);
  const notes = current.notes.replace(NOTE_BLOCK, "");
  return release === null
    ? { title, notes }
    : {
        title: `${TITLE_PREFIX}${title}`,
        notes: `${renderReleaseWarning(release, repository)}\n\n${notes}`,
      };
}

const read = (path: string) => NodeFS.readFileSync(path, "utf8");

/** The entry the signed list now holds for `version`; `null` once it is off the list. */
function listedRelease(jsonPath: string, signaturePath: string, version: string) {
  const list = readSignedDeprecationList(
    read(jsonPath),
    read(signaturePath),
    APP_UPDATE_PUBLIC_KEYS,
  );
  return deprecatedReleases(list).find((release) => release.version === version) ?? null;
}

function run(args: ReadonlyArray<string>): void {
  const [command, ...rest] = args;
  const request = () => parseDeprecationRequest(process.env);
  // Prints the checked version as a step output.
  if (command === "validate" && rest.length === 0) {
    process.stdout.write(`version=${request().version}\n`);
    return;
  }
  // Writes the next list. Without the current files, starts from an empty one.
  if (command === "edit" && (rest.length === 2 || rest.length === 4)) {
    const [out, date, json, signature] = rest as [string, string, string?, string?];
    NodeFS.writeFileSync(
      out,
      editDeprecationList({
        current:
          json === undefined || signature === undefined
            ? null
            : { json: read(json), signature: read(signature) },
        request: request(),
        date,
        publicKeys: APP_UPDATE_PUBLIC_KEYS,
      }),
    );
    return;
  }
  // With the verification the apps run.
  if (command === "check" && rest.length === 2) {
    const [json, signature] = rest as [string, string];
    readSignedDeprecationList(read(json), read(signature), APP_UPDATE_PUBLIC_KEYS);
    return;
  }
  // Reads `gh release view --json name,body`, writes the new notes, and prints the new title.
  if (command === "release" && rest.length === 5) {
    const [version, json, signature, view, out] = rest as [string, string, string, string, string];
    const { name, body } = JSON.parse(read(view)) as { name: string; body: string };
    const marked = markRelease(
      { title: name, notes: body },
      listedRelease(json, signature, version),
      process.env.GITHUB_REPOSITORY ?? "syyisan/syy3-code",
    );
    NodeFS.writeFileSync(out, marked.notes);
    process.stdout.write(`${marked.title}\n`);
    return;
  }
  throw new Error(
    "Usage: validate | edit <out> <date> [<json> <sig>] | check <json> <sig> | release <version> <json> <sig> <view.json> <notes-out>",
  );
}

if (import.meta.main) {
  run(process.argv.slice(2));
}
