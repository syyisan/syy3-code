// The format of the update feed's `deprecations.json`, read by the desktop app and written by the
// `Deprecate release` workflow. That workflow runs this file without installing dependencies:
// import only dependency-free modules.

import { isFinalReleaseVersion, isReleaseCandidateVersion } from "./semver.ts";

export const DEPRECATION_LIST_FILE = "deprecations.json";
export const DEPRECATION_LIST_SIGNATURE_FILE = `${DEPRECATION_LIST_FILE}.sig`;
export const DEPRECATION_LIST_MAX_BYTES = 64 * 1024;
// The same key signs the feed manifests, and JSON is valid YAML, so each file says what it is.
export const DEPRECATION_LIST_KIND = "syy3code-deprecations";

export type DeprecationSeverity = "critical" | "warning";

export interface DeprecatedRelease {
  readonly version: string;
  readonly severity: DeprecationSeverity;
  /** Written by the release owner for users. */
  readonly reason: string;
  readonly fixedIn?: string;
  /** `YYYY-MM-DD`, for the record only. */
  readonly deprecatedAt?: string;
}

export interface DeprecationList {
  readonly kind: typeof DEPRECATION_LIST_KIND;
  readonly schemaVersion: 1;
  readonly deprecated: ReadonlyArray<DeprecatedRelease>;
  /** Older apps read only `deprecated` and reject that array if it contains an rc. */
  readonly deprecatedReleaseCandidates?: ReadonlyArray<DeprecatedRelease>;
}

export const withoutVersionPrefix = (version: string) => version.trim().replace(/^v/, "");

export const deprecatedReleases = (list: DeprecationList): ReadonlyArray<DeprecatedRelease> => [
  ...list.deprecated,
  ...(list.deprecatedReleaseCandidates ?? []),
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseRelease(value: unknown, releaseCandidate: boolean): DeprecatedRelease | null {
  if (!isRecord(value)) return null;
  const { version, severity, reason, fixedIn, deprecatedAt } = value;
  if (typeof version !== "string" || typeof reason !== "string" || reason.trim() === "") {
    return null;
  }
  if (severity !== "critical" && severity !== "warning") return null;
  if (fixedIn !== undefined && typeof fixedIn !== "string") return null;
  if (deprecatedAt !== undefined && typeof deprecatedAt !== "string") return null;
  const release = withoutVersionPrefix(version);
  const fix = fixedIn === undefined ? undefined : withoutVersionPrefix(fixedIn);
  const validVersion = releaseCandidate ? isReleaseCandidateVersion : isFinalReleaseVersion;
  if (
    !validVersion(release) ||
    (fix !== undefined && !isFinalReleaseVersion(fix) && !validVersion(fix))
  ) {
    return null;
  }
  return {
    version: release,
    severity,
    reason,
    ...(fix === undefined ? {} : { fixedIn: fix }),
    ...(deprecatedAt === undefined ? {} : { deprecatedAt }),
  };
}

function parseReleases(value: unknown, releaseCandidate: boolean) {
  if (!Array.isArray(value)) return null;
  const releases: DeprecatedRelease[] = [];
  for (const entry of value) {
    const release = parseRelease(entry, releaseCandidate);
    if (release === null) return null;
    releases.push(release);
  }
  return releases;
}

/**
 * The list in `text`, or `null` for anything else, including a format this version does not know.
 * One bad entry rejects the whole list. Verify the signature before trusting the result.
 */
export function parseDeprecationList(text: string): DeprecationList | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.kind !== DEPRECATION_LIST_KIND || value.schemaVersion !== 1) {
    return null;
  }
  const deprecated = parseReleases(value.deprecated, false);
  if (deprecated === null) return null;
  const list = { kind: DEPRECATION_LIST_KIND, schemaVersion: 1, deprecated } as const;
  if (value.deprecatedReleaseCandidates === undefined) return list;
  const candidates = parseReleases(value.deprecatedReleaseCandidates, true);
  return candidates === null ? null : { ...list, deprecatedReleaseCandidates: candidates };
}

/** The entry for exactly this version; there are no ranges. */
export const findDeprecatedRelease = (
  releases: ReadonlyArray<DeprecatedRelease>,
  version: string,
) => releases.find((release) => release.version === withoutVersionPrefix(version));
