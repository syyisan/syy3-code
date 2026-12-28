import { TrimmedString } from "@t3tools/contracts/baseSchemas";
import { makeProviderSettingsSchema } from "@t3tools/contracts";
import { SettingsSecretValue } from "@t3tools/contracts";
import { SourceControlProviderKind } from "@t3tools/contracts";
import {
  buildCommitUrl,
  changeRequestUrlBelow,
  type ChangeRequestHostIdentity,
  type ChangeRequestLink,
  type ChangeRequestProjectIdentity,
  type CommitLink,
  defineSourceControl,
  isChangeRequestAuthorityOfProject,
  type ParsedChangeRequestUrl,
  projectChangeRequestHost,
} from "@t3tools/source-control-core/shared/definition";
import { parseUrl } from "@t3tools/shared/url";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { icon } from "./icon.ts";
import {
  canonicalRepositoryName,
  httpCloneUrl,
  parseHttpClonePath,
  parseRepositoryPath,
  parseWebPath,
  repositoryName,
  repositoryWebPath,
} from "./repositoryAddress.ts";

const KIND = SourceControlProviderKind.make("bitbucket-data-center");
const CHANGE_REQUEST_PAGE = /^\/pull-requests\/(\d+)(?:\/|$)/u;
const COMMIT_PAGE = /^\/(?:commits|pull-requests\/\d+\/commits)\/([0-9a-f]{40}|[0-9a-f]{64})\/?$/iu;
const KEY = /^([^/]+)(\/.+)$/u;
const SAFE_SHELL_URL = /^https?:\/\/[A-Za-z0-9.:[\]_~/%-]+$/u;
const PLAIN_USER_NAME = /^[A-Za-z0-9._-]+$/u;

export const settings = makeProviderSettingsSchema(
  {
    serverUrl: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Server URL",
        description: "The address you open Bitbucket at, including any path below the host.",
        providerSettingsForm: { placeholder: "https://bitbucket.example.com" },
      }),
    ),
    accessToken: SettingsSecretValue.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "HTTP access token",
        description:
          "Create it in Bitbucket under Manage account → HTTP access tokens, with write access to repositories.",
        providerSettingsForm: { control: "password" },
      }),
    ),
  },
  { order: ["serverUrl", "accessToken"] },
);
export type BitbucketDataCenterSettings = typeof settings.Type;

export function isBitbucketCloudHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/u, "");
  return host === "bitbucket.org" || host.endsWith(".bitbucket.org");
}

export function normalizeBitbucketDataCenterUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const written = value.trim();
  const url = httpUrl(/^[a-z][a-z0-9+.-]*:\/\//iu.test(written) ? written : `https://${written}`);
  if (
    !url ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    isBitbucketCloudHost(url.hostname)
  ) {
    return null;
  }
  return `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
}

function httpUrl(value: string | undefined): URL | null {
  const url = parseUrl(value ?? "");
  return url?.protocol === "https:" || url?.protocol === "http:" ? url : null;
}

/** The repository's browser URL, which the server resolves from the configured server URL. */
function resolvedWeb(identity: ChangeRequestHostIdentity) {
  const url = httpUrl(identity?.webUrl);
  const repository = url && parseWebPath(url.pathname);
  return url && repository
    ? { host: url.host.toLowerCase(), origin: url.origin, repository }
    : null;
}

/** A server's identity includes its port, which only its web URL or an HTTP remote names. */
function changeRequestHost(identity: ChangeRequestHostIdentity): string {
  return (
    resolvedWeb(identity)?.host ??
    httpUrl(identity?.locator?.remoteUrl)?.host.toLowerCase() ??
    projectChangeRequestHost(identity, KIND)
  );
}

/**
 * GitLab reserves top-level `/projects/` and `/users/` but allows those names and `scm` in nested
 * groups. Only use a mounted or clone path once the forge is known.
 */
function canonicalRepositoryKey(key: string, known = false): string | null {
  const [, host = "", path = ""] = KEY.exec(key) ?? [];
  const page = parseWebPath(path);
  const repository = known ? (page ?? parseHttpClonePath(path)) : page?.mount === "" ? page : null;
  return repository === null ? null : `${host}/${canonicalRepositoryName(repository)}`;
}

function parseChangeRequestUrl(url: URL): ParsedChangeRequestUrl | null {
  if (
    isBitbucketCloudHost(url.hostname) ||
    url.username !== "" ||
    url.password !== "" ||
    (url.protocol !== "https:" && url.protocol !== "http:")
  )
    return null;
  const page = parseWebPath(url.pathname);
  const number = Number(CHANGE_REQUEST_PAGE.exec(page?.rest ?? "")?.[1]);
  return page && Number.isSafeInteger(number) && number > 0
    ? {
        host: url.hostname.toLowerCase(),
        authority: url.host.toLowerCase(),
        repository: canonicalRepositoryName(page),
        number,
        repositoryUrl: `${url.origin}${page.webPath}`,
      }
    : null;
}

function isOnHost(
  identity: ChangeRequestProjectIdentity,
  link: ChangeRequestLink | CommitLink,
): boolean {
  const web = resolvedWeb(identity);
  if (web !== null) {
    if (web.host !== (link.authority ?? link.host).toLowerCase()) return false;
    if ("repositoryUrl" in link && typeof link.repositoryUrl === "string") {
      const url = httpUrl(link.repositoryUrl);
      return (
        url?.origin === web.origin && parseWebPath(url.pathname)?.mount === web.repository.mount
      );
    }
    return true;
  }
  if (!isChangeRequestAuthorityOfProject(identity, link)) return false;
  return [link.host, link.authority].includes(changeRequestHost(identity));
}

/** The repository's browser URL, from an HTTP remote when the server has not resolved one. */
function repositoryWebUrl(input: {
  readonly host: string;
  readonly repository: string;
  readonly remoteUrl?: string | undefined;
  readonly webUrl?: string | undefined;
}): string | null {
  if (input.webUrl) return input.webUrl;
  const repository = parseRepositoryPath(input.repository);
  if (repository === null) return null;
  const remote = httpUrl(input.remoteUrl);
  const onHost =
    remote !== null && [remote.host, remote.hostname].includes(input.host.toLowerCase());
  const mount = onHost ? (parseHttpClonePath(remote.pathname)?.mount ?? "") : repository.mount;
  return `${onHost ? remote.origin : `https://${input.host}`}${repositoryWebPath({ ...repository, mount })}`;
}

export const definition = defineSourceControl({
  kind: KIND,
  label: "Bitbucket Data Center",
  pickerLabel: "Bitbucket Data Center",
  icon,
  searchKeywords: ["stash", "bitbucket server", "self-hosted"],
  changeRequest: {
    shortLabel: "PR",
    shortLabelWithArticle: "a PR",
    singular: "pull request",
    plural: "pull requests",
  },
  repositoryPathHint: "PROJECT/repository",
  // Every server is self-hosted.
  publicHost: null,
  publishDescription: "Your Bitbucket server",
  publishHost: (signedInHost) => signedInHost ?? "your server",
  // Everyone may own repositories in their personal project, whose key is the user's slug.
  newRepositoryOwner: (account) =>
    account && PLAIN_USER_NAME.test(account) ? { owner: `~${account.toLowerCase()}` } : null,
  defaultCloneTransport: "ssh",
  changeRequestUrl: ({ number, ...input }) => {
    const webUrl = repositoryWebUrl(input);
    return webUrl === null ? null : changeRequestUrlBelow(webUrl, `pull-requests/${number}`);
  },
  parseChangeRequestUrl,
  commitUrl: (input) => {
    const webUrl = repositoryWebUrl(input);
    return webUrl === null ? null : buildCommitUrl({ ...input, webUrl }, "commits");
  },
  parseCommitUrl: (url) => {
    if (
      isBitbucketCloudHost(url.hostname) ||
      (url.protocol !== "https:" && url.protocol !== "http:")
    )
      return null;
    const page = parseWebPath(url.pathname);
    const sha = COMMIT_PAGE.exec(page?.rest ?? "")?.[1];
    return page && sha
      ? {
          host: url.hostname.toLowerCase(),
          authority: url.host.toLowerCase(),
          repository: canonicalRepositoryName(page),
          sha: sha.toLowerCase(),
        }
      : null;
  },
  // Git cannot clone the browser's address, so this is the HTTP clone URL.
  repositoryUrlFromPage: (url) => (isBitbucketCloudHost(url.hostname) ? null : httpCloneUrl(url)),
  changeRequestUrlFromReferenceAutolink: () => null,
  changeRequestActions: new Set([
    "merge",
    "ready",
    "draft",
    "close",
    "reopen",
    "delete-branch",
    "update-branch",
    "enable-auto-merge",
    "disable-auto-merge",
  ] as const),
  // Bitbucket has no checkout CLI, but it publishes each open pull request's head as a ref.
  checkoutCommand: ({ number, repositoryUrl }) => {
    const url = httpUrl(repositoryUrl ?? undefined);
    const clone = url && httpCloneUrl(url);
    return clone && SAFE_SHELL_URL.test(clone)
      ? `git fetch '${clone}' refs/pull-requests/${number}/from && git checkout -B pr/${number} FETCH_HEAD`
      : null;
  },
  // A page is found by the user's slug, which equals a plain name in lower case.
  authorProfileUrl: ({ login }, repositoryUrl) => {
    const url = httpUrl(repositoryUrl);
    const repository = url && parseWebPath(url.pathname);
    return url && repository && PLAIN_USER_NAME.test(login)
      ? `${url.origin}${repository.mount}/users/${login.toLowerCase()}`
      : null;
  },
  hardLineBreaks: true,
  githubEmoji: true,
  reviewSummaryRequired: () => false,
  checkoutCommandArgument: () => null,
  isChangeRequestReference: (reference) => {
    const url = parseUrl(reference);
    return url !== null && parseChangeRequestUrl(url) !== null;
  },
  checkoutChangeRequestHost: () => null,
  changeRequestHeadRef: (number) => `refs/pull-requests/${number}/from`,
  recognizeRemote: () => null,
  canonicalRepositoryKey,
  changeRequestHost,
  repositorySelector: ({ displayName, owner, name }) => {
    const path = displayName || (owner && name ? `${owner}/${name}` : "");
    const repository = parseRepositoryPath(path);
    return repository === null ? path || null : repositoryName(repository);
  },
  isChangeRequestInRepository: (identity, link) => {
    if (!isOnHost(identity, link)) return false;
    const repository =
      resolvedWeb(identity)?.repository ?? parseRepositoryPath(identity.displayName ?? "");
    return repository !== null && canonicalRepositoryName(repository) === link.repository;
  },
  canReadChangeRequestOnHost: isOnHost,
  settings,
});
