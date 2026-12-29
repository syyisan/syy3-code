import type {
  OrchestrationProjectShell,
  OrchestrationV2ThreadShell,
  PullRequestRef,
  ThreadPullRequestKey,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { canonicalizeGitCafePullRequestUrl } from "@t3tools/source-control-definitions/registry";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import {
  normalizeThreadPullRequestKey,
  threadPullRequestsOf,
  threadPullRequestKeysEqual,
} from "../sourceControl/threadPullRequests.ts";
import type { GitManager } from "../git/GitManager.ts";
import type { PullRequestService } from "./PullRequestService.ts";
import type { GitVcsDriver } from "../vcs/GitVcsDriver.ts";
import { ownPullRequestRepositories, pullRequestSyncKey } from "./pullRequestSyncKey.ts";

export interface PullRequestTarget {
  readonly url?: string | undefined;
  readonly repository?: string | undefined;
  readonly number?: number | undefined;
  readonly host?: string | undefined;
}

export class PullRequestUrlInvalidError extends Schema.TaggedError<PullRequestUrlInvalidError>()(
  "PullRequestUrlInvalidError",
  {},
) {
  override get message(): string {
    return "This is not a recognised pull request URL. For other HTTP(S) URLs, also pass repository and number.";
  }
}

export class PullRequestTargetIncompleteError extends Schema.TaggedError<PullRequestTargetIncompleteError>()(
  "PullRequestTargetIncompleteError",
  {},
) {
  override get message(): string {
    return "Pass url, or number and repository (default: this project's).";
  }
}

export class PullRequestBranchHasNoneError extends Schema.TaggedError<PullRequestBranchHasNoneError>()(
  "PullRequestBranchHasNoneError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "Could not confirm a PR for this thread's current branch and repository. Specify the PR explicitly.";
  }
}

export class PullRequestHostRequiredError extends Schema.TaggedError<PullRequestHostRequiredError>()(
  "PullRequestHostRequiredError",
  {},
) {
  override get message(): string {
    return "This thread's project has no recognised remote. Pass host or url.";
  }
}

export class PullRequestUrlUnavailableError extends Schema.TaggedError<PullRequestUrlUnavailableError>()(
  "PullRequestUrlUnavailableError",
  {},
) {
  override get message(): string {
    return "This thread's project is on a host with no known pull request URL shape. Pass url.";
  }
}

export class PullRequestRepositoryInvalidError extends Schema.TaggedError<PullRequestRepositoryInvalidError>()(
  "PullRequestRepositoryInvalidError",
  {},
) {
  override get message(): string {
    return "Pass repository as owner/repo, without the host.";
  }
}

export type PullRequestTargetError =
  | PullRequestUrlInvalidError
  | PullRequestTargetIncompleteError
  | PullRequestHostRequiredError
  | PullRequestUrlUnavailableError
  | PullRequestRepositoryInvalidError;

export interface ResolvedTarget {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
}

function projectHostAndProvider(project: OrchestrationProjectShell | undefined): {
  readonly host: string | null;
  readonly kind: SourceControlProviderKind | null;
} {
  const identity = project?.repositoryIdentity;
  const kind = identity?.provider ?? null;
  if (!identity || kind === null) return { host: null, kind: null };
  return {
    host: sourceControlDefinitions.changeRequestHost(identity, kind),
    kind,
  };
}

// A known forge's change request URLs all parse, so anything else on its host is not one.
function hasKnownForge(host: string, project: OrchestrationProjectShell | undefined): boolean {
  if (sourceControlDefinitions.recognizeRemote(`https://${host}`)?.kind !== "unknown") return true;
  const projectHost = projectHostAndProvider(project);
  return projectHost.kind !== "unknown" && projectHost.host?.toLowerCase() === host;
}

export const resolveTarget = Effect.fn("PullRequestsToolkit.resolveTarget")(function* (
  input: PullRequestTarget,
  project: OrchestrationProjectShell | undefined,
) {
  if (input.url !== undefined) {
    const parsed = sourceControlDefinitions.parseChangeRequestUrl(input.url)?.link;
    if (parsed === undefined) {
      const url = URL.parse(input.url);
      if (
        url === null ||
        (url.protocol !== "https:" && url.protocol !== "http:") ||
        hasKnownForge(url.host.toLowerCase(), project) ||
        input.repository === undefined ||
        input.number === undefined
      ) {
        return yield* new PullRequestUrlInvalidError({});
      }
      return {
        ...normalizeThreadPullRequestKey({
          host: url.host,
          repository: input.repository,
          number: input.number,
        }),
        url: input.url,
      } satisfies ResolvedTarget;
    }
    return {
      ...normalizeThreadPullRequestKey(parsed),
      url: canonicalizeGitCafePullRequestUrl(input.url),
    } satisfies ResolvedTarget;
  }
  // A bare number names a PR in the project's own repository.
  const projectHost = projectHostAndProvider(project);
  const onProjectHost =
    input.host === undefined ||
    projectHost.host === null ||
    URL.parse(`https://${input.host}`)?.hostname ===
      URL.parse(`https://${projectHost.host}`)?.hostname;
  const inputRepository =
    input.repository ??
    (project?.repositoryIdentity != null && onProjectHost
      ? (sourceControlDefinitions.repositorySelector(project.repositoryIdentity) ?? undefined)
      : undefined);
  if (inputRepository === undefined || input.number === undefined) {
    return yield* new PullRequestTargetIncompleteError({});
  }
  // Azure DevOps tools name the project's repository by its bare name, which no URL can be built
  // from, so it is read as the project's full repository path.
  const own =
    project?.repositoryIdentity == null || inputRepository.includes("/")
      ? null
      : pullRequestSyncKey(
          {
            projectId: project.id,
            host: input.host,
            repository: inputRepository,
            number: input.number,
          },
          project.repositoryIdentity,
        );
  const host = (own?.host ?? input.host ?? projectHost.host)?.toLowerCase();
  if (host === undefined) {
    return yield* new PullRequestHostRequiredError({});
  }
  const repository = (own?.repository ?? inputRepository).toLowerCase();
  // Without a URL, a public forge host says what shape its change request URLs take;
  // any other host is taken to run the project's own forge.
  const recognizedKind = sourceControlDefinitions.recognizeRemote(`https://${host}`)?.kind;
  const kind =
    sourceControlDefinitions.findByPublicHost(host)?.kind ??
    (recognizedKind === "gitcafe" ? recognizedKind : projectHost.kind);
  const definition = kind === null ? null : sourceControlDefinitions.get(kind);
  const ownIdentity = project?.repositoryIdentity;
  // `onProjectHost` compares names only, and another port is another server.
  const requestedHost = URL.parse(`https://${input.host}`);
  const namesOtherPort =
    onProjectHost &&
    requestedHost !== null &&
    requestedHost.port !== "" &&
    requestedHost.host !== URL.parse(`https://${projectHost.host}`)?.host;
  const namesOwnRepository =
    ownIdentity != null &&
    onProjectHost &&
    !namesOtherPort &&
    sourceControlDefinitions.repositorySelector(ownIdentity)?.toLowerCase() === repository;
  const url =
    definition?.changeRequestUrl({
      host,
      repository,
      number: input.number,
      remoteUrl: project?.repositoryIdentity?.locator.remoteUrl,
      // Only this names a path the server is mounted below when the remote is SSH.
      ...(namesOwnRepository ? { webUrl: ownIdentity.webUrl } : {}),
    }) ?? null;
  if (url === null) {
    // A known forge returns no URL when the repository is not in its shape.
    return yield* definition === null || definition.kind === "unknown"
      ? new PullRequestUrlUnavailableError({})
      : new PullRequestRepositoryInvalidError({});
  }
  // The hostname alone may not say which forge's spelling this is, but the project's forge does.
  const key =
    definition?.canonicalRepositoryKey?.(`${host}/${repository}`, true) ?? `${host}/${repository}`;
  const separator = key.indexOf("/");
  return {
    ...normalizeThreadPullRequestKey({
      host: key.slice(0, separator),
      repository: key.slice(separator + 1),
      number: input.number,
      url,
    }),
    url: canonicalizeGitCafePullRequestUrl(url),
  } satisfies ResolvedTarget;
});

/** Whether a call names a pull request, even incompletely. One that does never gets a default. */
export const namesPullRequest = (input: PullRequestTarget) =>
  input.url !== undefined ||
  input.repository !== undefined ||
  input.number !== undefined ||
  input.host !== undefined;

export function linkedPullRequestForTarget(
  thread: OrchestrationV2ThreadShell,
  target: ThreadPullRequestKey,
) {
  const links = threadPullRequestsOf(thread).filter((link) => link.source !== "stack-dismissed");
  return (
    links.find((link) => threadPullRequestKeysEqual(link, target)) ??
    links.find((link) => {
      const named = sourceControlDefinitions.parseChangeRequestUrl(link.url)?.link;
      return named !== undefined && threadPullRequestKeysEqual(named, target);
    })
  );
}

/** The PR of the thread's branch, for a call that names none. */
export const resolveBranchTarget = Effect.fn("PullRequestsToolkit.resolveBranchTarget")(function* (
  thread: OrchestrationV2ThreadShell,
  project: OrchestrationProjectShell | undefined,
  readSummary: PullRequestService["Service"]["summary"],
  readCurrentBranch: GitVcsDriver["Service"]["readCurrentBranch"],
  git: Pick<GitManager["Service"], "branchPullRequest" | "checkedOutPullRequest">,
  watching?: boolean,
) {
  const branch = thread.branch;
  if (branch === null || project === undefined) return yield* new PullRequestBranchHasNoneError();
  const cwd = thread.worktreePath ?? project.workspaceRoot;
  const currentBranch = yield* readCurrentBranch(cwd).pipe(
    Effect.mapError((cause) => new PullRequestBranchHasNoneError({ cause })),
  );
  if (currentBranch !== branch) return yield* new PullRequestBranchHasNoneError();

  const known =
    thread.branchPullRequest ??
    threadPullRequestsOf(thread).findLast(
      (link) =>
        link.source === "created" &&
        (link.snapshot === null || link.snapshot.headBranch === branch),
    );
  if (known === undefined) return yield* new PullRequestBranchHasNoneError();
  const target = yield* resolveTarget(
    { url: known.url, repository: known.repository, number: known.number },
    project,
  ).pipe(Effect.mapError((cause) => new PullRequestBranchHasNoneError({ cause })));
  const ref: PullRequestRef = {
    projectId: project.id,
    host: target.host,
    repository: target.repository,
    number: target.number,
    allowStale: false,
  };
  const key = pullRequestSyncKey(ref, project.repositoryIdentity);
  const ownRepository =
    key !== null &&
    ownPullRequestRepositories(project.repositoryIdentity).some(
      ({ key: own }) => own.host === key.host && own.repository === key.repository,
    );
  const link = linkedPullRequestForTarget(thread, target);
  const locallyConfirmed = () =>
    ownRepository && link?.snapshot?.headBranch === branch
      ? Effect.succeed(true)
      : git.checkedOutPullRequest({ cwd, branch, url: target.url });
  // Stopping needs no host: a watched PR last seen on this branch is safe to stop watching.
  if (
    watching === false &&
    link?.watch !== undefined &&
    (link.snapshot?.headBranch === branch || (yield* locallyConfirmed()))
  ) {
    return { target, summary: undefined };
  }

  const matchesBranchPullRequest = () =>
    git.branchPullRequest({ cwd, branch }, { refresh: true }).pipe(
      Effect.map((found) => {
        const named = found && sourceControlDefinitions.parseChangeRequestUrl(found.url)?.link;
        return named != null && threadPullRequestKeysEqual(named, target);
      }),
    );
  if (!ownRepository && !(yield* matchesBranchPullRequest())) {
    return yield* new PullRequestBranchHasNoneError();
  }

  const read = yield* Effect.result(
    readSummary(ref, { recoverTransientFailure: false, bypassCache: true }),
  );
  if (read._tag === "Failure") {
    if (
      watching === true &&
      read.failure._tag === "PullRequestOperationError" &&
      (!ownRepository ||
        (yield* locallyConfirmed()) ||
        (yield* matchesBranchPullRequest().pipe(Effect.orElseSucceed(() => false))))
    ) {
      return { target, summary: undefined };
    }
    return yield* read.failure;
  }
  if (ownRepository && read.success.headBranch !== branch && !(yield* matchesBranchPullRequest())) {
    return yield* new PullRequestBranchHasNoneError();
  }
  return { target, summary: read.success };
});
