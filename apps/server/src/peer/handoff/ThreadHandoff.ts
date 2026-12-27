import {
  AgentAttachmentCreateUploadUrlInput,
  type ChatAttachment,
  ChatAttachmentId,
  CommandId,
  type EnvironmentId,
  isMovedThreadId,
  linkOriginIsFenced,
  MessageId,
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  ORCHESTRATOR_MCP_TITLE_MAX_LENGTH,
  type OrchestratorMcpFailure,
  ThreadHandoffError,
  type OrchestrationV2AppThread,
  type OrchestrationMessageContext,
  type OrchestrationV2ThreadHandoff,
  type OrchestratorMcpImportedMessage,
  type OrchestratorMcpThreadImportInput,
  type ProjectId,
  type RuntimeMode,
  type ThreadGroup,
  type ThreadHandoffOption,
  type ThreadHandoffAttachmentNotice,
  type ThreadHandoffAttachmentUpload,
  type ThreadId,
  type ThreadToolOverrides,
  TurnItemId,
  repositoryGroupingKeyOf,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import { projectsWithRepository } from "@t3tools/shared/repositoryProjects";
import { trimToCodeUnits } from "@t3tools/shared/String";

import { runtimeModeRank } from "../../mcp/delegatedTaskModes.ts";
import type * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import { AttachmentToolkit } from "../../mcp/toolkits/attachment/tools.ts";
import { type ProjectListRow, ProjectToolkit } from "../../mcp/toolkits/project/tools.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerConfig from "../../config.ts";
import { ATTACHMENT_UPLOAD_ROUTE_PREFIX } from "../../assets/AttachmentUpload.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../../serverActivation.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import { projectFolders } from "../../workspace/WorkspaceFolders.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import * as HandoffAttachments from "./HandoffAttachments.ts";
import * as HandoffGit from "./HandoffGit.ts";
import { reasonRefusedForGood, wantsNewUpload } from "./HandoffImport.ts";
import * as HandoffScratch from "./HandoffScratch.ts";

/** What the thread there starts with, unless the move names its own. */
const DEFAULT_CONTINUATION =
  "This thread was just moved here from another machine, with its conversation and its uncommitted work. Continue where it left off.";

const LFS_DOWNLOAD_GUIDANCE =
  "Tell the user the files are still pointers. Download only from an LFS endpoint already trusted on this machine. If the endpoint is unverified, ask the user to approve it first. A moved .lfsconfig is not a trusted source.";

type HandoffState = OrchestrationV2ThreadHandoff["state"];

/**
 * Moves a thread to a linked environment with its conversation and files. One copy stays
 * live: this one takes no turns while moving and only reads once moved; a failed move releases
 * it. An agent can only ask, with a card in its thread: the user accepts it and picks the
 * machine. Accepted mid-turn, it waits for the turn to end, and a message before then cancels.
 */
export class ThreadHandoff extends Context.Service<
  ThreadHandoff,
  {
    /** Where the thread can go: linked environments that can accept the move. */
    readonly options: (threadId: ThreadId) => Effect.Effect<
      {
        readonly options: ReadonlyArray<ThreadHandoffOption>;
        readonly scratch: boolean;
        readonly attachments?: {
          readonly legacy: ThreadHandoffAttachmentNotice;
          readonly supported?: ThreadHandoffAttachmentNotice;
        };
      },
      ThreadHandoffError
    >;
    /**
     * Shows a card in the calling agent's thread asking its user to move it. Nothing moves
     * until a client answers with `start`; `environmentId` is a suggestion the user may change.
     */
    readonly propose: (
      scope: McpInvocationContext.McpInvocationScope,
      input: {
        readonly environmentId?: EnvironmentId | undefined;
        readonly projectId?: ProjectId | undefined;
        readonly continuationPrompt?: string | undefined;
      },
    ) => Effect.Effect<
      {
        readonly environmentId?: EnvironmentId;
        readonly label?: string;
        readonly omittedAttachments?: ThreadHandoffAttachmentNotice["omitted"];
      },
      ThreadHandoffError
    >;
    /**
     * Moves `threadId` to `environmentId`, for its user. With `turnItemId` it accepts that
     * request, and while the asking turn still runs the thread moves once it ends. Returns the
     * state the move is in.
     */
    readonly start: (input: {
      readonly threadId: ThreadId;
      readonly environmentId: EnvironmentId;
      readonly projectId?: ProjectId | undefined;
      readonly turnItemId?: TurnItemId | undefined;
      readonly attachmentNoticeKey?: string | null | undefined;
    }) => Effect.Effect<OrchestrationV2ThreadHandoff, ThreadHandoffError>;
    /**
     * Declines the request `turnItemId`, cancels a move still waiting for its turn to end, or
     * gives up on one the other environment never confirmed. In that case the thread there may
     * exist already; it is left for its user to remove. A failed move is cleared, so its notice
     * closes on every client.
     */
    readonly cancel: (input: {
      readonly threadId: ThreadId;
      readonly turnItemId?: TurnItemId | undefined;
      /** Only this move, so a stale dismiss can't end a newer one. */
      readonly handoffId?: string | undefined;
    }) => Effect.Effect<void, ThreadHandoffError>;
    /**
     * Makes a thread that was moved here an ordinary thread of this environment, for a user
     * here: it arrived fenced when its link is below full access, since this environment
     * cannot tell that a person accepted the move there.
     */
    readonly adopt: (threadId: ThreadId) => Effect.Effect<void, ThreadHandoffError>;
    /** Runs moves whose turn ended, and settles any a restart cut short. */
    readonly start_: () => Effect.Effect<void, never, Scope.Scope>;
    /** Settles one thread's move now: what the follower does when its turn ends. */
    readonly settle: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/peer/handoff/ThreadHandoff") {}

const stillFenced = (threadId: ThreadId) =>
  isMovedThreadId(threadId)
    ? "This thread arrived over a limited link. Its user here makes it a normal thread before it can move on."
    : "This thread was started over a limited link, so it cannot move to another machine.";

const SUBAGENTS_STILL_WORK =
  "Background subagents are still working in this thread. Move it once they finish, or stop them.";

const MAX_SUBAGENTS_CARRIED = 500;
const MAX_HANDOFF_MESSAGES = 2_000;

interface ShownMessage {
  readonly id: MessageId;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly context: OrchestrationMessageContext | undefined;
}
const decodeAttachmentUpload = Schema.decodeUnknownEffect(AgentAttachmentCreateUploadUrlInput);
const MAX_SUBAGENT_REPORT_CHARS = 8_000;
const MAX_SUBAGENT_REPORTS_CHARS = 150_000;
const MAX_SUBAGENT_LISTING_CHARS = 190_000;

const importTitle = (title: string): string =>
  trimToCodeUnits(title, ORCHESTRATOR_MCP_TITLE_MAX_LENGTH) ||
  // One grapheme can exceed the limit, and the import refuses an empty title.
  title.trim().slice(0, ORCHESTRATOR_MCP_TITLE_MAX_LENGTH).toWellFormed().trimEnd();

/** A branch name there for a subagent's work, distinct per move and per subagent checkout. */
const movedBranch = (handoffId: string, index: number, from: string | null) => {
  const slug = (from ?? "")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return `${HandoffGit.MOVED_BRANCH_PREFIX}${handoffId.slice(0, 8)}/${index + 1}-${slug || "subagent"}`;
};

// An older peer refuses arguments it does not know. The thread moves without the ones it named,
// and its report says which subagent work stayed behind.
const refusesArgument = (failure: OrchestratorMcpFailure, name: string) =>
  failure.code === "invalid_request" &&
  /^Invalid parameters for tool 't3_thread_import': Unknown arguments? (.+?)\. Accepted arguments: /
    .exec(failure.message)?.[1]
    ?.split(", ")
    .includes(`"${name}"`) === true;

// An older peer cannot take the branches: the thread moves without them, and its report says so.
const BRANCHES_TOO_NEW =
  "The other machine runs an older version that cannot receive subagent branches.";
const staysBehind = (extra: HandoffGit.HandoffExtra): HandoffGit.HandoffExtra =>
  extra.commit === null
    ? extra
    : { ...extra, commit: null, uncommitted: false, lfs: false, left: BRANCHES_TOO_NEW };

// What an older peer answers a bundle with Git LFS pointers.
const LFS_TOO_NEW = "Thread moves do not support repositories with Git LFS files.";

/**
 * How often one move sends its No project folder again. After that the move stays "departing" and
 * its retries only ask about the last upload: an earlier import may still land there, so only the
 * user can end the wait, with "Keep it here".
 */
const MAX_SCRATCH_REPLACEMENTS = 3;

// Older peers returned invalid_request for conflicts that prove the thread already landed.
const ALREADY_IMPORTED_REFUSAL = /^This handoff was already imported /;

const fromRemote = (cause: OrchestratorMcpFailure) => {
  const reason = reasonRefusedForGood(cause) ?? cause.message;
  return new ThreadHandoffError({
    reason: "failed",
    message: refusesArgument(cause, "scratch")
      ? "The other machine runs an older version that cannot receive No project threads. Update syy3code there, then move again."
      : reason === LFS_TOO_NEW
        ? "The other machine runs an older version that cannot receive Git LFS files. Update syy3code there, then move again."
        : reason,
    cause,
  });
};

const checkoutReport = (moved: HandoffGit.HandoffExtra | undefined) => {
  if (moved === undefined) return undefined;
  if (moved.pushedCommit) return `Its work is on the remote at commit ${moved.pushedCommit}.`;
  if (moved.left) return `The work in its own checkout stayed on that machine. ${moved.left}`;
  if (moved.commit === null) return undefined;
  const where = `The work from its own checkout is here as the branch ${moved.branch}`;
  if (moved.separateIndex) {
    return `${where}. Its last commit holds the working tree and its parent holds the staged version.`;
  }
  return moved.uncommitted
    ? `${where}, whose last commit holds what was uncommitted when the thread moved.`
    : `${where}.`;
};

// History selection keeps or drops whole messages. Keep the branch inventory newest
// and split on report boundaries so long reports cannot crowd out every other one.
// `sections` come newest first; each message lists its reports in the order they ran.
const reportMessages = (
  summary: string,
  sections: ReadonlyArray<string>,
  notes: ReadonlyArray<string>,
) => {
  const chunks = [{ reports: [] as Array<string>, notes: [summary] }];
  let bytes = Buffer.byteLength(JSON.stringify(summary));
  for (const [index, part] of [...sections, ...notes].entries()) {
    const size = Buffer.byteLength(JSON.stringify(part)) + 4;
    if (bytes + size > 12_000) {
      chunks.push({ reports: [], notes: [] });
      bytes = 0;
    }
    const chunk = chunks.at(-1)!;
    (index < sections.length ? chunk.reports : chunk.notes).push(part);
    bytes += size;
  }
  return chunks.map((chunk, index) =>
    (index === 0
      ? [chunk.notes[0]!, ...chunk.reports.toReversed(), ...chunk.notes.slice(1)]
      : [...chunk.reports.toReversed(), ...chunk.notes]
    ).join("\n\n"),
  );
};

const make = Effect.gen(function* () {
  const handoffs = yield* Scope.Scope;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectService.ProjectService;
  const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const repositoryIdentities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const forwarding = yield* PeerForwarding.PeerForwarding;
  const links = yield* PeerLinks.PeerLinks;
  const git = yield* HandoffGit.HandoffGit;
  const processes = yield* VcsProcess.VcsProcess;
  const taskFolders = yield* TaskFolders.TaskFolders;
  const httpClient = yield* HttpClient.HttpClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const { attachmentsDir } = yield* ServerConfig.ServerConfig;
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const hereId = yield* ServerEnvironment.ServerEnvironment.pipe(
    Effect.flatMap((environment) => environment.getEnvironmentId),
  );

  /** The thread's agent, acting on its own behalf there through the link. */
  const scopeFor = (thread: {
    readonly id: ThreadId;
    readonly providerInstanceId: string;
  }): McpInvocationContext.McpThreadInvocationScope => ({
    environmentId: hereId,
    requestNamespace: `handoff:${thread.id}`,
    thread: {
      threadId: thread.id,
      providerSessionId: `handoff:${thread.id}`,
      providerInstanceId: thread.providerInstanceId as never,
    },
    client: undefined,
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  });

  const setHandoff = (
    threadId: ThreadId,
    expected: HandoffState | null,
    handoff: OrchestrationV2ThreadHandoff | null,
    step: string,
    /** The move a clear ends, so clearing a later one is its own command. */
    clearing?: string,
    acceptRequestId?: TurnItemId,
    /** The move this transition belongs to; a clear is of `clearing`. */
    expectedHandoffId?: string,
  ) =>
    threads
      .dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make(
          `command:handoff:${threadId}:${handoff?.handoffId ?? clearing ?? "clear"}:${step}`,
        ),
        threadId,
        expected,
        ...(expectedHandoffId === undefined && clearing === undefined
          ? {}
          : { expectedHandoffId: expectedHandoffId ?? clearing }),
        handoff,
        ...(acceptRequestId === undefined ? {} : { acceptRequestId }),
      })
      .pipe(
        Effect.asVoid,
        Effect.mapError(
          (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
        ),
      );

  /**
   * Ends a move as failed. An agent whose request the user accepted ended its turn to wait for
   * the move, so it is woken with the reason, as a link request's answer wakes its agent.
   */
  const failMove = Effect.fnUntraced(function* (
    threadId: ThreadId,
    expected: HandoffState,
    failed: Extract<OrchestrationV2ThreadHandoff, { readonly state: "failed" }>,
    expectedHandoffId?: string,
  ) {
    yield* setHandoff(
      threadId,
      expected,
      failed,
      "failed",
      undefined,
      undefined,
      expectedHandoffId,
    );
    yield* Effect.gen(function* () {
      const records = yield* threads.getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["handoff_request"],
        messageRoles: [],
      });
      const asked = records.turnItems.some(
        (item) =>
          item.type === "handoff_request" &&
          item.acceptedHandoffId === failed.handoffId &&
          item.failure !== undefined,
      );
      if (!asked || records.thread.archivedAt !== null || records.thread.deletedAt !== null) {
        return;
      }
      yield* threads.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`command:handoff:${threadId}:${failed.handoffId}:tell-agent`),
        threadId,
        messageId: MessageId.make(`message:handoff-failed:${failed.handoffId}`),
        text: `The user accepted moving this thread to ${failed.label}, but the move failed: ${failed.lastError} The thread stays here.`,
        notification: {
          source: { kind: "background_task" },
          outcome: "failed",
          summary: `Could not move to ${failed.label}`,
        },
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        createdBy: "agent",
        creationSource: "server",
      });
    }).pipe(Effect.ignoreCause({ log: true }));
  });

  /**
   * The thread's mode there: its own, lowered to the most its link allows. The other
   * environment refuses a broader one outright, which would fail the whole move.
   */
  const modeWithinLink = (environmentId: EnvironmentId, mode: RuntimeMode) =>
    links.get(environmentId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
      Effect.map((link) =>
        link === undefined ||
        link.access === "read-only" ||
        runtimeModeRank(mode) <= runtimeModeRank(link.access)
          ? mode
          : link.access,
      ),
    );

  const inspectRemoteProject = Effect.fn("ThreadHandoff.inspectRemoteProject")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    projectId: ProjectId,
  ) {
    const here = yield* projects.getById(projectId).pipe(
      Effect.map(Option.getOrUndefined),
      Effect.orElseSucceed(() => undefined),
    );
    // The project's own identity reads blank while its cache is cold.
    const identity =
      here === undefined
        ? null
        : yield* repositoryIdentities
            .resolve(here.workspaceRoot)
            .pipe(Effect.orElseSucceed(() => null));
    const listProjects = Effect.gen(function* () {
      const found: Array<ProjectListRow> = [];
      let cursor: number | null = 0;
      while (cursor !== null) {
        const page: {
          readonly projects: ReadonlyArray<ProjectListRow>;
          readonly nextCursor: number | null;
        } = yield* forwarding
          .call(scope, ProjectToolkit.tools.t3_project_list, environmentId, { limit: 100, cursor })
          .pipe(Effect.mapError(fromRemote));
        found.push(...page.projects);
        cursor = page.nextCursor;
      }
      return found;
    });
    const choices = (found: ReadonlyArray<ProjectListRow>) => [
      ...new Map(
        found.map(({ id, title, workspaceRoot }) => [id, { id, title, workspaceRoot }]),
      ).values(),
    ];
    if (identity === null) {
      // The client lists projects itself only where it has its own connection.
      const projectChoices = choices(yield* listProjects.pipe(Effect.orElseSucceed(() => [])));
      return {
        projectId: null,
        projectSelectionRequired: true,
        reason: "Choose the destination project for this thread.",
        ...(projectChoices.length > 0 ? { projectChoices } : {}),
      } as const;
    }
    const matches = choices(projectsWithRepository(yield* listProjects, identity));
    if (matches.length === 1) return { projectId: matches[0]!.id, reason: null } as const;
    return {
      projectId: null,
      projectSelectionRequired: true,
      reason:
        matches.length === 0
          ? `No project there has this repository (${repositoryGroupingKeyOf(identity)}). Add it there first.`
          : `Several projects there have this repository; pick one: ${matches.map((p) => p.title).join(", ")}.`,
      ...(matches.length > 1 ? { projectChoices: matches } : {}),
    } as const;
  });

  /**
   * The project there with this thread's repository, or the one named; undefined when the thread
   * moves with its No project folder. One that became a Git checkout moves with its history.
   */
  const remoteProject = Effect.fn("ThreadHandoff.remoteProject")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    thread: OrchestrationV2AppThread,
    requested: ProjectId | undefined,
  ) {
    if (
      thread.worktreePath !== null &&
      (yield* managedFolders.isScratchProject(thread.projectId)) &&
      !(yield* git.canPack(thread.worktreePath))
    )
      return undefined;
    if (requested !== undefined) return requested;
    const match = yield* inspectRemoteProject(scope, environmentId, thread.projectId);
    if (match.projectId !== null) return match.projectId;
    return yield* new ThreadHandoffError({ reason: "project_required", message: match.reason });
  });

  /** The thread's subagents, newest last, each with the thread it ran in. */
  const subagentsOf = Effect.fn("ThreadHandoff.subagentsOf")(function* (threadId: ThreadId) {
    const { subagents } = yield* threads
      .getThreadRecords(threadId, ["subagents"])
      .pipe(Effect.orElseSucceed(() => ({ subagents: [] })));
    const listed = yield* Effect.forEach(
      subagents.slice(-MAX_SUBAGENTS_CARRIED),
      (subagent) =>
        (subagent.childThreadId === null
          ? Effect.undefined
          : threads
              .getThreadRecords(
                subagent.childThreadId,
                subagent.result?.trim() ? [] : ["messages"],
                {
                  messageRoles: ["assistant"],
                  recentMessageLimit: 1,
                },
              )
              .pipe(Effect.orElseSucceed(() => undefined))
        ).pipe(
          Effect.map((records) => ({
            subagent,
            child: records?.thread,
            last: records?.messages?.at(-1)?.text.trim().slice(0, MAX_SUBAGENT_REPORT_CHARS),
          })),
        ),
      { concurrency: 8 },
    );
    return { listed, unlisted: subagents.length - listed.length };
  });

  /**
   * What the thread's subagents were asked and last reported, and where the work from their
   * own checkouts is now. They stay here, and the agent that continues there cannot ask this
   * machine for them.
   */
  const subagentReports = (
    { listed, unlisted }: Effect.Success<ReturnType<typeof subagentsOf>>,
    extras: ReadonlyArray<HandoffGit.HandoffExtra>,
  ) => {
    if (listed.length === 0 && extras.length === 0) return [];
    const work = new Map(extras.map((extra) => [extra.cwd, extra]));
    let budget = MAX_SUBAGENT_REPORTS_CHARS;
    let listing = 0;
    let unfit = 0;
    const sections: Array<string> = [];
    // Newest first: when there are too many to carry in full, the older ones keep one line.
    for (const { subagent, child, last } of listed.toReversed()) {
      const moved = child?.worktreePath == null ? undefined : work.get(child.worktreePath);
      const heading = `${(subagent.title ?? child?.title ?? "Subagent").slice(0, 200)} (${subagent.status})`;
      const where = checkoutReport(moved);
      const task = subagent.prompt.trim();
      const said =
        subagent.result?.trim() || last || subagent.progress?.trim() || "It reported nothing.";
      const section =
        budget > 0
          ? [
              `## ${heading}`,
              `Task: ${task.slice(0, 2_000)}`,
              ...(where === undefined ? [] : [where]),
              said.slice(0, MAX_SUBAGENT_REPORT_CHARS),
            ].join("\n\n")
          : [`- ${heading}`, `Task: ${task.slice(0, 100)}`, `Report: ${said.slice(0, 160)}`, where]
              .filter(Boolean)
              .join(" ")
              .replace(/\s+/g, " ");
      if (listing + section.length > MAX_SUBAGENT_LISTING_CHARS) {
        unfit++;
        continue;
      }
      budget -= section.length;
      listing += section.length + 2;
      sections.push(section);
    }
    const branches = extras.flatMap((extra) =>
      extra.commit === null ? [] : [extra.branch + (extra.lfs ? " (Git LFS pointers)" : "")],
    );
    const missing = extras.flatMap((extra) =>
      extra.cwd === undefined && extra.left ? [`${extra.branch} stayed behind. ${extra.left}`] : [],
    );
    const names = branches.join(", ");
    const summary = [
      "Subagents this thread started before it moved stayed on the source machine. Their reports are in the imported conversation.",
      ...(names
        ? [
            names.length <= 4_000
              ? `Branches carried by this move: ${names}.`
              : `This move carried ${branches.length} branches. List them with git branch --list 't3code/moved/*'.`,
          ]
        : []),
      ...(missing.length
        ? [`${missing.length} previously carried branches did not move this time.`]
        : []),
      ...(unlisted + unfit > 0 ? [`${unlisted + unfit} earlier subagents are not listed.`] : []),
    ].join("\n\n");
    const inventory = names.length > 4_000 ? branches.map((branch) => `- ${branch}`) : [];
    return reportMessages(summary, sections, [...missing, ...inventory]);
  };

  const conversationReadFailed = (cause: unknown) =>
    new ThreadHandoffError({
      reason: "failed",
      message: "The conversation could not be read.",
      cause,
    });

  /**
   * The conversation the thread shows, newest first: with what a fork inherits, without what was
   * rewound. `earlierAttachments` are on messages past the ones a move can carry.
   */
  const shownConversation = Effect.fn("ThreadHandoff.shownConversation")(function* (
    threadId: ThreadId,
  ) {
    const messages: Array<ShownMessage> = [];
    const earlierAttachments: Array<Pick<ChatAttachment, "id" | "name">> = [];
    let beforePosition = Number.POSITIVE_INFINITY;
    let hasEarlier = true;
    while (hasEarlier) {
      const page = yield* threads.getTimelinePage(threadId, {
        view: "messages",
        beforePosition,
        limit: MAX_HANDOFF_MESSAGES,
      });
      for (const { item } of page.items.toReversed()) {
        if (
          (item.type !== "user_message" && item.type !== "assistant_message") ||
          (item.type === "assistant_message" && item.streaming)
        )
          continue;
        const attachments = item.attachments ?? [];
        if (item.text.trim() === "" && attachments.length === 0) continue;
        if (messages.length === MAX_HANDOFF_MESSAGES) {
          earlierAttachments.push(...attachments.map(({ id, name }) => ({ id, name })));
          continue;
        }
        messages.push({
          id: item.messageId,
          role: item.type === "user_message" ? "user" : "assistant",
          text: item.text.slice(0, 200_000),
          createdAt: DateTime.formatIso(item.startedAt ?? item.updatedAt),
          attachments,
          context: item.type === "user_message" ? item.context : undefined,
        });
      }
      hasEarlier = page.hasEarlier;
      beforePosition = page.items[0]?.position ?? beforePosition;
    }
    return { messages, earlierAttachments };
  }, Effect.mapError(conversationReadFailed));

  const portableHistory = (shown: ReadonlyArray<ShownMessage>) => {
    const messages: OrchestratorMcpImportedMessage[] = [];
    let bytes = 0;
    // Newest first, so recent context outlasts old messages. The cap keeps it from taking the
    // whole conversation's place.
    let contextRoom = 2 * 1024 * 1024;
    const maxBytes = 3 * 1024 * 1024;
    const sizeOf = (value: unknown) => Buffer.byteLength(JSON.stringify(value)) + 1;
    for (const message of shown) {
      const all = message.context?.records ?? [];
      const bindings = all.filter(
        ({ kind }) => kind === "image" || kind === "file" || kind === "response",
      );
      const withRecords = (records: typeof all): OrchestratorMcpImportedMessage => ({
        role: message.role,
        text: message.text,
        createdAt: message.createdAt,
        sourceMessageId: message.id,
        attachmentIds: message.attachments.map(({ id }) => id),
        ...(records.length > 0 ? { context: { version: 1, records } } : {}),
      });
      const base = withRecords(bindings);
      const baseBytes = sizeOf(base);
      // Leave room for the subagent reports and attachment manifest.
      if (messages.length === 1_900 || bytes + baseBytes > maxBytes) break;
      bytes += baseBytes;
      const whole = withRecords(all);
      const extraBytes = sizeOf(whole) - baseBytes;
      if (extraBytes > Math.min(maxBytes - bytes, contextRoom)) {
        messages.push(base);
        continue;
      }
      bytes += extraBytes;
      contextRoom -= extraBytes;
      messages.push(whole);
    }
    return messages;
  };

  const attachmentPlan = Effect.fn("ThreadHandoff.attachmentPlan")(function* (
    threadId: ThreadId,
    supported: boolean,
  ) {
    const { messages, earlierAttachments } = yield* shownConversation(threadId);
    const history = supported ? portableHistory(messages) : [];
    return yield* HandoffAttachments.plan(
      attachmentsDir,
      messages.flatMap((message) => message.attachments),
      supported,
      supported ? new Set(history.flatMap((message) => message.attachmentIds ?? [])) : undefined,
      earlierAttachments,
    ).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Digest.Digest, digest),
      Effect.map((plan) => ({ ...plan, history })),
    );
  });

  const withSubagentReports = (
    messages: OrchestratorMcpImportedMessage[],
    chunks: readonly OrchestratorMcpImportedMessage[],
  ) => {
    if (chunks.length > 0) {
      // Both import budgets favor recent messages. Keep the last exchange after the reports.
      const user = messages.findIndex((message) => message.role === "user");
      const assistant = messages.findIndex((message) => message.role === "assistant");
      messages.splice(Math.max(user, assistant) + 1, 0, ...chunks);
    }
    return messages.reverse();
  };

  /** The conversation as the thread there will see it, with these reports in it. */
  const conversation = (threadId: ThreadId) =>
    shownConversation(threadId).pipe(
      Effect.flatMap(({ messages: shown }) =>
        DateTime.now.pipe(
          Effect.map((now) => (reports: ReadonlyArray<string>) => {
            const chunks: Array<OrchestratorMcpImportedMessage> = reports.map((text) => ({
              role: "assistant",
              text,
              createdAt: DateTime.formatIso(now),
            }));
            const messages: Array<OrchestratorMcpImportedMessage> = [];
            let bytes = chunks.reduce(
              (sum, message) => sum + Buffer.byteLength(JSON.stringify(message)) + 1,
              0,
            );
            for (const message of shown) {
              if (messages.length + chunks.length === MAX_HANDOFF_MESSAGES) break;
              if (message.text.trim() === "") continue;
              const imported = {
                role: message.role,
                text: message.text,
                createdAt: message.createdAt,
              };
              bytes += Buffer.byteLength(JSON.stringify(imported)) + 1;
              if (bytes > 4 * 1024 * 1024) break;
              messages.push(imported);
            }
            return withSubagentReports(messages, chunks);
          }),
        ),
      ),
    );

  const attachmentsChanged = () =>
    new ThreadHandoffError({
      reason: "refused",
      message: "Review the attachments that will stay here before moving the thread.",
    });

  const uploadBody = Effect.fn("ThreadHandoff.uploadBody")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    upload: typeof AgentAttachmentCreateUploadUrlInput.Type,
    body: HttpBody.HttpBody,
  ) {
    const prepared = yield* forwarding
      .call(scope, AttachmentToolkit.tools.t3_attachment_prepare_upload, environmentId, { upload })
      .pipe(Effect.mapError(fromRemote));
    const resolved = yield* links
      .resolve(environmentId)
      .pipe(
        Effect.mapError(
          (error) => new ThreadHandoffError({ reason: "failed", message: error.message }),
        ),
      );
    const url = URL.parse(prepared.relativeUrl, resolved.url);
    const prefix = `${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`;
    if (
      url === null ||
      url.origin !== new URL(resolved.url).origin ||
      !prepared.relativeUrl.startsWith(prefix) ||
      !url.pathname.startsWith(prefix)
    ) {
      return yield* new ThreadHandoffError({
        reason: "failed",
        message: "The linked environment returned an invalid upload address.",
      });
    }
    const response = yield* httpClient
      .execute(HttpClientRequest.post(url.href).pipe(HttpClientRequest.setBody(body)))
      .pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.mapError(
          () =>
            // oxlint-disable-next-line t3code/require-error-cause -- the request error names the signed upload URL
            new ThreadHandoffError({
              reason: "failed",
              message: "The linked environment stopped answering mid-upload.",
            }),
        ),
      );
    if (response.status !== 204) {
      // The route answers a refusal with its reason as text.
      const detail = (yield* response.text.pipe(Effect.orElseSucceed(() => ""))).trim();
      return yield* new ThreadHandoffError({
        reason: "failed",
        message: `The linked environment refused the upload (HTTP ${response.status})${
          detail === "" ? "." : `: ${detail.slice(0, 300)}`
        }`,
      });
    }
    return ChatAttachmentId.make(prepared.attachmentId);
  });

  /** Uploads a checkout through the same signed route as conversation attachments. */
  const upload = (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    packed: Pick<HandoffGit.HandoffPackage, "bundlePath" | "bundleBytes"> & {
      readonly snapshot?: string;
    },
  ) => {
    const mimeType =
      packed.snapshot === undefined ? "application/x-tar" : "application/x-git-bundle";
    return uploadBody(
      scope,
      environmentId,
      {
        type: "file",
        mimeType,
        sizeBytes: packed.bundleBytes,
        name:
          packed.snapshot === undefined ? "scratch.tar" : `${packed.snapshot.slice(0, 12)}.bundle`,
      },
      HttpBody.stream(fileSystem.stream(packed.bundlePath), mimeType, packed.bundleBytes),
    );
  };

  const uploadAttachments = Effect.fn("ThreadHandoff.uploadAttachments")(function* (
    scope: McpInvocationContext.McpThreadInvocationScope,
    environmentId: EnvironmentId,
    files: Effect.Success<ReturnType<typeof attachmentPlan>>["files"],
  ) {
    return yield* Effect.forEach(files.values(), ({ attachment, path }) =>
      Effect.gen(function* () {
        const name = HandoffAttachments.safeAttachmentName(attachment.name);
        const { type, sizeBytes } = attachment;
        const mimeType = HandoffAttachments.attachmentMimeType(type, name, attachment.mimeType);
        const upload = yield* decodeAttachmentUpload({
          type,
          name,
          mimeType,
          sizeBytes,
        }).pipe(
          Effect.mapError(
            (cause) =>
              new ThreadHandoffError({
                reason: "refused",
                message: "An attachment could not be prepared for this move.",
                cause,
              }),
          ),
        );
        const stream = HandoffAttachments.attachmentStream(path, attachment).pipe(
          Stream.provideService(FileSystem.FileSystem, fileSystem),
        );
        const uploadId = yield* uploadBody(
          scope,
          environmentId,
          upload,
          HttpBody.stream(stream, mimeType, sizeBytes),
        );
        return {
          id: attachment.id,
          uploadId,
          type: type === "image" ? "image" : "file",
          name,
          mimeType,
          sizeBytes,
          ...(attachment.type === "file" &&
          "source" in attachment &&
          attachment.source?._tag === "pasted-text"
            ? { pastedText: true as const }
            : {}),
        } satisfies ThreadHandoffAttachmentUpload;
      }),
    );
  });

  /** The move itself, from `departing`: package, send, import, then mark departed. */
  const recovering = new Map<ThreadId, string>();
  const scratchReplacements = new Map<string, number>();
  const departOnce = Effect.fn("ThreadHandoff.depart")(function* (
    thread: OrchestrationV2AppThread,
    handoff: Extract<OrchestrationV2ThreadHandoff, { state: "departing" }>,
  ) {
    const threadId = thread.id;
    const stopRecovering = () => {
      scratchReplacements.delete(handoff.handoffId);
      if (recovering.get(threadId) === handoff.handoffId) recovering.delete(threadId);
    };
    let uncertain = handoff.confirmingImport === true;
    // A cancelled move, or one replaced by another, must send nothing and change nothing.
    let stale = false;
    const requireActive = threads.getThreadRecords(threadId, []).pipe(
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap((records) =>
        records?.thread.handoff?.state === "departing" &&
        records.thread.handoff.handoffId === handoff.handoffId
          ? Effect.void
          : Effect.suspend(() => {
              stale = true;
              return Effect.fail(
                new ThreadHandoffError({ reason: "refused", message: "This move was cancelled." }),
              );
            }),
      ),
    );
    // Every change this move makes is to this move, never to one that replaced it.
    const move = (to: OrchestrationV2ThreadHandoff, step: string) =>
      setHandoff(threadId, "departing", to, step, undefined, undefined, handoff.handoffId);
    if (uncertain) recovering.set(threadId, handoff.handoffId);
    const scope = scopeFor(thread);
    const result = yield* Effect.gen(function* () {
      const preflight = handoff.attachmentPreflight;
      const supported = preflight?.supported === true;
      const plan = preflight === undefined ? undefined : yield* attachmentPlan(threadId, supported);
      if (!uncertain && preflight !== undefined) {
        if (plan?.notice?.key !== preflight.noticeKey) return yield* attachmentsChanged();
        if (supported) {
          const peer = yield* links
            .resolve(handoff.environmentId)
            .pipe(Effect.orElseSucceed(() => undefined));
          if (peer?.capabilities.threadHandoffAttachments !== true)
            return yield* attachmentsChanged();
        }
      }
      const projectId =
        handoff.sentScratch !== undefined
          ? undefined
          : (handoff.projectId ??
            (yield* remoteProject(scope, handoff.environmentId, thread, undefined)));
      const project = yield* projects.getById(thread.projectId).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.orElseSucceed(() => undefined),
      );
      const cwd = thread.worktreePath ?? project?.workspaceRoot;
      // The other repositories the thread works in: its task folder's worktrees, or the
      // project's folders when it runs in the project folder itself. A retry confirming an
      // import skips them: the attempt that sent it already found them clean.
      const taskFolder =
        projectId === undefined || thread.worktreePath === null || handoff.confirmingImport === true
          ? null
          : yield* taskFolders
              .find(thread.worktreePath)
              .pipe(
                Effect.mapError(
                  (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
                ),
              );
      const trackedFolders =
        projectId === undefined || handoff.confirmingImport === true
          ? []
          : taskFolder !== null
            ? taskFolder.repositories.map(({ worktreePath, name }) => ({
                path: worktreePath,
                name,
              }))
            : project !== undefined && cwd === project.workspaceRoot
              ? yield* projectFolders({
                  workspaceRoot: project.workspaceRoot,
                  trackedFolders: project.trackedFolders ?? [],
                }).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                )
              : [];
      const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-handoff-" }).pipe(
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "failed",
              message: "No temp space for the move.",
              cause,
            }),
        ),
      );
      const subagents = yield* subagentsOf(threadId);
      const checkouts = new Map<string, string>();
      for (const { child } of subagents.listed.toReversed()) {
        if (
          child?.worktreePath != null &&
          child.worktreePath !== cwd &&
          !checkouts.has(child.worktreePath)
        ) {
          checkouts.set(
            child.worktreePath,
            movedBranch(handoff.handoffId, checkouts.size, child.branch),
          );
        }
      }
      const requested = [
        // Earlier versions could save a name twice.
        ...[...new Set(thread.movedSubagentBranches)].map((branch) => ({ branch })),
        ...[...checkouts].map(([cwd, branch]) => ({ cwd, branch })),
      ];
      // A retry still confirms the import it sent when the checkout is gone since.
      const orSentBundle = <E>(error: E) =>
        handoff.sentBundle === undefined ? Effect.fail(error) : Effect.undefined;
      const uploadScratch = Effect.gen(function* () {
        if (project === undefined) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "The No project folder is unavailable.",
          });
        }
        const archive = yield* HandoffScratch.pack(
          project.workspaceRoot,
          thread.worktreePath,
          tempDir,
        ).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.provideService(VcsProcess.VcsProcess, processes),
        );
        // The other machine refuses this too; asking first sends it nothing.
        const link = yield* links
          .get(handoff.environmentId)
          .pipe(Effect.orElseSucceed(Option.none));
        if (archive.hasFiles && Option.isSome(link) && link.value.access !== "full-access") {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: HandoffScratch.FILES_NEED_FULL_ACCESS,
          });
        }
        return yield* upload(scope, handoff.environmentId, archive);
      });
      let scratch = handoff.sentScratch;
      if (projectId === undefined && scratch === undefined) scratch = yield* uploadScratch;
      const packed =
        projectId === undefined || cwd === undefined
          ? undefined
          : yield* git
              .pack({
                cwd,
                handoffId: handoff.handoffId,
                outDir: tempDir,
                trackedFolders,
                extras: requested,
              })
              .pipe(
                // A folder outside git is refused too: moving only the conversation leaves its files behind.
                Effect.mapError(
                  (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
                ),
                Effect.catch(orSentBundle),
              );
      const uploaded: NonNullable<typeof handoff.sentBundle> | undefined =
        cwd === undefined || packed === undefined
          ? undefined
          : yield* upload(scope, handoff.environmentId, packed).pipe(
              Effect.flatMap((attachmentId) =>
                repositoryIdentities.resolve(cwd).pipe(
                  Effect.orElseSucceed(() => null),
                  Effect.map((identity) => ({
                    attachmentId,
                    branch: packed.branch,
                    tip: packed.tip,
                    snapshot: packed.snapshot,
                    repository: {
                      rootCommit: packed.rootCommit,
                      ...(identity === null ? {} : { canonicalKey: identity.canonicalKey }),
                    },
                    ...(packed.lfs ? { lfs: true as const } : {}),
                    subagentBranches: packed.extras.flatMap(({ branch, commit, lfs }) =>
                      commit === null
                        ? []
                        : [{ branch, commit, ...(lfs ? { lfs: true as const } : {}) }],
                    ),
                  })),
                ),
              ),
              Effect.catch(orSentBundle),
            );
      const sent = uploaded ?? handoff.sentBundle;
      const continuation =
        handoff.continuationPrompt ??
        (sent === undefined && scratch === undefined
          ? "This thread was moved here with its conversation. Continue where it left off."
          : DEFAULT_CONTINUATION);
      let sentAttachments = handoff.sentAttachments;
      if (supported && sentAttachments === undefined && plan !== undefined) {
        yield* requireActive;
        sentAttachments = yield* uploadAttachments(scope, handoff.environmentId, plan.files);
      }
      const legacyConversation = supported ? undefined : yield* conversation(threadId);
      const available = new Set(sentAttachments?.map(({ id }) => id));
      const history = (plan?.history ?? []).flatMap((message) => {
        const attachmentIds = message.attachmentIds?.filter((id) => available.has(id)) ?? [];
        return message.text.trim() === "" && attachmentIds.length === 0
          ? []
          : [{ ...message, attachmentIds }];
      });
      const now = DateTime.formatIso(yield* DateTime.now);
      const withReports = (reports: ReadonlyArray<string>) =>
        legacyConversation?.(reports) ??
        withSubagentReports(
          [...history],
          reports.map((text) => ({ role: "assistant", text, createdAt: now })),
        );
      const runtimeMode = yield* modeWithinLink(handoff.environmentId, thread.runtimeMode);
      const argsFor = (extras: ReadonlyArray<HandoffGit.HandoffExtra>) => {
        const subagentBranches = extras.flatMap(({ branch, commit }) =>
          commit === null ? [] : [{ branch, commit }],
        );
        const lfsNotice = sent?.lfs
          ? ` Git LFS files in this checkout arrived as pointers. ${LFS_DOWNLOAD_GUIDANCE}`
          : extras.some((extra) => extra.commit !== null && extra.lfs)
            ? ` Some moved subagent branches contain Git LFS pointers. ${LFS_DOWNLOAD_GUIDANCE}`
            : "";
        return {
          source: {
            environmentId: hereId,
            threadId,
            handoffId: handoff.handoffId,
          },
          ...(projectId === undefined ? {} : { projectId }),
          title: importTitle(thread.title),
          modelSelection: thread.modelSelection,
          runtimeMode,
          interactionMode: thread.interactionMode,
          messages: withReports(subagentReports(subagents, extras)),
          continuationPrompt: continuation.slice(0, 120_000 - lfsNotice.length) + lfsNotice,
          ...(subagentBranches.length === 0 ? {} : { subagentBranches }),
          ...(sent === undefined
            ? {}
            : {
                bundle: {
                  attachmentId: sent.attachmentId,
                  branch: sent.branch,
                  tip: sent.tip,
                  snapshot: sent.snapshot,
                  ...(sent.repository === undefined ? {} : { repository: sent.repository }),
                },
              }),
        };
      };
      const extras: ReadonlyArray<HandoffGit.HandoffExtra> =
        packed !== undefined && uploaded !== undefined
          ? packed.extras
          : requested.map((extra) => ({
              ...extra,
              uncommitted: false,
              commit: null,
              ...sent?.subagentBranches?.find(({ branch }) => branch === extra.branch),
            }));
      const importArgs = argsFor(extras);
      const importWith = (
        args: typeof importArgs & {
          readonly group?: ThreadGroup;
          readonly toolOverrides?: ThreadToolOverrides;
          readonly pin?: OrchestratorMcpThreadImportInput["pin"];
        },
      ) =>
        // Suspended: a resend names the newest upload of the folder.
        Effect.suspend(() =>
          forwarding.call(scope, ProjectToolkit.tools.t3_thread_import, handoff.environmentId, {
            ...args,
            ...(scratch === undefined ? {} : { scratch }),
            ...(sentAttachments === undefined ? {} : { conversationAttachments: sentAttachments }),
          }),
        );
      const newerArgs = {
        ...(thread.group ? { group: thread.group } : {}),
        ...(thread.toolOverrides === undefined ? {} : { toolOverrides: thread.toolOverrides }),
        ...(thread.pinnedAt
          ? { pin: { pinnedAt: thread.pinnedAt, orderKey: thread.pinOrderKey ?? null } }
          : {}),
      };
      // An older peer refuses arguments it does not know. Resend without the ones it named.
      const importThere = importWith({ ...importArgs, ...newerArgs }).pipe(
        Effect.catchIf(
          (error) =>
            Object.keys(newerArgs).some((name) => refusesArgument(error, name)) ||
            (importArgs.subagentBranches !== undefined &&
              refusesArgument(error, "subagentBranches")),
          (error) => {
            const { group, toolOverrides, pin } = newerArgs;
            return importWith({
              ...(refusesArgument(error, "subagentBranches")
                ? argsFor(extras.map(staysBehind))
                : importArgs),
              ...(group && !refusesArgument(error, "group") ? { group } : {}),
              ...(toolOverrides && !refusesArgument(error, "toolOverrides")
                ? { toolOverrides }
                : {}),
              ...(pin && !refusesArgument(error, "pin") ? { pin } : {}),
            });
          },
        ),
      );
      // Persist the fence before sending an import whose reply may be lost.
      if (handoff.confirmingImport !== true) {
        yield* move(
          {
            ...handoff,
            confirmingImport: true,
            ...(sent === undefined ? {} : { sentBundle: sent }),
            ...(scratch === undefined ? {} : { sentScratch: scratch }),
            ...(sentAttachments === undefined ? {} : { sentAttachments }),
          },
          "confirming-import",
        ).pipe(
          Effect.tap(() => Effect.sync(() => recovering.set(threadId, handoff.handoffId))),
          Effect.uninterruptible,
        );
      } else if (uploaded !== undefined) {
        // A later retry may find the checkout gone, and must not name an upload dropped since.
        yield* move(
          { ...handoff, sentBundle: uploaded },
          `replace-bundle:${uploaded.attachmentId}`,
        ).pipe(Effect.uninterruptible);
      }
      yield* requireActive;
      let reply = yield* Effect.result(importThere);
      // The upload is gone there, as after a restart. A lost reply alone sends nothing again: the
      // thread may be there already, and the folder may be gone here.
      const replacements = scratchReplacements.get(handoff.handoffId) ?? 0;
      if (
        scratch !== undefined &&
        reply._tag === "Failure" &&
        reply.failure.code === "orchestration_error" &&
        wantsNewUpload(reply.failure) &&
        replacements < MAX_SCRATCH_REPLACEMENTS
      ) {
        uncertain = true;
        scratchReplacements.set(handoff.handoffId, replacements + 1);
        yield* requireActive;
        const replacement = yield* uploadScratch;
        scratch = replacement;
        yield* move(
          { ...handoff, confirmingImport: true, sentScratch: replacement },
          `replace-scratch:${replacement}`,
        ).pipe(Effect.uninterruptible);
        yield* requireActive;
        reply = yield* Effect.result(importThere);
      }
      if (
        reply._tag === "Failure" &&
        reply.failure.code === "orchestration_error" &&
        wantsNewUpload(reply.failure) &&
        sentAttachments?.length &&
        plan !== undefined &&
        plan.notice?.key === preflight?.noticeKey &&
        plan.files.size === sentAttachments.length &&
        sentAttachments.every(
          ({ id, sizeBytes }) => plan.files.get(id)?.attachment.sizeBytes === sizeBytes,
        )
      ) {
        uncertain = true;
        yield* requireActive;
        const replacement = yield* uploadAttachments(scope, handoff.environmentId, plan.files);
        sentAttachments = replacement;
        yield* move(
          {
            ...handoff,
            confirmingImport: true,
            sentAttachments: replacement,
            ...(sent === undefined ? {} : { sentBundle: sent }),
            ...(scratch === undefined ? {} : { sentScratch: scratch }),
          },
          `replace-attachments:${replacement[0]?.uploadId}`,
        ).pipe(Effect.uninterruptible);
        yield* requireActive;
        reply = yield* Effect.result(importThere);
      }
      if (reply._tag === "Success") return reply.success;
      if (reply.failure.code === "orchestration_error") {
        uncertain = true;
        yield* requireActive;
        const again = yield* Effect.result(importThere);
        if (again._tag === "Success") return again.success;
        if (reasonRefusedForGood(again.failure) === null) return yield* fromRemote(reply.failure);
        reply = again;
      }
      // An import sent before this one may still be on its way, so an answer that only tells how
      // things are now (no such thread, a lost link) does not release this thread. Older peers
      // give no other, and the user can still keep the thread here.
      uncertain =
        reasonRefusedForGood(reply.failure) === null &&
        (handoff.confirmingImport === true || ALREADY_IMPORTED_REFUSAL.test(reply.failure.message));
      return yield* fromRemote(reply.failure);
    }).pipe(Effect.scoped, Effect.result);
    if (result._tag === "Failure") {
      if (uncertain || stale) return yield* result.failure;
      yield* failMove(
        threadId,
        "departing",
        {
          state: "failed",
          handoffId: handoff.handoffId,
          environmentId: handoff.environmentId,
          label: handoff.label,
          lastError: result.failure.message,
        },
        handoff.handoffId,
      );
      stopRecovering();
      return yield* result.failure;
    }
    const departed: OrchestrationV2ThreadHandoff = {
      state: "departed",
      handoffId: handoff.handoffId,
      environmentId: handoff.environmentId,
      label: handoff.label,
      threadId: result.success.threadId,
    };
    yield* move(departed, "departed");
    stopRecovering();
    return departed;
  });

  // A turn ending mid-move, or the startup sweep, would otherwise pack and send a second time.
  const departing = new Set<string>();
  const depart = Effect.fn("ThreadHandoff.departCurrent")(function* (threadId: ThreadId) {
    const { thread } = yield* threads.getThreadRecords(threadId, []).pipe(
      Effect.mapError(
        (cause) =>
          new ThreadHandoffError({
            reason: "not_found",
            message: "The thread was not found.",
            cause,
          }),
      ),
    );
    const handoff = thread.handoff;
    if (handoff?.state !== "departing") {
      recovering.delete(threadId);
      return handoff;
    }
    const { handoffId } = handoff;
    if (departing.has(handoffId)) return undefined;
    departing.add(handoffId);
    return yield* departOnce(thread, handoff).pipe(
      Effect.ensuring(Effect.sync(() => departing.delete(handoffId))),
    );
  });

  /** Background subagents outlive their turn and still change the checkout a move would pack. */
  const subagentsStillWork = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(
      Effect.map(
        (shell) => shell?.pendingBackgroundTasks?.some((task) => task.kind === "subagent") ?? false,
      ),
      Effect.orElseSucceed(() => false),
    );

  const options: ThreadHandoff["Service"]["options"] = Effect.fn("ThreadHandoff.options")(
    function* (threadId) {
      const records = yield* threads.getThreadRecords(threadId, []).pipe(
        Effect.mapError(
          (cause) =>
            new ThreadHandoffError({
              reason: "not_found",
              message: "The thread was not found.",
              cause,
            }),
        ),
      );
      const listed = yield* links.list.pipe(
        Effect.mapError(
          (cause) => new ThreadHandoffError({ reason: "failed", message: cause.message, cause }),
        ),
      );
      const cwd =
        records.thread.worktreePath ??
        (yield* projects.getById(records.thread.projectId).pipe(
          Effect.map((project) => Option.getOrUndefined(project)?.workspaceRoot),
          Effect.orElseSucceed(() => undefined),
        ));
      // The move would refuse it once accepted, so no destination is offered.
      const notGit = cwd !== undefined && !(yield* git.canPack(cwd));
      const scratch =
        notGit &&
        records.thread.worktreePath !== null &&
        (yield* managedFolders.isScratchProject(records.thread.projectId));
      const { projectId, worktreePath } = records.thread;
      const hasFiles =
        scratch && listed.some((link) => link.access !== "full-access")
          ? yield* Effect.gen(function* () {
              const project = yield* Effect.flatten(
                Effect.map(projects.getById(projectId), Effect.fromOption),
              );
              const tempDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-handoff-" });
              return yield* HandoffScratch.contents(project.workspaceRoot, worktreePath, tempDir);
            }).pipe(
              Effect.scoped,
              Effect.map((found) => found.hasFiles),
              // The move itself says what is wrong with the folder.
              Effect.orElseSucceed(() => false),
              Effect.provideService(FileSystem.FileSystem, fileSystem),
              Effect.provideService(Path.Path, path),
              Effect.provideService(VcsProcess.VcsProcess, processes),
            )
          : false;
      const options = yield* Effect.forEach(
        listed,
        (link) =>
          Effect.gen(function* () {
            const destination = {
              environmentId: link.environmentId,
              label: link.label,
              ...(link.threadHandoffAttachments === true
                ? { attachmentReceiving: true as const }
                : {}),
            };
            if (link.status !== "reachable" || link.access === "read-only") {
              return {
                ...destination,
                projectId: null,
                reason:
                  link.status === "expired"
                    ? "The link expired."
                    : link.status !== "reachable"
                      ? "Not answering right now."
                      : "This link is read-only, so nothing can be moved over it.",
              };
            }
            if (scratch) {
              const refused = hasFiles && link.access !== "full-access";
              return {
                ...destination,
                projectId: null,
                reason: refused ? HandoffScratch.FILES_NEED_FULL_ACCESS : null,
              };
            }
            if (notGit) {
              return {
                ...destination,
                projectId: null,
                reason:
                  "This thread's folder is not a Git repository with a commit, so it cannot move.",
              };
            }
            return yield* inspectRemoteProject(
              scopeFor(records.thread),
              link.environmentId,
              records.thread.projectId,
            ).pipe(
              Effect.map((match) => ({ ...destination, ...match })),
              Effect.catch((error) =>
                Effect.succeed({ ...destination, projectId: null, reason: error.message }),
              ),
            );
          }),
        { concurrency: 4 },
      );
      const legacy = (yield* attachmentPlan(threadId, false)).notice;
      if (legacy === undefined) return { options, scratch };
      const supported = (yield* attachmentPlan(threadId, true)).notice;
      return {
        options,
        scratch,
        attachments: { legacy, ...(supported === undefined ? {} : { supported }) },
      };
    },
  );

  const notFound = () =>
    new ThreadHandoffError({ reason: "not_found", message: "The thread was not found." });

  const requestCards = (threadId: ThreadId) =>
    threads
      .getThreadRecords(threadId, ["turnItems"], {
        turnItemTypes: ["handoff_request"],
        messageRoles: [],
      })
      .pipe(
        Effect.map((records) =>
          records.turnItems.flatMap((item) =>
            item.type === "handoff_request" && item.runId !== null && item.nodeId !== null
              ? [{ ...item, runId: item.runId, nodeId: item.nodeId }]
              : [],
          ),
        ),
        Effect.mapError(notFound),
      );
  type RequestCard = Effect.Success<ReturnType<typeof requestCards>>[number];

  const recordRequest = (
    card: Pick<
      RequestCard,
      "id" | "threadId" | "runId" | "nodeId" | "environmentId" | "label" | "projectId"
    > & { readonly continuationPrompt?: string | undefined },
    handoffStatus: RequestCard["handoffStatus"],
  ) =>
    threads
      .dispatch({
        type: "handoff_request.record",
        commandId: CommandId.make(`handoff-request:${card.id}:${handoffStatus}`),
        threadId: card.threadId,
        runId: card.runId,
        nodeId: card.nodeId,
        turnItemId: card.id,
        ...(card.environmentId === undefined ? {} : { environmentId: card.environmentId }),
        ...(card.label === undefined ? {} : { label: card.label }),
        ...(card.projectId === undefined ? {} : { projectId: card.projectId }),
        ...(card.continuationPrompt === undefined
          ? {}
          : { continuationPrompt: card.continuationPrompt }),
        handoffStatus,
      })
      .pipe(
        Effect.asVoid,
        Effect.mapError(
          (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
        ),
      );

  /** Ends requests still open, which a newer request or a move by other means replaces. */
  const closeOpenRequests = (threadId: ThreadId) =>
    requestCards(threadId).pipe(
      Effect.flatMap((cards) =>
        Effect.forEach(
          cards.filter((card) => card.handoffStatus === "pending"),
          (card) => recordRequest(card, "cancelled"),
          { discard: true },
        ),
      ),
    );

  const propose: ThreadHandoff["Service"]["propose"] = Effect.fn("ThreadHandoff.propose")(
    function* (scope, input) {
      if (scope.thread === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Only an agent running in a T3 thread can ask to move it.",
        });
      }
      const threadId = scope.thread.threadId;
      const records = yield* threads
        .getThreadRecords(threadId, ["runs"], { runStatuses: ThreadManagement.ACTIVE_RUN_STATUSES })
        .pipe(Effect.mapError(notFound));
      const thread = records.thread;
      if (thread.archivedAt !== null) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Unarchive the thread to move it.",
        });
      }
      // Moving on over a broader link would shed the limit this thread arrived with.
      if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: stillFenced(thread.id),
        });
      }
      const current = thread.handoff?.state ?? null;
      if (current === "pending" || current === "departing" || current === "departed") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: `This thread's move is already ${current}.`,
        });
      }
      // The card belongs to the turn that asks, as a link or secret request does.
      const run = ThreadManagement.latestActiveRun(records);
      if (
        run === undefined ||
        run.rootNodeId === null ||
        run.providerInstanceId !== scope.thread.providerInstanceId
      ) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Asking to move a thread requires an active run of that thread's own agent.",
        });
      }
      const suggested =
        input.environmentId === undefined
          ? undefined
          : yield* links.get(input.environmentId).pipe(
              Effect.map(Option.getOrUndefined),
              Effect.orElseSucceed(() => undefined),
            );
      const suggestion =
        input.environmentId === undefined
          ? {}
          : {
              environmentId: input.environmentId,
              ...(suggested === undefined ? {} : { label: suggested.label }),
              ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
            };
      const receiver =
        suggested === undefined
          ? undefined
          : yield* links
              .resolve(suggested.environmentId)
              .pipe(Effect.orElseSucceed(() => undefined));
      const omittedAttachments = (yield* attachmentPlan(
        threadId,
        receiver?.capabilities.threadHandoffAttachments === true || receiver === undefined,
      )).notice?.omitted;
      yield* closeOpenRequests(threadId);
      yield* recordRequest(
        {
          id: TurnItemId.make(
            `turn-item:handoff-request:${(yield* random.uuidV4()).replaceAll("-", "")}`,
          ),
          threadId,
          runId: run.id,
          nodeId: run.rootNodeId,
          ...suggestion,
          continuationPrompt: input.continuationPrompt,
        },
        "pending",
      );
      return { ...suggestion, ...(omittedAttachments === undefined ? {} : { omittedAttachments }) };
    },
  );

  const start: ThreadHandoff["Service"]["start"] = Effect.fn("ThreadHandoff.start")(
    function* (input) {
      const records = yield* threads
        .getThreadRecords(input.threadId, ["runs"])
        .pipe(Effect.mapError(notFound));
      const thread = records.thread;
      if (thread.archivedAt !== null) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "Unarchive the thread to move it.",
        });
      }
      // Moving on over a broader link would shed the limit this thread arrived with.
      if (thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: stillFenced(thread.id),
        });
      }
      const current = thread.handoff?.state ?? null;
      if (current === "pending" || current === "departing" || current === "departed") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: `This thread's move is already ${current}.`,
        });
      }
      const request =
        input.turnItemId === undefined
          ? undefined
          : (yield* requestCards(input.threadId)).find((card) => card.id === input.turnItemId);
      if (input.turnItemId !== undefined && request?.handoffStatus !== "pending") {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This request to move the thread was already answered.",
        });
      }
      const link = (yield* links.list.pipe(Effect.orElseSucceed(() => []))).find(
        (candidate) => candidate.environmentId === input.environmentId,
      );
      if (link === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "That environment is not linked.",
        });
      }
      const supported = link.threadHandoffAttachments === true;
      const noticeKey = (yield* attachmentPlan(input.threadId, supported)).notice?.key;
      if (
        input.attachmentNoticeKey !== undefined &&
        noticeKey !== undefined &&
        noticeKey !== input.attachmentNoticeKey
      ) {
        return yield* attachmentsChanged();
      }
      // The project the agent named holds only for the machine it suggested.
      const projectHint =
        input.projectId ??
        (request?.environmentId === input.environmentId ? request.projectId : undefined);
      // Resolved once and kept, so a restart mid-move lands in the same project.
      const projectId = yield* remoteProject(
        scopeFor(thread),
        input.environmentId,
        thread,
        projectHint,
      );
      const handoffId = (yield* random.uuidV4()).replaceAll("-", "");
      const busy = records.runs.some((run) =>
        ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES.some((status) => status === run.status),
      );
      const base = {
        handoffId,
        environmentId: input.environmentId,
        label: link.label,
        projectId,
        attachmentPreflight: { supported, ...(noticeKey === undefined ? {} : { noticeKey }) },
        ...(request?.continuationPrompt === undefined
          ? {}
          : { continuationPrompt: request.continuationPrompt }),
      };
      // Once the move starts, the server owns it even if the client stops waiting.
      return yield* Effect.gen(function* () {
        if (busy) {
          // The agent that asked is still in its turn; anything else the user stops first.
          if (request === undefined) {
            return yield* new ThreadHandoffError({
              reason: "refused",
              message: "The thread is running a turn. Stop it, then move it.",
            });
          }
          const pending: OrchestrationV2ThreadHandoff = {
            state: "pending",
            ...base,
            acceptedAt: DateTime.formatIso(yield* DateTime.now),
          };
          yield* setHandoff(input.threadId, current, pending, "pending", undefined, request.id);
          // The turn may have ended while the other machine was asked about its projects.
          yield* settle(input.threadId);
          const settled = yield* threads
            .getThreadRecords(input.threadId, [])
            .pipe(Effect.mapError(notFound));
          if (settled.thread.handoff === undefined) {
            return yield* new ThreadHandoffError({
              reason: "refused",
              message: "A message sent in the meantime keeps this thread here.",
            });
          }
          return settled.thread.handoff;
        }
        if (yield* subagentsStillWork(input.threadId)) {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: SUBAGENTS_STILL_WORK,
          });
        }
        const moving: OrchestrationV2ThreadHandoff = { state: "departing", ...base };
        yield* setHandoff(input.threadId, current, moving, "departing", undefined, request?.id);
        if (request === undefined) {
          yield* closeOpenRequests(input.threadId).pipe(Effect.ignoreCause({ log: true }));
        }
        return (yield* depart(input.threadId)) ?? moving;
      }).pipe(Effect.forkIn(handoffs), Effect.flatMap(Fiber.join));
    },
  );

  const cancel: ThreadHandoff["Service"]["cancel"] = Effect.fn("ThreadHandoff.cancel")(
    function* (input) {
      if (input.turnItemId !== undefined) {
        const request = (yield* requestCards(input.threadId)).find(
          (card) => card.id === input.turnItemId,
        );
        if (request?.handoffStatus !== "pending") {
          return yield* new ThreadHandoffError({
            reason: "refused",
            message: "This request to move the thread was already answered.",
          });
        }
        return yield* recordRequest(request, "declined");
      }
      const { thread } = yield* threads
        .getThreadRecords(input.threadId, [])
        .pipe(Effect.mapError(notFound));
      const handoff = thread.handoff;
      // A move whose import reply was lost can stay unconfirmed for good, as when the link was
      // paired again meanwhile. Giving up releases this copy; the one there may exist.
      const unconfirmed = handoff?.state === "departing" && handoff.confirmingImport === true;
      if (
        handoff === undefined ||
        (handoff.state !== "pending" && handoff.state !== "failed" && !unconfirmed) ||
        (input.handoffId !== undefined && handoff.handoffId !== input.handoffId)
      ) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This thread has no move to cancel.",
        });
      }
      yield* setHandoff(
        input.threadId,
        handoff.state,
        null,
        unconfirmed ? "cancel-unconfirmed" : handoff.state === "failed" ? "dismiss" : "cancel",
        handoff.handoffId,
      );
      recovering.delete(input.threadId);
    },
  );

  const adopt: ThreadHandoff["Service"]["adopt"] = Effect.fn("ThreadHandoff.adopt")(
    function* (threadId) {
      const { thread } = yield* threads
        .getThreadRecords(threadId, [])
        .pipe(Effect.mapError(notFound));
      if (!isMovedThreadId(thread.id) || thread.linkOrigin === undefined) {
        return yield* new ThreadHandoffError({
          reason: "refused",
          message: "This thread was not moved here from a linked environment.",
        });
      }
      yield* threads
        .dispatch({
          type: "thread.link-origin.adopt",
          commandId: CommandId.make(`command:handoff:${threadId}:adopt`),
          threadId,
        })
        .pipe(
          Effect.asVoid,
          Effect.mapError(
            (error) => new ThreadHandoffError({ reason: "refused", message: error.message }),
          ),
        );
    },
  );

  /** A pending move whose turn ended departs; one a restart cut short is settled. */
  const settle = Effect.fn("ThreadHandoff.settle")(
    function* (threadId: ThreadId) {
      // Every ended turn settles its thread; read history only when a move is pending.
      const shell = yield* threads.getThreadRecords(threadId, []);
      if (shell.thread.handoff === undefined) return;
      if (shell.thread.handoff.state === "pending") {
        const records = yield* threads.getThreadRecords(threadId, ["runs", "messages"], {
          messageRoles: ["user"],
        });
        const handoff = records.thread.handoff;
        if (handoff?.state !== "pending") return;
        const live = records.runs.some(
          (run) =>
            run.status === "running" ||
            run.status === "starting" ||
            run.status === "waiting" ||
            run.status === "preparing",
        );
        if (live) return;
        // Someone wrote after the user accepted, steered into the turn or queued
        // after it: new instructions win. That is the user, or an agent the
        // user works through, such as an orchestrator.
        const asked =
          (handoff.acceptedAt === undefined
            ? undefined
            : Option.getOrUndefined(DateTime.make(handoff.acceptedAt))) ??
          records.runs.at(-1)?.requestedAt;
        const writtenSince = records.messages.some(
          (message) => asked !== undefined && DateTime.isGreaterThan(message.createdAt, asked),
        );
        if (writtenSince || records.runs.some((run) => run.status === "queued")) {
          yield* setHandoff(threadId, "pending", null, "cancel-by-user", handoff.handoffId);
          return;
        }
        if (yield* subagentsStillWork(threadId)) {
          const { acceptedAt: _a, projectId: _p, continuationPrompt: _c, ...failed } = handoff;
          yield* failMove(
            threadId,
            "pending",
            { ...failed, state: "failed", lastError: SUBAGENTS_STILL_WORK },
            handoff.handoffId,
          );
          return;
        }
        const { acceptedAt: _accepted, ...moving } = handoff;
        yield* setHandoff(threadId, "pending", { ...moving, state: "departing" }, "departing");
      }
      const now = yield* threads.getThreadRecords(threadId, []);
      if (now.thread.handoff?.state === "departing") {
        yield* depart(threadId).pipe(Effect.ignoreCause({ log: true }));
      }
    },
    Effect.ignoreCause({ log: true }),
  );

  const start_: ThreadHandoff["Service"]["start_"] = () =>
    forkParked(
      Effect.gen(function* () {
        const snapshot = yield* projections.getPendingHandoffSnapshot().pipe(Effect.option);
        // Moves a restart cut short, or that were waiting for a turn that ended meanwhile.
        yield* Effect.forEach(
          Option.getOrUndefined(snapshot)?.threadIds ?? [],
          (threadId) => settle(threadId).pipe(Effect.forkIn(handoffs)),
          { discard: true },
        );
        // Turns that ended from the snapshot on, during that sweep included, still settle.
        const ended = Option.match(snapshot, {
          onNone: () => threads.streamReactorEvents("lifecycle"),
          onSome: ({ snapshotSequence }) =>
            threads.streamReactorEvents("lifecycle", snapshotSequence),
        });
        yield* ended.pipe(
          Stream.filter(
            (event) =>
              (event.type === "run.updated" &&
                ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(
                  event.payload.status,
                )) ||
              // The sweep above skips archived threads, so their moves resume once unarchived.
              event.type === "thread.unarchived",
          ),
          Stream.map((event) => event.threadId),
          Stream.merge(
            Stream.tick("30 seconds").pipe(
              Stream.flatMap(() => Stream.fromIterable([...recovering.keys()])),
            ),
          ),
          // Each thread settles on its own fiber: one stalled move must not hold up the others.
          Stream.runForEach((threadId) => settle(threadId).pipe(Effect.forkIn(handoffs))),
        );
      }).pipe(Effect.ignoreCause({ log: true })),
    );

  return ThreadHandoff.of({ options, propose, start, cancel, adopt, start_, settle });
});

export const layer = Layer.effect(ThreadHandoff, make);
