/**
 * Identity of this personal build (syy3code). Anything two installed apps could share must come
 * from here and differ from T3 Code and M3 Code, so all three install side by side.
 */
export const APP_NAME = "syy3code";
export const APP_ID = "com.syyisan.syy3code";
export const APP_URL_SCHEME = "syy3code";
export const APP_DEV_URL_SCHEME = "syy3code-dev";
/** The default data home under the user's home directory; `T3CODE_HOME` overrides it. */
export const APP_HOME_DIR_NAME = ".syy3code";
/** T3 Code and M3 Code both keep their data here. */
export const UPSTREAM_HOME_DIR_NAME = ".t3";
/** Homes owned by upstream builds that syy3code uninstalls must never delete. */
export const FORBIDDEN_SHARED_HOME_DIR_NAMES = [UPSTREAM_HOME_DIR_NAME, ".m3"] as const;
/** The desktop's bundled CLI is installed under this name, leaving any `t3` command alone. */
export const APP_CLI_COMMAND = "syy3code";
export const APP_CLI_SHIM_MARKER = `Written by ${APP_NAME}: runs the desktop app's bundled CLI.`;
/** Background boot service identifiers for systemd, launchd, and Windows Task Scheduler. */
export const APP_SERVICE_NAME = `${APP_NAME}`;
export const APP_SERVICE_LAUNCHD_LABEL = `${APP_ID}.service`;
/** Electron profile folders under the OS app-data directory. */
export const APP_PROFILE_NAME = "syy3code-v2";
export const APP_DEV_PROFILE_NAME = "syy3code-dev";
export const APP_PROFILE_NAMES = [APP_PROFILE_NAME, APP_DEV_PROFILE_NAME, APP_NAME] as const;
export const APP_DISPLAY_NAMES = [
  APP_NAME,
  `${APP_NAME} (Beta)`,
  `${APP_NAME} (Nightly)`,
  `${APP_NAME} (Dev)`,
] as const;
/** Upstream T3 Code and M3 Code Electron profile folders imported on first launch. */
export const UPSTREAM_PROFILE_NAMES = [
  "t3code-v2",
  "M3 Code",
  "M3 Code (Beta)",
  "M3 Code (Nightly)",
  "M3 Code (Alpha)",
  "T3 Code (Alpha)",
  "t3code",
] as const;

/**
 * Where final releases and rc builds publish signed update manifests: the assets of the fixed
 * `update-feed` GitHub Release. The manifests point at each version's own Release for the
 * installer. Installed apps keep this URL forever. While unset the desktop is packaged without an
 * update feed. Never point it at T3 Code or M3 Code releases.
 */
export const APP_UPDATE_FEED_URL: string | undefined =
  "https://github.com/syyisan/syy3-code/releases/download/update-feed/";

/**
 * Ed25519 public keys for the feed manifests. The release workflow signs them with
 * the `UPDATE_SIGNING_KEY` secret. Installed apps trust only the keys they shipped with, so
 * replace a key as docs/operations/syy3code-release.md describes.
 */
export const APP_UPDATE_PUBLIC_KEYS: ReadonlyArray<string> = [
  `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAIG5WLjIBXu2ftEDcFGNM2ClJArAcSmcTWgUD2ERsjwo=
-----END PUBLIC KEY-----
`,
];

/** A web page listing releases. The update feed lists nothing, so there is none yet. */
export const APP_RELEASES_URL: string | undefined = undefined;
