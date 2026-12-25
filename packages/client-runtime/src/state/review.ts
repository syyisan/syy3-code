import {
  REVIEW_FILE_GROUP_LIMIT,
  type EnvironmentId,
  type ReviewDiffFileStat,
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewResult,
  type ReviewDiffPreviewSource,
  VcsUnsupportedOperationError,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Request from "effect/Request";
import * as RequestResolver from "effect/RequestResolver";
import * as Semaphore from "effect/Semaphore";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import { currentSession, request, requestInSession } from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { projectFileWriteRevision } from "./projectCommands.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentQueryAtomFamily,
  createEnvironmentRpcQueryAtomFamily,
  type QueryAnswerHandler,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";

type ReviewFile = NonNullable<ReviewDiffPreviewInput["file"]>;

// A group arrives in one message, so its first file waits for all of it. This many changed lines
// keep that wait short on a slow link.
const REVIEW_FILE_GROUP_MAX_LINES = 3_000;

const answersFileGroups = (session: RpcSession) =>
  session.initialConfig.pipe(
    Effect.map((config) => config.environment.capabilities.reviewFileGroups === true),
    Effect.orElseSucceed(() => false),
  );

/** How many of these files, from the first on, one read takes. A long file gets its own. */
export function reviewFileGroupSize(
  files: ReadonlyArray<Pick<ReviewDiffFileStat, "additions" | "deletions">>,
) {
  let lines = 0;
  const end = files.findIndex((file, index) => {
    lines += file.additions + file.deletions;
    return index === REVIEW_FILE_GROUP_LIMIT || (index > 0 && lines > REVIEW_FILE_GROUP_MAX_LINES);
  });
  return end < 0 ? files.length : end;
}

class FilePatchRequest extends Request.Class<
  {
    readonly comparison: Omit<ReviewDiffPreviewInput, "file" | "files">;
    readonly file: ReviewFile;
    /** The changed lines that its preview counts. */
    readonly stat: Parameters<typeof reviewFileGroupSize>[0][number];
    readonly session: RpcSession;
    readonly supervisor: EnvironmentSupervisor.EnvironmentSupervisor["Service"];
    /** Done once nobody waits for this file any more. */
    readonly abandoned: Deferred.Deferred<void>;
    readonly read: ReadStart;
  },
  ReviewDiffPreviewSource,
  | VcsUnsupportedOperationError
  | Effect.Error<ReturnType<typeof requestInSession<typeof WS_METHODS.reviewGetDiffPreview>>>
> {}

interface ReviewFilePatchInput {
  readonly request: ReviewDiffPreviewInput & { readonly file: ReviewFile };
  readonly cacheKey: string;
  /** The preview this patch belongs to; its revisions refresh the patch. */
  readonly preview?: ReviewDiffPreviewInput;
}

/**
 * One patch query per row of an ordered file list, built on first use. A `diffFilePatch` lookup
 * serializes its whole target, so a client keeps the returned function for as long as the list
 * and the request hold instead of asking again for rows it already has.
 */
export function reviewFilePatchQueries<Query>(
  diffFilePatch: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: ReviewFilePatchInput;
  }) => Query,
  target: {
    readonly environmentId: EnvironmentId;
    readonly files: ReadonlyArray<Pick<ReviewDiffFileStat, "path" | "previousPath" | "changeType">>;
    readonly sourceKind: ReviewFile["sourceKind"];
    readonly input: Omit<ReviewFilePatchInput, "request"> & {
      readonly request: Omit<ReviewDiffPreviewInput, "file">;
    };
  },
): (index: number) => Query | null {
  const queries: Array<Query | undefined> = [];
  return (index) => {
    const file = target.files[index];
    if (!file) return null;
    return (queries[index] ??= diffFilePatch({
      environmentId: target.environmentId,
      input: {
        ...target.input,
        request: {
          ...target.input.request,
          file: {
            path: file.path,
            previousPath: file.previousPath,
            ...(file.changeType ? { changeType: file.changeType } : {}),
            sourceKind: target.sourceKind,
          },
        },
      },
    }));
  };
}

/** A query's latest read, by its place among all reads sent. Null while it waits to be sent. */
interface ReadStart {
  order: number | null;
}
const readStarts = () =>
  Atom.family((_key: string): ReadStart => ({
    order: null,
  }));
const readKey = (environmentId: EnvironmentId, input: unknown) =>
  JSON.stringify([environmentId, input]);

interface PreviewRevisionState {
  readonly key: string | null;
  /** The revision patches are read under. */
  readonly revision: string | null;
}

// Built once per preview's file list; a refresh replaces the list, so the index follows it.
const fileStatIndexes = new WeakMap<
  NonNullable<ReviewDiffPreviewSource["files"]>,
  Map<string, ReviewDiffFileStat>
>();

const fileKey = (path: string, previousPath: string | null) =>
  previousPath === null ? path : `${path}\0${previousPath}`;

/** What a preview source or a patch read says about a file. */
const fileStat = (source: ReviewDiffPreviewSource | undefined, file: ReviewFile) => {
  const files = source?.files;
  if (files === undefined) return undefined;
  let index = fileStatIndexes.get(files);
  if (index === undefined) {
    index = new Map();
    for (const stat of files) {
      const key = fileKey(stat.path, stat.previousPath);
      if (!index.has(key)) index.set(key, stat);
    }
    fileStatIndexes.set(files, index);
  }
  return index.get(fileKey(file.path, file.previousPath));
};

export function createReviewEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  options: {
    readonly onDiffPreviewAnswer?: QueryAnswerHandler<
      ReviewDiffPreviewInput,
      ReviewDiffPreviewResult
    >;
  } = {},
) {
  const patchReads = Semaphore.makeUnsafe(4);
  const previewStarts = readStarts();
  const patchStarts = readStarts();
  let readsSent = 0;
  const markSent = (reads: ReadonlyArray<ReadStart>) =>
    Effect.sync(() => {
      readsSent += 1;
      for (const read of reads) read.order = readsSent;
    });
  const readPatches = (
    requests: Arr.NonEmptyReadonlyArray<FilePatchRequest>,
    files: Pick<ReviewDiffPreviewInput, "file" | "files">,
  ) => {
    const { comparison, session, supervisor } = requests[0];
    return markSent(requests.map(({ read }) => read)).pipe(
      Effect.andThen(
        requestInSession(session, WS_METHODS.reviewGetDiffPreview, { ...comparison, ...files }),
      ),
      Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      patchReads.withPermit,
      Effect.map((result) => result.sources),
    );
  };
  const readPatch = Effect.fnUntraced(function* (read: FilePatchRequest) {
    const sources = yield* readPatches([read], { file: read.file });
    return (
      sources.find((source) => source.kind === read.file.sourceKind) ??
      (yield* new VcsUnsupportedOperationError({
        operation: "review.diffFilePatch",
        kind: "git",
        detail: "Diff no longer available. Refresh the comparison.",
      }))
    );
  });
  // A batch outlives the callers it was started for, so it stops by itself once they are all gone.
  const untilAbandoned = (entries: ReadonlyArray<{ readonly request: FilePatchRequest }>) =>
    Effect.forEach(entries, ({ request }) => Deferred.await(request.abandoned), { discard: true });
  // The server reads a group with about the Git processes of one file, so files asked for together
  // share a read. What an answer leaves out goes into the next one. After an answer with less than
  // half of its files, such as large ones that fill the output limit, the rest are read alone at once.
  const patchResolver = RequestResolver.makeWith<FilePatchRequest>({
    batchKey: ({ request }) => request.session,
    delay: Effect.yieldNow,
    collectWhile: () => true,
    runAll: Effect.fnUntraced(function* (entries) {
      const readsGroups =
        entries.length > 1 && (yield* answersFileGroups(entries[0].request.session));
      // A rename can take Git three times as long, so the other files do not wait for one.
      const comparisons = Arr.groupBy(entries, ({ request: { comparison, file } }) =>
        JSON.stringify([comparison, file.sourceKind, file.previousPath !== null]),
      );
      yield* Effect.forEach(
        Object.values(comparisons).flatMap((same) =>
          Arr.chop(same, (rest) =>
            Arr.splitAtNonEmpty(
              rest,
              readsGroups ? reviewFileGroupSize(rest.map(({ request }) => request.stat)) : 1,
            ),
          ),
        ),
        Effect.fnUntraced(function* (group) {
          const wanted = (entry: (typeof group)[number]) =>
            !Deferred.isDoneUnsafe(entry.request.abandoned);
          let rest: ReadonlyArray<(typeof group)[number]> = group.filter(wanted);
          while (rest.length > 1 && Arr.isReadonlyArrayNonEmpty(rest)) {
            const sources = yield* readPatches(
              Arr.map(rest, ({ request }) => request),
              {
                files: rest.map(({ request }) => request.file),
              },
            ).pipe(
              // Also a defect or an interrupted read, which would end the reads of every other file.
              Effect.exit,
              Effect.map((read) => (Exit.isSuccess(read) ? read.value : [])),
              Effect.raceFirst(untilAbandoned(rest).pipe(Effect.as([]))),
            );
            const left: Array<(typeof group)[number]> = [];
            for (const entry of rest) {
              const source = sources.find((source) => fileStat(source, entry.request.file));
              if (source) entry.completeUnsafe(Exit.succeed(source));
              else left.push(entry);
            }
            const answeredFew = left.length * 2 > rest.length;
            rest = left.filter(wanted);
            if (answeredFew) break;
          }
          yield* Effect.forEach(
            rest,
            (entry) =>
              Effect.exit(readPatch(entry.request)).pipe(
                Effect.map((patch) => entry.completeUnsafe(patch)),
                Effect.raceFirst(untilAbandoned([entry])),
              ),
            { concurrency: "unbounded", discard: true },
          );
        }),
        { concurrency: "unbounded", discard: true },
      );
    }),
  });
  const diffFileScheduler = createAtomCommandScheduler();
  const diffPreview = createEnvironmentRpcQueryAtomFamily(runtime, {
    label: "environment-data:review:diff-preview",
    tag: WS_METHODS.reviewGetDiffPreview,
    staleTimeMs: 5_000,
    refreshTrigger: ({ environmentId, input }) =>
      input.commitSha === undefined
        ? projectFileWriteRevision(environmentId, input.cwd)
        : undefined,
    execute: Effect.fn("review.diffPreview")(function* (
      input: ReviewDiffPreviewInput,
      emit: (value: ReviewDiffPreviewResult) => Effect.Effect<void>,
      previous: Option.Option<ReviewDiffPreviewResult>,
    ) {
      const { target } = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      yield* markSent([previewStarts(readKey(target.environmentId, input))]);
      const hasCompletePreview = Option.exists(previous, (preview) => !preview.incomplete);
      if (
        !hasCompletePreview &&
        input.sourceKind &&
        !input.file &&
        !input.commitSha &&
        !input.trackedOnly
      ) {
        const tracked = yield* request(WS_METHODS.reviewGetDiffPreview, {
          ...input,
          trackedOnly: true,
        });
        // Older servers ignore trackedOnly and already return the complete preview.
        if (!tracked.incomplete) return tracked;
        yield* emit(tracked);
        if (tracked.completionToken !== undefined) {
          return yield* request(WS_METHODS.reviewGetDiffPreview, {
            ...input,
            completionToken: tracked.completionToken,
          });
        }
      }
      return yield* request(WS_METHODS.reviewGetDiffPreview, input);
    }),
    ...(options.onDiffPreviewAnswer === undefined ? {} : { onAnswer: options.onDiffPreviewAnswer }),
  });
  const requestPatch = Effect.fnUntraced(function* (input: ReviewFilePatchInput) {
    const { preview } = input;
    const { file, ...comparison } = input.request;
    const registry = yield* AtomRegistry.AtomRegistry;
    const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
    const session = yield* currentSession();
    const { environmentId } = supervisor.target;
    const read = patchStarts(readKey(environmentId, input));
    read.order = null;
    // `previewRevision` keeps this query mounted while the patch is read.
    const listed = preview && registry.get(diffPreview({ environmentId, input: preview }));
    const stat = fileStat(
      listed &&
        Option.getOrUndefined(AsyncResult.value(listed))?.sources.find(
          (source) => source.kind === file.sourceKind,
        ),
      file,
    ) ?? { additions: 0, deletions: 0 };
    const abandoned = yield* Deferred.make<void>();
    return yield* Effect.request(
      new FilePatchRequest({ comparison, file, stat, session, supervisor, abandoned, read }),
      patchResolver,
    ).pipe(Effect.onInterrupt(() => Deferred.succeed(abandoned, undefined)));
  });
  // A file patch is a slice of the comparison its preview generated, so a preview read sent after
  // the patch's own makes it stale, even one still on its way: the server may have read the file
  // already. A patch read sent later, as the Diff panel revalidates on show, is as fresh.
  const previewRevision = (
    target: Parameters<typeof diffPreview>[0],
    patch: Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>,
    patchStart: ReadStart,
  ) => {
    const previewStart = previewStarts(readKey(target.environmentId, target.input));
    // Held outside the node so a swept and rebuilt node does not report a revision change.
    const states = new WeakMap<AtomRegistry.AtomRegistry, PreviewRevisionState>();
    return Atom.make((get) => {
      // Reading the preview here keeps its query mounted while any of its patches is read.
      const result = get(diffPreview(target));
      // A failed refresh keeps the last revision, so an error does not refresh every patch.
      const key = Option.match(AsyncResult.value(result), {
        onNone: () => null,
        onSome: (preview) => DateTime.formatIso(preview.generatedAt),
      });
      const previous = states.get(get.registry);
      let revision = key;
      if (previous !== undefined && key === previous.key) revision = previous.revision;
      else if (previous !== undefined) {
        const read = get.once(patch);
        const fresh =
          patchStart.order === null
            ? read.waiting
            : (read.waiting || read._tag === "Success") &&
              previewStart.order !== null &&
              patchStart.order > previewStart.order;
        if (fresh) revision = previous.revision;
      }
      states.set(get.registry, { key, revision });
      return revision;
    });
  };
  return {
    branchCommits: createEnvironmentRpcQueryAtomFamily(runtime, {
      label: "environment-data:review:branch-commits",
      tag: WS_METHODS.reviewGetBranchCommits,
      staleTimeMs: 5_000,
    }),
    diffPreview,
    diffFilePatch: createEnvironmentQueryAtomFamily(runtime, {
      label: "environment-data:review:diff-file-patch",
      staleTimeMs: 5 * 60_000,
      refreshTrigger: ({ environmentId, input }, patch) =>
        input.preview === undefined
          ? undefined
          : previewRevision(
              { environmentId, input: input.preview },
              patch,
              patchStarts(readKey(environmentId, input)),
            ),
      execute: requestPatch,
    }),
    diffFileContents: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:review:diff-file-contents",
      tag: WS_METHODS.reviewGetDiffFileContents,
      scheduler: diffFileScheduler,
      concurrency: {
        mode: "singleFlight",
        key: ({ environmentId, input }) =>
          JSON.stringify([
            environmentId,
            input.cwd,
            input.sourceKind,
            input.baseRef,
            input.headRef,
            input.oldPath,
            input.newPath,
            input.changeType,
          ]),
      },
    }),
  };
}
