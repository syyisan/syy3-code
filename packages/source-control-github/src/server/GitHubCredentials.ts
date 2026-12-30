import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as HostProcess from "@t3tools/shared/HostProcess";

import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import {
  hostAccountRuleFor,
  readSourceControlHostSettings,
} from "@t3tools/source-control-core/shared/definition";
import {
  requireSettingsSecretLiteral,
  type ServerSettings,
  type SettingsSecretUnresolvedError,
} from "@t3tools/contracts";

import * as GitHubClient from "../shared/definition.ts";
import { makeGhProcess } from "./gitHubCliProcess.ts";

/**
 * Every gh run on the server shares this. A burst of them (a status poll across many checkouts)
 * otherwise starts enough at once to trip GitHub's secondary rate limit.
 */
export const GH_PROCESS_CONCURRENCY = { key: "gh", limit: 4 } as const;

const TOKEN_TTL = Duration.minutes(5);
const MISSING_TTL = Duration.seconds(10);

export const GitHubCredentialSource = Schema.Literals(["settings", "app", "env", "gh"]);
export type GitHubCredentialSource = typeof GitHubCredentialSource.Type;

export interface GitHubCredential {
  readonly host: string;
  readonly token: Redacted.Redacted<string>;
  readonly source: GitHubCredentialSource;
  readonly fingerprint: string;
}

export class GitHubCliMissingError extends Schema.TaggedError<GitHubCliMissingError>()(
  "GitHubCliMissingError",
  { host: Schema.String },
) {
  override get message(): string {
    const variables = isGitHubDotCom(this.host) ? "GH_TOKEN" : "GH_ENTERPRISE_TOKEN and GH_HOST";
    return `No GitHub credential for ${this.host}: set ${variables}, or install the GitHub CLI and run \`gh auth login --hostname ${this.host}\`.`;
  }

  get userFacingDetail(): string {
    return this.message;
  }
}

export class GitHubNotSignedInError extends Schema.TaggedError<GitHubNotSignedInError>()(
  "GitHubNotSignedInError",
  { host: Schema.String, account: Schema.optional(Schema.String) },
) {
  override get message(): string {
    return this.account === undefined
      ? `No GitHub credential for ${this.host}: run \`gh auth login --hostname ${this.host}\`.`
      : `No GitHub credential for ${this.account} on ${this.host}: run \`gh auth login --hostname ${this.host}\` for that account or pick another in Settings → Source control & issues.`;
  }

  get userFacingDetail(): string {
    return this.message;
  }
}

export class GitHubHostDisabledError extends Schema.TaggedError<GitHubHostDisabledError>()(
  "GitHubHostDisabledError",
  { host: Schema.String },
) {
  override get message(): string {
    return `GitHub host ${this.host} is turned off in Settings → Source control & issues.`;
  }

  get userFacingDetail(): string {
    return this.message;
  }
}

export class GitHubCliFailedError extends Schema.TaggedError<GitHubCliFailedError>()(
  "GitHubCliFailedError",
  { host: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The GitHub CLI could not hand over a credential for ${this.host}. Check \`gh auth status\` on the server.`;
  }
}

export class GitHubCliOutdatedError extends Schema.TaggedError<GitHubCliOutdatedError>()(
  "GitHubCliOutdatedError",
  { host: Schema.String },
) {
  override get message(): string {
    return `The GitHub CLI on the server is too old to retrieve a credential for ${this.host}. Update \`gh\` to 2.40.0 or newer and try again.`;
  }
}

/** Without Settings nobody knows whether an account was chosen, so none is picked in its place. */
export class GitHubAccountChoiceUnreadableError extends Schema.TaggedError<GitHubAccountChoiceUnreadableError>()(
  "GitHubAccountChoiceUnreadableError",
  { host: Schema.String, repository: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not read which account Settings choose for ${this.repository} on ${this.host}.`;
  }
}

export class GitHubCliTimeoutError extends Schema.TaggedError<GitHubCliTimeoutError>()(
  "GitHubCliTimeoutError",
  { host: Schema.String, timeoutMs: Schema.Number, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The GitHub CLI did not hand over a credential for ${this.host} within ${this.timeoutMs / 1000} seconds. The server may be overloaded; try again.`;
  }
}

export type GitHubCredentialUnavailableError =
  | GitHubCliMissingError
  | GitHubNotSignedInError
  | GitHubHostDisabledError
  | GitHubCliFailedError
  | GitHubCliOutdatedError
  | GitHubCliTimeoutError
  | GitHubAccountChoiceUnreadableError
  | SettingsSecretUnresolvedError;

export class GitHubCredentials extends Context.Service<
  GitHubCredentials,
  {
    /**
     * The token for `host`. A login chosen in Settings for `repository` (`owner/name`, or just an
     * owner) is the only one it is read as: this fails rather than answer with another login, a
     * saved token or an environment variable. Without a rule it is the host's own credential.
     */
    readonly get: (
      host: string,
      repository?: string | null,
      account?: string,
    ) => Effect.Effect<GitHubCredential, GitHubCredentialUnavailableError>;
    /** The token saved in Settings for `host`, which outranks every other source. */
    readonly saved: (
      host: string,
    ) => Effect.Effect<
      Option.Option<GitHubCredential>,
      GitHubHostDisabledError | GitHubNotSignedInError | SettingsSecretUnresolvedError
    >;
    /** The login Settings choose for `repository` on `host`, without asking `gh` for its token. */
    readonly chosenAccount: (
      host: string,
      repository: string,
    ) => Effect.Effect<Option.Option<string>, GitHubAccountChoiceUnreadableError>;
    readonly fingerprint: (host: string, token: string) => Effect.Effect<string>;
    readonly invalidate: (host: string) => Effect.Effect<void>;
  }
>()("@t3tools/source-control-github/server/GitHubCredentials") {}

const HOSTNAME =
  /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::\d{1,5})?$/;

/** API URLs are built from the host text, so anything but a bare hostname could redirect a token. */
export function isGitHubHost(host: string): boolean {
  return HOSTNAME.test(host);
}

function isGitHubDotCom(host: string): boolean {
  return host === "github.com" || host.endsWith(".ghe.com");
}

/** Restrict GH_ENTERPRISE_TOKEN to GH_HOST to prevent remote URLs from leaking it. */
export function environmentToken(
  host: string,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  if (!isGitHubHost(host)) return null;
  const names = isGitHubDotCom(host)
    ? ["GH_TOKEN", "GITHUB_TOKEN"]
    : env.GH_HOST?.trim().toLowerCase() === host
      ? ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"]
      : [];
  for (const name of names) {
    const value = env[name]?.trim();
    if (value) return value;
  }
  return null;
}

/** @public */
export const make = Effect.gen(function* () {
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const process = yield* makeGhProcess;
  const crypto = yield* Digest.Digest;
  const environment = yield* HostProcess.Environment;
  const workingDirectory = yield* HostProcess.WorkingDirectory;

  const fingerprintOf = (host: string, token: string) =>
    crypto.digest(Digest.sha256, new TextEncoder().encode(token)).pipe(
      Effect.map((digest) => `${host}:${Hex.encode(digest)}`),
      Effect.orDie,
    );

  const fromGh = (host: string, account: string | undefined, chosen = false) =>
    process
      .run({
        operation: "GitHubCredentials.get",
        command: "gh",
        args: [
          "auth",
          "token",
          "--hostname",
          host,
          ...(account === undefined ? [] : ["--user", account]),
        ],
        cwd: workingDirectory,
        // Never let gh print the token into a debug log. gh answers any host but github.com with
        // the enterprise variables, which would undo the GH_HOST restriction above.
        env: {
          GH_DEBUG: "",
          GH_PROMPT_DISABLED: "1",
          GH_ENTERPRISE_TOKEN: "",
          GITHUB_ENTERPRISE_TOKEN: "",
          // A chosen login is read from gh's own store, never from the server's environment.
          ...(chosen ? { GH_TOKEN: "", GITHUB_TOKEN: "" } : {}),
        },
        timeoutMs: 10_000,
        concurrency: GH_PROCESS_CONCURRENCY,
        allowNonZeroExit: true,
      })
      .pipe(
        Effect.mapError((error) =>
          error._tag === "VcsProcessSpawnError" &&
          error.cause instanceof PlatformError.PlatformError &&
          error.cause.reason._tag === "NotFound"
            ? new GitHubCliMissingError({ host })
            : error._tag === "VcsProcessTimeoutError"
              ? new GitHubCliTimeoutError({ host, timeoutMs: error.timeoutMs, cause: error })
              : new GitHubCliFailedError({ host, cause: error }),
        ),
        Effect.flatMap(
          (output): Effect.Effect<string, GitHubCliOutdatedError | GitHubNotSignedInError> => {
            const token = output.stdout.trim();
            if (output.exitCode === 0 && token !== "") return Effect.succeed(token);
            // gh before 2.17 has no `auth token`, and before 2.40 no `--user`; its parser rejects the flag.
            if (output.exitCode !== 0 && output.stderr.includes("unknown flag: --")) {
              return Effect.fail(new GitHubCliOutdatedError({ host }));
            }
            // gh exits non-zero with "no oauth token" when it has no login for the host.
            return Effect.fail(
              new GitHubNotSignedInError({ host, ...(account === undefined ? {} : { account }) }),
            );
          },
        ),
      );

  const readSettings = (settings: ServerSettings) =>
    readSourceControlHostSettings(
      GitHubClient.settings,
      settings.sourceControlHosts[GitHubClient.definition.kind],
    );

  // A host can be named like an inherited property, such as `constructor`.
  const ownEntry = <T>(entries: Readonly<Record<string, T>>, host: string): T | undefined =>
    Object.hasOwn(entries, host) ? entries[host] : undefined;

  const repositorySettings = SourceControlHost.RepositorySettingsSnapshot.pipe(
    Effect.flatMap((snapshot) =>
      snapshot === null ? sourceControlHost.settings.get : Effect.fromResult(snapshot),
    ),
  );

  const hostChoice = (host: string) =>
    repositorySettings.pipe(
      Effect.map((settings) => ownEntry(readSettings(settings).hosts, host)),
      Effect.orElseSucceed(() => undefined),
    );

  const chosenAccount: GitHubCredentials["Service"]["chosenAccount"] = (rawHost, repository) => {
    const host = normalizeHost(rawHost);
    return repositorySettings.pipe(
      Effect.map((settings) =>
        Option.fromUndefinedOr(
          hostAccountRuleFor(ownEntry(readSettings(settings).hosts, host), repository),
        ),
      ),
      Effect.mapError(
        (cause) => new GitHubAccountChoiceUnreadableError({ host, repository, cause }),
      ),
    );
  };

  const savedToken = (host: string) =>
    sourceControlHost.settings.getWithSecrets(GitHubClient.definition.kind).pipe(
      Effect.map((settings) => ({
        token: ownEntry(readSettings(settings).tokens, host),
        secretProviders: settings.secretProviders,
      })),
      Effect.orElseSucceed(() => ({ token: undefined, secretProviders: {} })),
      Effect.flatMap(({ token, secretProviders }) =>
        requireSettingsSecretLiteral(token, secretProviders),
      ),
      Effect.map((token) => token.trim() || null),
    );

  const cacheKey = (host: string, account: string | undefined, chosen = false) =>
    account === undefined ? host : `${host}\u0000${account}${chosen ? "\u0000chosen" : ""}`;

  const lookup = Effect.fn("GitHubCredentials.lookup")(function* (key: string) {
    const [host = key, choice, chosen] = key.split("\u0000");
    if (chosen !== undefined) {
      const token = yield* fromGh(host, choice, true);
      return {
        host,
        token: Redacted.make(token),
        source: "gh",
        fingerprint: yield* fingerprintOf(host, token),
      } satisfies GitHubCredential;
    }
    const fromEnv = environmentToken(host, environment);
    const token =
      fromEnv ??
      (yield* fromGh(host, choice).pipe(
        Effect.catchTags({
          GitHubNotSignedInError: (error) =>
            choice === undefined ? Effect.fail(error) : fromGh(host, undefined),
          // An older gh can hand over its active login but cannot pick one with `--user`.
          GitHubCliOutdatedError: (error) =>
            choice === undefined ? Effect.fail(error) : fromGh(host, undefined),
        }),
      ));
    return {
      host,
      token: Redacted.make(token),
      source: fromEnv !== null ? "env" : "gh",
      fingerprint: yield* fingerprintOf(host, token),
    } satisfies GitHubCredential;
  });

  const cache = yield* Cache.makeWith(lookup, {
    capacity: 32,
    // A timeout is remembered like a missing login: a gh that hangs once (e.g. on a stuck
    // keyring) hangs for the next reader too, and each retry holds a gh slot for the full timeout.
    timeToLive: (exit) =>
      Exit.isSuccess(exit)
        ? TOKEN_TTL
        : Exit.findErrorOption(exit).pipe(
              Option.exists((error) => error._tag === "GitHubCliFailedError"),
            )
          ? Duration.zero
          : MISSING_TTL,
  });

  const saved = Effect.fn("GitHubCredentials.saved")(function* (rawHost: string) {
    const host = normalizeHost(rawHost);
    if (!isGitHubHost(host)) return yield* new GitHubNotSignedInError({ host });
    if ((yield* hostChoice(host))?.enabled === false) {
      return yield* new GitHubHostDisabledError({ host });
    }
    const token = yield* savedToken(host);
    if (token === null) return Option.none<GitHubCredential>();
    return Option.some<GitHubCredential>({
      host,
      token: Redacted.make(token),
      source: "settings",
      fingerprint: yield* fingerprintOf(host, token),
    });
  });

  return GitHubCredentials.of({
    get: Effect.fn("GitHubCredentials.get")(function* (rawHost, repository, account) {
      const host = normalizeHost(rawHost);
      const chosen =
        account !== undefined
          ? Option.some(account)
          : repository
            ? yield* chosenAccount(host, repository)
            : Option.none<string>();
      if (Option.isSome(chosen)) {
        if (!isGitHubHost(host)) return yield* new GitHubNotSignedInError({ host });
        if ((yield* hostChoice(host))?.enabled === false) {
          return yield* new GitHubHostDisabledError({ host });
        }
        return yield* Cache.get(cache, cacheKey(host, chosen.value, true));
      }
      const fromSettings = yield* saved(host);
      if (Option.isSome(fromSettings)) return fromSettings.value;
      return yield* Cache.get(cache, cacheKey(host, (yield* hostChoice(host))?.account));
    }),
    saved,
    chosenAccount,
    fingerprint: fingerprintOf,
    invalidate: Effect.fn("GitHubCredentials.invalidate")(function (rawHost) {
      const host = normalizeHost(rawHost);
      return Cache.keys(cache).pipe(
        Effect.flatMap((keys) =>
          Effect.forEach(
            [...keys].filter((key) => key === host || key.startsWith(`${host}\u0000`)),
            (key) => Cache.invalidate(cache, key),
            { discard: true },
          ),
        ),
      );
    }),
  });
});

export const layer = Layer.effect(GitHubCredentials, make);
