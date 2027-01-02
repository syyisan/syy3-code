import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import {
  DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT,
  IssueTrackerKind,
  ProjectId,
  ServerSettingsError,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";
import * as Stream from "effect/Stream";
import { DurableDeferred, WorkflowEngine as DurableWorkflowEngine } from "effect/workflow";
import * as TestClock from "effect/testing/TestClock";

import { checkTriggers, daily, every, Tick, webhook, WebhookRequest } from "./triggers.ts";
import { issues, pullRequests } from "./forgeApi.ts";
import { cancel, layerEngineLink, layerKeyValues, runs, signalAll, start } from "./stepServices.ts";
import {
  engineWorkflow,
  layerDefinition,
  wakeOf,
  type InRun,
  invoke,
  skip,
  sleep,
  step,
  stop,
  tags,
  text,
  title,
  wait,
  within,
  subject,
  workflow,
  type WorkflowDefinition,
} from "./workflow.ts";
import {
  agentMessageId,
  type AgentResult,
  WorkflowAgentError,
  WorkflowAgents,
} from "./WorkflowAgents.ts";
import WorkflowsMigration from "../persistence/Migrations/133_Workflows.ts";
import WorkflowSkippedRunsMigration from "../persistence/Migrations/136_WorkflowSkippedRuns.ts";
import * as ServerSettings from "../serverSettings.ts";
import WorkflowRunTagsMigration from "../persistence/Migrations/138_WorkflowRunTags.ts";
import WorkflowMailSenderMigration from "../persistence/Migrations/141_WorkflowMailSender.ts";
import WorkflowPoolsMigration from "../persistence/Migrations/142_WorkflowPools.ts";
import WorkflowRunSubjectMigration from "../persistence/Migrations/143_WorkflowRunSubject.ts";
import WorkflowRunReferenceLookupMigration from "../persistence/Migrations/198_WorkflowRunReferenceLookup.ts";
import WorkflowRunTagIndexMigration from "../persistence/Migrations/145_WorkflowRunTagIndex.ts";
import WorkflowRunResultPreviewsMigration from "../persistence/Migrations/172_WorkflowRunResultPreviews.ts";
import WorkflowStepMessageMigration from "../persistence/Migrations/191_WorkflowStepMessage.ts";
import WorkflowOpenedRunReceiptsMigration from "../persistence/Migrations/196_WorkflowOpenedRunReceipts.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import * as WorkflowRuntime from "./WorkflowRuntime.ts";
import {
  Issue,
  PullRequest,
  pullRequestReferenceOf,
  unavailable,
  WorkflowForge,
  WorkflowForgeError,
} from "./WorkflowForge.ts";
import { issueReference, noteReference } from "./runReferences.ts";
import { agent, ask } from "./workflowAgent.ts";
import * as Workflows from "./Workflows.ts";
import * as WorkflowStore from "./WorkflowStore.ts";
import type { WorkflowRun, WorkflowRunStatus } from "./WorkflowStore.ts";

const once = { retry: { times: 0 } } as const;

/** Holds the `work` step of an `owned` run in `busy` mode until the test lets it go. */
interface Latch {
  readonly entered: Deferred.Deferred<void>;
  readonly release: Deferred.Deferred<void>;
  readonly cleaned: Deferred.Deferred<void>;
  /** Holds the `bad` step of a `sibling` run until the test lets it go. */
  readonly bad: Deferred.Deferred<void>;
}

/** A workflow whose `flaky` step fails until `failures` reaches zero, counting every execution. */
const definitions = (
  counts: Ref.Ref<Record<string, number>>,
  failures: Ref.Ref<number>,
  latch: Latch,
) => {
  const count = (name: string) =>
    Ref.updateAndGet(counts, (all) => ({ ...all, [name]: (all[name] ?? 0) + 1 })).pipe(
      Effect.map((all) => all[name]!),
    );
  return [
    workflow(
      "owned",
      {
        version: 1,
        payload: Schema.Struct({ mode: Schema.Literals(["finish", "stop", "hold", "busy"]) }),
        // Counted by how the run ended, and failing for as long as `failures` says.
        onEnd: (payload, end) =>
          Effect.gen(function* () {
            // The engine's setting for reading integers must not reach a cleanup either.
            if (yield* SqlClient.SafeIntegers) return yield* Effect.fail("SafeIntegers leaked");
            if (payload.mode === "busy") {
              // Says whether the step it cleans up after had finished.
              const all = yield* Ref.get(counts);
              yield* count(`end:busy:${all["work"] === 1 ? "after" : "before"} work`);
              return yield* Deferred.succeed(latch.cleaned, undefined);
            }
            const left = yield* Ref.getAndUpdate(failures, (rest) => Math.max(0, rest - 1));
            if (left > 0) return yield* Effect.fail("the machine would not go");
            yield* count(`end:${payload.mode}:${end.outcome}:${end.reason ?? ""}`);
          }),
      },
      (payload) =>
        Effect.gen(function* () {
          if (payload.mode === "busy") {
            yield* step(
              "work",
              { returns: Schema.Number },
              Effect.andThen(
                Effect.andThen(
                  Deferred.succeed(latch.entered, undefined),
                  Deferred.await(latch.release),
                ),
                count("work"),
              ),
            );
          }
          yield* step("take", { returns: Schema.Number, ...once }, count("take"));
          if (payload.mode === "stop") return yield* stop("no need");
          if (payload.mode === "hold") yield* wait("go", { returns: Schema.String });
        }),
    ),
    workflow(
      "flaky",
      {
        version: 1,
        payload: Schema.Struct({ id: Schema.String, settle: Schema.optional(Schema.Boolean) }),
        returns: Schema.String,
      },
      (payload) =>
        Effect.gen(function* () {
          if (payload.settle === true) {
            const tried = yield* step.try(
              "settled",
              { returns: Schema.Number },
              Effect.flatMap(
                Ref.getAndUpdate(failures, (left) => Math.max(0, left - 1)),
                (left) => (left > 0 ? Effect.fail("the dependency is down") : count("settled")),
              ),
            );
            return tried.outcome === "done" ? `settled ${tried.value}` : `gave up: ${tried.reason}`;
          }
          yield* step("before", { returns: Schema.Number, ...once }, count("before"));
          const attempt = yield* step(
            "flaky",
            { returns: Schema.Number, ...once },
            Effect.flatMap(
              Ref.getAndUpdate(failures, (left) => Math.max(0, left - 1)),
              (left) => (left > 0 ? Effect.fail("the dependency is down") : count("flaky")),
            ),
          );
          return `done on attempt ${attempt}`;
        }),
    ),
    /** Fails `bad` beside an open wait, as long as `failures` says. */
    workflow("sibling", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
      Effect.map(
        Effect.all(
          [
            step(
              "bad",
              { returns: Schema.Number, ...once },
              Effect.andThen(
                Effect.andThen(Deferred.await(latch.bad), count("bad tries")),
                Effect.flatMap(
                  Ref.getAndUpdate(failures, (left) => Math.max(0, left - 1)),
                  (left) => (left > 0 ? Effect.fail("the dependency is down") : count("bad")),
                ),
              ),
            ),
            wait("sib", { returns: Schema.String }),
          ],
          { concurrency: 2 },
        ),
        ([bad, sib]) => `${bad} ${Option.getOrElse(sib, () => "none")}`,
      ),
    ),
    /** Fails `bad` beside an open question, as long as `failures` says. */
    workflow("doubting", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
      Effect.map(
        Effect.all(
          [
            step(
              "bad",
              { returns: Schema.Number, ...once },
              Effect.andThen(
                Deferred.await(latch.bad),
                Effect.flatMap(
                  Ref.getAndUpdate(failures, (left) => Math.max(0, left - 1)),
                  (left) => (left > 0 ? Effect.fail("the dependency is down") : Effect.succeed(1)),
                ),
              ),
            ),
            ask("sure", { title: "Sure?", choices: ["Yes", "No"] }),
          ],
          { concurrency: 2 },
        ),
        ([bad, sure]) => `${bad} ${Option.isSome(sure) ? sure.value.choice : "none"}`,
      ),
    ),
    workflow(
      "review",
      {
        version: 1,
        payload: Schema.Struct({ change: Schema.String, timeout: Schema.optional(Schema.String) }),
        returns: Schema.String,
      },
      (payload) =>
        Effect.gen(function* () {
          yield* title(`review of ${payload.change}`);
          yield* sleep("settle", "1 millis");
          const [a, b] = yield* Effect.all(
            [
              step("check/a", { returns: Schema.Number, ...once }, count("check/a")),
              step("check/b", { returns: Schema.Number, ...once }, count("check/b")),
            ],
            { concurrency: 2 },
          );
          const verdict = yield* wait("verdict", {
            returns: Schema.Struct({ merge: Schema.Boolean }),
            channel: payload.change,
            ...(payload.timeout === undefined ? {} : { timeout: "0 millis" }),
          });
          if (Option.isNone(verdict)) return yield* stop("nobody answered");
          yield* step("after", { returns: Schema.Number, ...once }, count("after"));
          return `${a + b} checks, merge: ${verdict.value.merge}`;
        }),
    ),
    /** Reads a number from text, which its JSON Schema cannot say: any string fits that. */
    workflow("reading", { version: 1, payload: Schema.Struct({}), returns: Schema.Number }, () =>
      Effect.map(
        wait("count", { returns: Schema.FiniteFromString }),
        Option.getOrElse(() => -1),
      ),
    ),
    workflow(
      "broken",
      {
        version: 1,
        payload: Schema.Struct({
          how: Schema.Literals(["dies", "unstorable", "undefined", "nested"]),
        }),
      },
      (payload): Effect.Effect<unknown, never, InRun> => {
        if (payload.how === "dies") {
          return step(
            "dies",
            { returns: Schema.Void, ...once },
            Effect.die(new Error("null dereference")),
          );
        }
        if (payload.how === "undefined") {
          // No `returns`: read as JSON reads it, without the undefined fields.
          return Effect.map(
            step.try("void", { returns: Schema.Void, ...once }, Effect.void),
            (r) => ({ r, id: undefined, list: [undefined] }),
          );
        }
        if (payload.how === "nested") {
          return step(
            "nested",
            { returns: Schema.Json, ...once },
            Effect.succeed({ deep: [{ id: undefined }] } as unknown as Schema.Json),
          );
        }
        return Effect.asVoid(
          step("unstorable", { returns: Schema.Int, ...once }, Effect.succeed(1.5)),
        );
      },
    ),
    workflow("twice", { version: 1, payload: Schema.Struct({}) }, () =>
      Effect.gen(function* () {
        yield* step("same", { returns: Schema.Void, ...once }, Effect.void);
        yield* step("same", { returns: Schema.Void, ...once }, Effect.void);
      }),
    ),
    workflow("reserved", { version: 1, payload: Schema.Struct({}) }, () =>
      step("onEnd", { returns: Schema.Void, ...once }, Effect.void),
    ),
    ...[1, 2].map((version) =>
      workflow("versioned", { version, payload: Schema.Struct({}), returns: Schema.Number }, () =>
        Effect.succeed(version),
      ),
    ),
  ];
};

const kid = workflow(
  "kid",
  {
    version: 1,
    payload: Schema.Struct({ mode: Schema.Literals(["finish", "stop", "hold"]) }),
    returns: Schema.String,
  },
  (payload) =>
    Effect.gen(function* () {
      if (payload.mode === "stop") return yield* stop("nothing to do");
      if (payload.mode === "hold") yield* wait("go", { returns: Schema.String });
      return "grown";
    }),
);
const family = [
  kid,
  /** Runs a kid as part of itself and reports how the kid ended. */
  workflow(
    "parent",
    {
      version: 1,
      payload: Schema.Struct({ mode: Schema.Literals(["finish", "stop", "hold"]) }),
      returns: Schema.String,
    },
    (payload) =>
      Effect.map(invoke("kid", kid, payload), (ended) =>
        ended.outcome === "completed" ? ended.value : `${ended.outcome}: ${ended.reason}`,
      ),
  ),
  /** Invokes under a name a step of its own already has, or by a name and not the definition. */
  workflow(
    "clash",
    { version: 1, payload: Schema.Struct({ byName: Schema.optional(Schema.Boolean) }) },
    (payload) =>
      payload.byName === true
        ? // Files are not type-checked, so this is what one that passes a name does.
          invoke("child", "kid" as unknown as typeof kid, { mode: "finish" })
        : Effect.andThen(
            step("kid", { returns: Schema.Void, ...once }, Effect.void),
            invoke("kid", kid, { mode: "finish" }),
          ),
  ),
  /** Starts two kids and does not wait for them. */
  workflow(
    "spawner",
    { version: 1, payload: Schema.Struct({}), returns: Schema.Array(Schema.String) },
    () =>
      step(
        "spawn",
        { returns: Schema.Array(Schema.String), ...once },
        Effect.forEach(["one", "two"], (key) =>
          Effect.map(start(kid, { mode: "finish" }, { key: `spawned/${key}` }), (run) => run.runId),
        ),
      ),
  ),
  /** Two agents at once, the second with a minute to finish. */
  workflow("pair", { version: 1, payload: Schema.Struct({}), returns: Schema.String }, () =>
    Effect.map(
      Effect.all(
        [
          agent("left", { brief: "Left.", project: "p1" }),
          agent("right", { brief: "Right.", project: "p1", timeout: "1 minute" }),
        ],
        { concurrency: 2 },
      ),
      ([left, right]) => `${left.value} ${right.value}`,
    ),
  ),
];

const fix = workflow(
  "fix",
  {
    version: 1,
    payload: Schema.Struct({
      project: Schema.String,
      environment: Schema.optional(Schema.String),
      // Lands with a model of its own, which a continued thread cannot take.
      reshape: Schema.optional(Schema.Boolean),
      /** The address of the issue the fix is for. */
      issue: Schema.optional(Schema.String),
    }),
    returns: Schema.String,
  },
  (payload) =>
    Effect.gen(function* () {
      const written = yield* agent("write", {
        brief: "Write the fix.",
        project: payload.project,
        ...(payload.environment === undefined ? {} : { environment: payload.environment }),
        ...(payload.issue === undefined
          ? {}
          : { issue: { project: payload.project, url: payload.issue } }),
        returns: Schema.Struct({
          branch: Schema.String,
          commits: Schema.optional(Schema.Number.check(Schema.isGreaterThan(0))),
        }),
      });
      const answer = yield* ask("merge", {
        title: `Merge ${written.value.branch}?`,
        choices: [
          "Merge",
          "Leave",
          {
            value: "Request changes",
            description: "Return the patch for review",
            requireReason: true,
          },
        ],
        links: [{ label: "Review checklist", url: "https://example.com/checklist" }],
        data: { branch: written.value.branch },
      });
      if (Option.isNone(answer) || answer.value.choice !== "Merge") return yield* stop("left");
      const landed = yield* agent("land", {
        brief: "Land it.",
        thread: written.thread,
        ...(payload.reshape === true ? { model: { instanceId: "codex", model: "gpt" } } : {}),
      });
      return `${written.value.branch}: ${landed.value}`;
    }),
);

/** Waits at a gate with others, until whoever keeps it lets everyone through. */
const gate = workflow(
  "gate",
  { version: 1, payload: Schema.Struct({ gate: Schema.String }), returns: Schema.String },
  (payload) =>
    Effect.map(
      wait("through", { returns: Schema.String, channel: payload.gate }),
      Option.getOrElse(() => "never"),
    ),
);
const control = [
  gate,
  /** Looks at the runs at the gates, lets one gate's through, or sends one run away. */
  workflow(
    "keeper",
    {
      version: 1,
      payload: Schema.Struct({
        act: Schema.Literals(["look", "page", "open", "dismiss", "leave"]),
      }),
      returns: Schema.Json,
    },
    (payload, run) =>
      step(
        "act",
        { returns: Schema.Json, ...once },
        Effect.gen(function* () {
          if (payload.act === "page") {
            const keys: Array<string> = [];
            let before: string | undefined;
            let pages = 0;
            while (true) {
              const page = yield* runs({ workflow: gate, keyPrefix: "visit/", limit: 2, before });
              pages++;
              keys.push(...page.map((visit) => visit.key));
              if (page.length < 2) break;
              before = page.at(-1)!.id;
            }
            return { pages, keys: keys.toSorted() };
          }
          const waiting = yield* runs({ workflow: gate, keyPrefix: "visit/" });
          if (payload.act === "open") return yield* signalAll({ channel: "north" }, "go on");
          if (payload.act === "leave") return yield* Effect.as(cancel(run.id, "done here"), null);
          if (payload.act === "dismiss") {
            const last = waiting.find((visit) => visit.key === "visit/3");
            return yield* Effect.as(cancel(last?.id ?? "", "the gate is closed"), null);
          }
          return waiting.map((visit) => `${visit.key} ${visit.status}`).toSorted();
        }),
      ),
  ),
  /** Gives the job to a second agent when the first one fails, and says how it went. */
  workflow(
    "fallback",
    {
      version: 1,
      payload: Schema.Struct({
        project: Schema.String,
        environment: Schema.optional(Schema.String),
        timeout: Schema.optional(Schema.Literal("1 minute")),
        /** Says which thread the first agent's failure came back with. */
        thread: Schema.optional(Schema.Boolean),
      }),
      returns: Schema.String,
    },
    (payload) =>
      Effect.gen(function* () {
        const output = Schema.Struct({ head: Schema.String });
        const first = yield* agent.try("first", {
          brief: "Fix it.",
          project: payload.project,
          returns: output,
          ...(payload.environment === undefined ? {} : { environment: payload.environment }),
          ...(payload.timeout === undefined ? {} : { timeout: payload.timeout }),
        });
        if (first.outcome === "done") return first.value.head;
        const second = yield* agent.try("second", {
          brief: "Fix it.",
          project: "p1",
          returns: output,
        });
        if (second.outcome === "failed") return yield* stop(second.reason);
        const where = payload.thread === true ? ` in ${first.thread?.threadId ?? "no thread"}` : "";
        return `${second.value.head} after: ${first.reason}${where}`;
      }),
  ),
];

type Started = Parameters<WorkflowAgents["Service"]["start"]>[0];

/** Agents the test plays: it sees each turn start and decides how that turn ends. */
const fakeAgents = () => {
  const turns = new Map<
    string,
    { started: Deferred.Deferred<Started>; ended: Deferred.Deferred<AgentResult> }
  >();
  const interrupted: Array<{
    readonly threadId: string;
    readonly environment?: string | undefined;
    readonly turnId?: string | undefined;
  }> = [];
  let threads = 0;
  let refusals = 0;
  const unreadable = new Set<string>();
  const unanswered = new Set<string>();
  const unstartable = new Set<string>();
  const turn = (key: string) => {
    const known = turns.get(key);
    if (known !== undefined) return known;
    const made = {
      started: Deferred.makeUnsafe<Started>(),
      ended: Deferred.makeUnsafe<AgentResult>(),
    };
    turns.set(key, made);
    return made;
  };
  return {
    service: WorkflowAgents.of({
      start: (input) =>
        Effect.gen(function* () {
          // The engine's own setting for reading integers must not reach what a step calls.
          if (yield* SqlClient.SafeIntegers) {
            return yield* new WorkflowAgentError({ reason: "SafeIntegers leaked into a step" });
          }
          if (input.project === "nowhere" || unstartable.delete(input.key)) {
            return yield* new WorkflowAgentError({ reason: "No project is registered there." });
          }
          yield* Deferred.succeed(turn(input.key).started, input);
          // As the threads do: the issue a thread is linked to is what its step touched.
          if (input.issue !== undefined && "url" in input.issue) {
            yield* noteReference({
              kind: "issue",
              key: input.issue.url,
              address: { url: input.issue.url },
              title: "",
            });
          }
          return {
            threadId: input.thread ?? `thread-${++threads}`,
            turnId: input.key,
            ...(input.environment === undefined ? {} : { environment: input.environment }),
          };
        }),
      result: (started) => {
        const once = (keys: Set<string>) =>
          [...keys].some((key) => started.turnId.endsWith(`/${key}`) && keys.delete(key));
        if (once(unreadable)) {
          return Effect.fail(new WorkflowAgentError({ reason: "the result could not be read" }));
        }
        return once(unanswered) ? Effect.never : Deferred.await(turn(started.turnId).ended);
      },
      // Counted per try, so a retry of the same stop uses up a refusal too.
      interrupt: (thread) =>
        Effect.gen(function* () {
          if (yield* SqlClient.SafeIntegers) {
            return yield* new WorkflowAgentError({ reason: "SafeIntegers leaked into a stop" });
          }
          if (refusals-- > 0) return yield* new WorkflowAgentError({ reason: "the link is down" });
          interrupted.push(thread);
          const ended =
            thread.turnId !== undefined && turns.has(thread.turnId)
              ? yield* Deferred.isDone(turns.get(thread.turnId)!.ended)
              : false;
          return ended ? ("ended" as const) : ("stopped" as const);
        }),
    }),
    interrupted,
    /** The next read of a turn with this key fails. */
    unreadableResult: (key: string) => {
      unreadable.add(key);
    },
    /** The next read of a turn with this key never answers, as one that is waited past. */
    unansweredResult: (key: string) => {
      unanswered.add(key);
    },
    /** The turn of `runId` with this key cannot be started. */
    unstartable: (runId: string, key: string) => {
      unstartable.add(`${runId}/${key}`);
    },
    /** Turns down the next `count` stops. */
    refuseStops: (count: number) => {
      refusals = count;
    },
    /** The turn of `runId` with this key, once it has been started. */
    started: (runId: string, key: string) => Deferred.await(turn(`${runId}/${key}`).started),
    end: (runId: string, key: string, result: Partial<AgentResult>) =>
      Deferred.succeed(turn(`${runId}/${key}`).ended, {
        ending: "completed" as const,
        detail: "",
        reply: "",
        ...result,
      }),
  };
};

/** While set, `nightly` turns down every tick, so its start fails. */
const ticks = { refused: false };
const triggered = [
  workflow(
    "nightly",
    {
      version: 1,
      payload: Tick.check(Schema.makeFilter(() => !ticks.refused || "not now")),
      returns: Schema.String,
      triggers: [every("1 hour")],
    },
    (tick) => Effect.succeed(tick.scheduledAt),
  ),
  workflow(
    "morning",
    { version: 1, payload: Tick, triggers: [daily("09:00", { weekdays: [1, 2, 3, 4, 5] })] },
    () => Effect.void,
  ),
  workflow(
    "inbound",
    {
      version: 1,
      payload: WebhookRequest,
      triggers: [
        webhook("push", {
          key: (request) =>
            request.headers["x-delivery"] ??
            (JSON.parse(request.body) as { readonly delivery?: string }).delivery,
        }),
      ],
    },
    (request) => (request.body === "ping" ? skip("only a ping") : Effect.succeed(request.body)),
  ),
];

const sorted = [
  /** Tags its run, then asks a question of the kind it was started with, or of none. */
  workflow(
    "sorter",
    {
      version: 1,
      payload: Schema.Struct({
        tags: Schema.Array(Schema.String),
        kind: Schema.optional(Schema.String),
      }),
      asks: { feature: "Feature wanted?", intended: "Bug or intended?" },
    },
    Effect.fn(function* (payload) {
      yield* tags(payload.tags);
      const question = { title: "Which way?", choices: ["Yes", "No"] } as const;
      yield* ask(
        "sort",
        payload.kind === undefined ? question : { ...question, kind: payload.kind },
      );
    }),
  ),
  /** Finds runs by their tag, or by the kind of question they have open. */
  workflow(
    "finder",
    {
      version: 1,
      payload: Schema.Struct({
        kind: Schema.optional(Schema.String),
        tag: Schema.optional(Schema.String),
      }),
      returns: Schema.Array(Schema.String),
    },
    (payload) =>
      step(
        "find",
        { returns: Schema.Array(Schema.String) },
        Effect.map(
          runs({
            workflow: "sorter",
            ...(payload.kind === undefined ? {} : { kind: payload.kind }),
            ...(payload.tag === undefined ? {} : { tag: payload.tag }),
          }),
          (found) => found.map((run) => `${run.key} ${run.tags.join("+")}`).toSorted(),
        ),
      ),
  ),
];

const PROJECT = "/home/me/app";
const triage = workflow(
  "triage",
  {
    version: 1,
    payload: Issue,
    returns: Schema.String,
    triggers: [issues.opened({ project: PROJECT, labels: ["bug"] })],
  },
  Effect.fn(function* (issue) {
    yield* step(
      "thank",
      { returns: Schema.Void },
      issues.comment(issue, `Looking at ${issue.title}.`),
    );
    return issue.displayKey;
  }),
);
const decodeIssue = Schema.decodeSync(Issue);
const land = workflow(
  "land",
  { version: 1, payload: Schema.Struct({ url: Schema.String }), returns: Schema.String },
  Effect.fn(function* (payload) {
    const standing = yield* pullRequests.wait(
      "checks",
      { project: PROJECT, url: payload.url },
      { until: "checks", timeout: "1 hour" },
    );
    return Option.match(standing, { onNone: () => "gave up", onSome: (at) => at.checks });
  }),
);
const issueAt = (key: string, createdAt: string) =>
  decodeIssue({
    projectId: "project-1",
    projectTitle: "app",
    tracker: "github",
    host: "github.com",
    scope: "me/app",
    key,
    displayKey: `#${key}`,
    title: `Issue ${key}`,
    url: `https://github.com/me/app/issues/${key}`,
    author: null,
    state: { name: "open", category: "open" },
    createdAt,
    updatedAt: createdAt,
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
  });
const decodePullRequest = Schema.decodeSync(PullRequest);
const pullRequestAt = (number: number, createdAt: string, updatedAt: string) =>
  decodePullRequest({
    provider: "github",
    host: "github.com",
    projectId: "project-1",
    projectTitle: "app",
    repository: "me/app",
    number,
    title: `Pull request ${number}`,
    url: `https://github.com/me/app/pull/${number}`,
    author: null,
    headBranch: `branch-${number}`,
    baseBranch: "main",
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 0,
    deletions: 0,
    createdAt,
    updatedAt,
    viewerReviewRequested: false,
    labels: [],
  });
/** A tracker that lists what the test put in it and remembers what was said. */
// The real trackers read the server's own tables, which do not decode under the engine's BigInts.
const asTheServerReads = <A>(answer: () => A) =>
  Effect.flatMap(SqlClient.SafeIntegers, (bigInts) =>
    bigInts
      ? Effect.fail(new WorkflowForgeError({ reason: "called with the engine's BigInts on" }))
      : Effect.sync(answer),
  );

const fakeForge = () => {
  const open: Array<Issue> = [];
  const unreadableIssueScopes = new Set<string>();
  const openPullRequests: Array<PullRequest> = [];
  const unreadablePullRequestRepositories = new Set<string>();
  const asked: Array<Parameters<WorkflowForge["Service"]["issues"]["list"]>[0]> = [];
  const comments: Array<string> = [];
  const listIssuePage = (query: Parameters<WorkflowForge["Service"]["issues"]["list"]>[0]) =>
    asTheServerReads(() => {
      asked.push(query);
      let incomplete = false;
      const entries: Array<Issue> = [];
      for (const issue of open) {
        if (unreadableIssueScopes.has(issue.scope)) {
          incomplete = true;
          continue;
        }
        entries.push(issue);
      }
      return { entries, incomplete };
    });
  const pullRequest = {
    state: "open",
    mergeability: "mergeable",
    url: "https://github.com/me/app/pull/7",
    checks: [{ name: "test", status: "pending", description: null, url: null }],
  };
  return {
    open,
    unreadableIssueScopes,
    openPullRequests,
    unreadablePullRequestRepositories,
    asked,
    comments,
    pullRequest,
    service: WorkflowForge.of({
      ...unavailable,
      pullRequests: {
        ...unavailable.pullRequests,
        // As the hosts list them: most recently updated first, a page at a time.
        listPage: (query) =>
          asTheServerReads(() => {
            const entries: Array<PullRequest> = [];
            const cursors: Record<string, string> = {};
            let incomplete = false;
            for (const repository of new Set(openPullRequests.map((pr) => pr.repository))) {
              if (query.cursors !== undefined && !(repository in query.cursors)) continue;
              if (unreadablePullRequestRepositories.has(repository)) {
                incomplete = true;
                continue;
              }
              const from = Number(query.cursors?.[repository] ?? 0);
              const to = from + (query.limit ?? 30);
              const sorted = openPullRequests
                .filter((pr) => pr.repository === repository)
                .toSorted((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
              entries.push(...sorted.slice(from, to));
              if (to < sorted.length) cursors[repository] = String(to);
            }
            return {
              entries: entries.toSorted(
                (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
              ),
              localSearchHosts: new Set(["github.com"]),
              cursors: Object.keys(cursors).length > 0 ? cursors : undefined,
              incomplete,
            };
          }),
        // Only what a wait looks at; the rest of a pull request is the host's business.
        read: () =>
          asTheServerReads(() => structuredClone(pullRequest)).pipe(
            Effect.tap((read) =>
              noteReference(
                pullRequestReferenceOf(
                  {
                    projectId: ProjectId.make("project-1"),
                    host: "github.com",
                    repository: "me/app",
                    number: 7,
                  },
                  { url: read.url, state: read.state },
                ),
              ),
            ),
            Effect.map((read) => read as never),
          ),
      },
      issues: {
        ...unavailable.issues,
        list: (query) => Effect.map(listIssuePage(query), (page) => page.entries),
        listPage: listIssuePage,
        comment: (issue, body) =>
          asTheServerReads(
            () => void comments.push(`${"key" in issue ? issue.key : issue.url}: ${body}`),
          ).pipe(
            Effect.andThen("key" in issue ? noteReference(issueReference(issue)) : Effect.void),
          ),
      },
    }),
  };
};

const lockFailures = { left: 0 };
const PLACE = "@pool:";
/** The runs that got into a pool, in the order they did. */
const entered: Array<string> = [];
const holdUntilDone = (id: string) =>
  Effect.andThen(
    step(
      "entered",
      { returns: Schema.Number, ...once },
      Effect.sync(() => entered.push(id)),
    ),
    Effect.asVoid(wait("done", { returns: Schema.Null })),
  );
const pooled = [
  /** Fails inside its lock while `lockFailures` lasts. */
  workflow("locked", { version: 1, payload: Schema.Struct({ id: Schema.String }) }, (payload) =>
    within(
      "q",
      { limit: 1 },
      Effect.andThen(
        step(
          "try",
          { returns: Schema.Number, ...once },
          Effect.suspend(() =>
            lockFailures.left-- > 0 ? Effect.fail("not yet") : Effect.succeed(1),
          ),
        ),
        holdUntilDone(payload.id),
      ),
    ),
  ),
  workflow(
    "solo",
    { version: 1, payload: Schema.Struct({ id: Schema.String }), concurrency: 1 },
    (payload) => holdUntilDone(payload.id),
  ),
];

const harness = Effect.fnUntraced(function* (
  store?: typeof WorkflowStore.layer,
  agentService: (agents: ReturnType<typeof fakeAgents>) => WorkflowAgents["Service"] = (agents) =>
    agents.service,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-workflows-" });
  // The server's journal and sync settings; SQLite's defaults sync the disk on every write.
  const database = Layer.effectDiscard(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql`PRAGMA journal_mode = WAL;`;
      yield* sql`PRAGMA synchronous = NORMAL;`;
    }),
  ).pipe(
    Layer.provideMerge(NodeSqliteClient.layer({ filename: path.join(directory, "state.sqlite") })),
  );
  yield* Effect.provide(
    Effect.andThen(WorkflowsMigration, WorkflowSkippedRunsMigration).pipe(
      Effect.andThen(WorkflowRunTagsMigration),
      Effect.andThen(WorkflowMailSenderMigration),
      Effect.andThen(WorkflowPoolsMigration),
      Effect.andThen(WorkflowRunSubjectMigration),
      Effect.andThen(WorkflowRunReferenceLookupMigration),
      Effect.andThen(WorkflowRunTagIndexMigration),
      Effect.andThen(WorkflowRunResultPreviewsMigration),
      Effect.andThen(WorkflowStepMessageMigration),
      Effect.andThen(WorkflowOpenedRunReceiptsMigration),
    ),
    database,
  );
  const counts = yield* Ref.make<Record<string, number>>({});
  const failures = yield* Ref.make(0);
  const latch: Latch = {
    entered: yield* Deferred.make<void>(),
    release: yield* Deferred.make<void>(),
    cleaned: yield* Deferred.make<void>(),
    bad: yield* Deferred.make<void>(),
  };
  // One database file, so a second engine built from it is the server after a restart.
  const agents = fakeAgents();
  const forge = fakeForge();
  const all = [
    triage,
    land,
    ...definitions(counts, failures, latch),
    fix,
    ...triggered,
    ...family,
    ...control,
    ...sorted,
    ...pooled,
  ];
  const engineOf = (registered: ReadonlyArray<WorkflowDefinition>) =>
    WorkflowEngine.layer(registered, store).pipe(
      Layer.provide(Layer.succeed(WorkflowAgents, agentService(agents))),
      Layer.provide(Layer.succeed(WorkflowForge, forge.service)),
      Layer.provide(database),
      Layer.provide(NodeCrypto.layer),
    );
  // The engine polls its message store, backs off between retries and bounds its shutdown, all
  // on the clock, so time runs for as long as a server is up, shutdown included. A test closes
  // `clock` to hold time still until it has seen what it waits for.
  const clock = yield* Latch.make(true);
  /** With `registered`, a server whose files define only those. */
  const boot = <A, E>(
    use: Effect.Effect<A, E, Workflows.Workflows>,
    registered: ReadonlyArray<WorkflowDefinition> = all,
  ) =>
    // A restart takes time. Every boot's in-memory runner gets machine id 0, so a boot at the
    // same instant as the last one would mint message ids that one already stored.
    TestClock.adjust("1 second").pipe(
      Effect.andThen(
        Effect.raceFirst(
          Effect.scoped(Effect.provide(use, engineOf(registered))),
          Effect.forever(Effect.andThen(clock.await, TestClock.adjust("1 second"))),
        ),
      ),
    );
  return { counts, failures, latch, boot, agents, forge, clock, database };
});

/** The store the engine writes to, for a test to leave what a crash would have left. */
const exposedStore = () => {
  const made = Deferred.makeUnsafe<WorkflowStore.WorkflowStore["Service"]>();
  return {
    layer: Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.tap(WorkflowStore.make, (store) => Deferred.succeed(made, store)),
    ),
    store: Deferred.await(made),
  };
};

/** A store that, once `killed` says so, does nothing: a killed process writes nothing on its way out. */
const killableStore = (killed: () => boolean) =>
  Layer.effect(
    WorkflowStore.WorkflowStore,
    Effect.map(WorkflowStore.make, (real) =>
      WorkflowStore.WorkflowStore.of(
        Object.fromEntries(
          Object.entries(real).map(([key, value]) => [
            key,
            typeof value === "function"
              ? (...args: ReadonlyArray<unknown>) =>
                  killed()
                    ? Effect.void
                    : (value as (...args: ReadonlyArray<unknown>) => unknown)(...args)
              : value,
          ]),
        ) as typeof real,
      ),
    ),
  );

/** The review workflow sleeps first, which is waiting too; this is its wait for a verdict. */
const atVerdict = (run: WorkflowRun) => run.status === "waiting" && run.detail === "verdict";
const status =
  (...statuses: ReadonlyArray<WorkflowRunStatus>) =>
  (run: WorkflowRun) =>
    statuses.includes(run.status);

it.effect("a paused run with an infinite retry delay stays readable and resumable", () =>
  Effect.gen(function* () {
    const paused = yield* Deferred.make<void>();
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          runPaused: (runId, ...rest) =>
            Effect.tap(real.runPaused(runId, ...rest), () => Deferred.succeed(paused, undefined)),
        }),
      ),
    );
    const { boot } = yield* harness(store);
    const definition = workflow(
      "pause-infinity",
      { version: 1, payload: Schema.Struct({}), resumeAfter: ["Infinity"] },
      () => step("fail", { returns: Schema.Void, ...once }, Effect.fail("synthetic failure")),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("pause-infinity", {}, { idempotencyKey: "one" });
        yield* Deferred.await(paused);

        const listed = yield* workflows.list({ status: "paused" });
        assert.lengthOf(listed, 1);
        assert.include(listed[0], { runId, status: "paused", resumesAt: null });
        assert.include((yield* workflows.get(runId)).run, { status: "paused", resumesAt: null });
        assert.isNull((yield* workflows.waitFor(runId, status("paused"))).resumesAt);

        yield* workflows.resume(runId);
        const pausedAgain = yield* workflows.waitFor(runId, (run) => run.pauses === 2);
        assert.equal(pausedAgain.status, "paused");
      }),
      [definition],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a failing step pauses its run, and resuming runs that step again and nothing before it",
  () =>
    Effect.gen(function* () {
      const { counts, failures, boot, database } = yield* harness();
      yield* Ref.set(failures, 2);
      const runId = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start("flaky", { id: "a" }, { idempotencyKey: "a" });
          const again = yield* workflows.start("flaky", { id: "a" }, { idempotencyKey: "a" });
          assert.equal(again.runId, runId);

          const paused = yield* workflows.waitFor(runId, status("paused"));
          assert.include(paused.detail ?? "", "the dependency is down");
          assert.equal(paused.pauses, 1);
          // It says when it tries again by itself, which is after it paused.
          assert.isTrue(paused.resumesAt !== null && paused.resumesAt > paused.updatedAt);

          yield* workflows.resume(runId);
          const pausedAgain = yield* workflows.waitFor(runId, (run) => run.pauses === 2);
          assert.equal(pausedAgain.status, "paused");
          return runId;
        }),
      );

      // The server restarts while the run is paused. Nothing retries it until it is resumed.
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          assert.equal((yield* workflows.get(runId)).run.status, "paused");
          yield* workflows.resume(runId);
          const done = yield* workflows.waitFor(runId, status("completed"));
          assert.equal(done.result, "done on attempt 1");
          assert.equal(done.pauses, 0);
          const { steps } = yield* workflows.get(runId);
          assert.deepStrictEqual(
            steps.map((step) => [step.name, step.status, step.attempts]),
            [
              ["before", "completed", 1],
              ["flaky", "completed", 3],
            ],
          );

          // Another build can have stored a kind this one does not know. Clients reject the
          // whole run over a kind that is not in the contract.
          yield* Effect.flatMap(
            SqlClient.SqlClient,
            (sql) => sql`
              UPDATE workflow_steps SET kind = 'queue' WHERE run_id = ${runId} AND name = 'before'
            `,
          ).pipe(Effect.provide(database));
          assert.deepStrictEqual(
            (yield* workflows.get(runId)).steps.map((step) => step.kind),
            ["step", "step"],
          );
        }),
      );
      assert.deepStrictEqual(yield* Ref.get(counts), { before: 1, flaky: 1 });

      // An hour after it ended its engine journal goes, and starting its key again is still that run.
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const journal = Effect.flatMap(
            SqlClient.SqlClient,
            (sql) => sql<{ readonly n: number | bigint }>`
              SELECT COUNT(*) AS n FROM cluster_messages WHERE entity_id = ${runId}
            `,
          ).pipe(
            Effect.map((rows) => Number(rows[0]?.n ?? 0)),
            Effect.provide(database),
          );
          assert.isAbove(yield* journal, 0);
          yield* TestClock.adjust("2 hours");
          yield* workflows.sweep;
          assert.equal(yield* journal, 0);
          const again = yield* workflows.start("flaky", { id: "a" }, { idempotencyKey: "a" });
          assert.equal(again.runId, runId);
          assert.equal((yield* workflows.get(runId)).run.status, "completed");
        }),
      );
      assert.deepStrictEqual(yield* Ref.get(counts), { before: 1, flaky: 1 });

      // `step.try` hands the failure to the workflow instead of pausing, and runs once by default.
      yield* Ref.set(failures, 1);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start(
            "flaky",
            { id: "b", settle: true },
            { idempotencyKey: "b" },
          );
          const done = yield* workflows.waitFor(runId, status("completed"));
          assert.equal(done.result, "gave up: the dependency is down");
          assert.equal(done.pauses, 0);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a signal to a paused run is kept for the resume and does not run the failed step", () =>
  Effect.gen(function* () {
    const { counts, failures, latch, boot } = yield* harness();
    yield* Ref.set(failures, 2);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("sibling", {}, { idempotencyKey: "sib" });
        yield* workflows.waitFor(runId, (run) => run.status === "waiting" && run.detail === "sib");
        yield* Deferred.succeed(latch.bad, undefined);
        yield* workflows.waitFor(runId, status("paused"));
        assert.equal(
          yield* workflows.signal({ runId, wait: "sib" }, "x", { id: "sib-x" }),
          "delivered",
        );
        yield* workflows.resume(runId);
        const again = yield* workflows.waitFor(runId, (run) => run.pauses === 2);
        assert.equal(again.status, "paused");
        yield* workflows.resume(runId);
        const done = yield* workflows.waitFor(runId, status("completed", "paused"));
        assert.deepStrictEqual([done.status, done.result], ["completed", "1 x"]);
        const bad = (yield* workflows.get(runId)).steps.find((step) => step.name === "bad");
        assert.equal(bad?.attempts, 3);
      }),
    );
    assert.deepStrictEqual(yield* Ref.get(counts), { "bad tries": 3, bad: 1 });
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a wait survives a restart, checks what it is signalled with, and steps run once", () =>
  Effect.gen(function* () {
    const { counts, boot } = yield* harness();
    const runId = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "review",
          { change: "c1" },
          { idempotencyKey: "c1" },
        );
        const waiting = yield* workflows.waitFor(runId, atVerdict);
        assert.equal(waiting.title, "review of c1");
        // The sleep before the wait is a step a person can see.
        const slept = (yield* workflows.get(runId)).steps.find((step) => step.name === "settle");
        assert.deepStrictEqual([slept?.kind, slept?.status], ["sleep", "completed"]);
        const wrong = yield* workflows
          .signal({ runId, wait: "verdict" }, { merge: "yes" }, { id: "s0" })
          .pipe(Effect.flip);
        assert.include(wrong.message, "merge");
        return runId;
      }),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // Addressed by key: the sender knows the change, not the run.
        assert.equal(
          yield* workflows.signal(
            { workflow: "review", channel: "c1" },
            { merge: true },
            { id: "s1" },
          ),
          "delivered",
        );
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "2 checks, merge: true");
      }),
    );
    assert.deepStrictEqual(yield* Ref.get(counts), { "check/a": 1, "check/b": 1, after: 1 });
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an infinite wait opens and completes on a signal", () =>
  Effect.gen(function* () {
    const initialWait = yield* Deferred.make<void>();
    const { boot } = yield* harness();
    const definition = workflow(
      "wait-infinity",
      { version: 1, payload: Schema.Struct({}), returns: Schema.String },
      () =>
        wait("reply", { returns: Schema.String, timeout: Duration.infinity }).pipe(
          Effect.onExit(() => Deferred.succeed(initialWait, undefined)),
          Effect.map(Option.getOrElse(() => "expired")),
        ),
    );
    const runId = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("wait-infinity", {}, { idempotencyKey: "one" });
        yield* Deferred.await(initialWait);
        const { run, steps } = yield* workflows.get(runId);
        assert.deepStrictEqual(
          [run.status, steps.map((step) => step.name)],
          ["waiting", ["reply"]],
        );
        return runId;
      }),
      [definition],
    );
    // A server that starts long after still finds it waiting.
    yield* TestClock.adjust("400 days");
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        assert.equal((yield* workflows.get(runId)).run.status, "waiting");
        assert.equal(
          yield* workflows.signal({ runId, wait: "reply" }, "hello", { id: "reply-one" }),
          "delivered",
        );
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "hello");
      }),
      [definition],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a wait with a negative infinite timeout has already passed", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    const definition = workflow(
      "wait-negative-infinity",
      { version: 1, payload: Schema.Struct({}), returns: Schema.String },
      () =>
        wait("reply", { returns: Schema.String, timeout: Duration.negativeInfinity }).pipe(
          Effect.map(Option.getOrElse(() => "expired")),
        ),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "wait-negative-infinity",
          {},
          { idempotencyKey: "one" },
        );
        const done = yield* workflows.waitFor(runId, status("completed", "paused"));
        assert.deepStrictEqual([done.status, done.result], ["completed", "expired"]);
      }),
      [definition],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a signal its wait cannot read leaves the wait open for one it can", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("reading", {}, { idempotencyKey: "t1" });
        yield* workflows.waitFor(runId, status("waiting"));
        yield* workflows.signal({ runId, wait: "count" }, "many", { id: "t-many" });
        // Delivered straight or kept until the wait opens again: either way it is read.
        yield* workflows.signal({ runId, wait: "count" }, "5", { id: "t-5" });
        const done = yield* workflows.waitFor(runId, status("completed", "paused"));
        assert.deepStrictEqual([done.status, done.result], ["completed", 5]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a signal sent before its wait opens is delivered when it does", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        assert.equal(
          yield* workflows.signal(
            { workflow: "review", channel: "c2" },
            { merge: false },
            { id: "s2" },
          ),
          "buffered",
        );
        const { runId } = yield* workflows.start(
          "review",
          { change: "c2" },
          { idempotencyKey: "c2" },
        );
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "2 checks, merge: false");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each([
  ["Infinity", "2 checks, merge: true"],
  ["-Infinity", "2 checks, merge: false"],
] as const)(
  "a signal kept with a ttl of %s is buffered, and kept only while it lives",
  ([ttl, result]) =>
    Effect.gen(function* () {
      const { boot } = yield* harness();
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const address = { workflow: "review", channel: "c1" };
          assert.equal(
            yield* workflows.signal(address, { merge: true }, { id: "s1", ttl }),
            "buffered",
          );
          // Kept after s1, so the wait takes it only when s1 has already expired.
          if (ttl === "-Infinity") {
            yield* workflows.signal(address, { merge: false }, { id: "s2" });
          }
          const { runId } = yield* workflows.start(
            "review",
            { change: "c1" },
            { idempotencyKey: "c1" },
          );
          const done = yield* workflows.waitFor(runId, status("completed"));
          assert.equal(done.result, result);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a buffered signal sent again keeps where it goes and what it says", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = { workflow: "review", channel: "first" };
        assert.equal(yield* workflows.signal(first, { merge: false }, { id: "s" }), "buffered");
        const other = yield* workflows.start(
          "review",
          { change: "other" },
          { idempotencyKey: "other" },
        );
        yield* workflows.waitFor(other.runId, atVerdict);
        // Another channel has an open wait, and the retry says something else: neither counts.
        const elsewhere = { workflow: "review", channel: "other" };
        assert.equal(yield* workflows.signal(elsewhere, { merge: true }, { id: "s" }), "buffered");
        assert.equal((yield* workflows.get(other.runId)).run.status, "waiting");
        assert.equal(yield* workflows.signal(first, { merge: true }, { id: "s" }), "buffered");
        const { runId } = yield* workflows.start(
          "review",
          { change: "first" },
          { idempotencyKey: "first" },
        );
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "4 checks, merge: false");
        assert.equal(
          yield* workflows.signal(elsewhere, { merge: true }, { id: "s" }),
          "already_delivered",
        );
        assert.equal((yield* workflows.get(other.runId)).run.status, "waiting");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each(["stays live", "expires", "is delivered concurrently"] as const)(
  "a signal buffered as its wait opens %s",
  (how) =>
    Effect.gen(function* () {
      const looked = yield* Deferred.make<void>();
      const opened = yield* Deferred.make<void>();
      const checked = yield* Deferred.make<void>();
      const claiming = yield* Deferred.make<void>();
      const claim = yield* Deferred.make<void>();
      // Holds the signal between finding no wait and buffering, while the wait opens and finds no mail.
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.gen(function* () {
          const real = yield* WorkflowStore.make;
          let first = true;
          return WorkflowStore.WorkflowStore.of({
            ...real,
            waitAt: (address) =>
              Effect.tap(real.waitAt(address), () => {
                if (!("channel" in address) || address.channel !== "c9" || !first)
                  return Effect.void;
                first = false;
                return Effect.andThen(Deferred.succeed(looked, undefined), Deferred.await(opened));
              }),
            mailNext: (addresses, passed) =>
              Effect.tap(real.mailNext(addresses, passed), (mail) =>
                mail === undefined && !first ? Deferred.succeed(checked, undefined) : Effect.void,
              ),
            // Only the first claim is held: a retry meanwhile makes its own.
            mailDeliver: (copy, runId, name, token, woke) =>
              Effect.andThen(
                Effect.flatMap(Deferred.succeed(claiming, undefined), (firstClaim) =>
                  firstClaim ? Deferred.await(claim) : Effect.void,
                ),
                real.mailDeliver(copy, runId, name, token, woke),
              ),
          });
        }),
      );
      const { boot, clock, database } = yield* harness(store);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const address = { workflow: "review", channel: "c9" };
          const send = workflows.signal(address, { merge: true }, { id: "s9", ttl: "1 millis" });
          const sent = yield* Effect.forkChild(send);
          yield* Deferred.await(looked);
          const { runId } = yield* workflows.start(
            "review",
            { change: "c9" },
            { idempotencyKey: "c9" },
          );
          // Released once the open wait has looked for mail and found none.
          yield* Deferred.await(checked);
          yield* clock.close;
          yield* TestClock.adjust(0);
          yield* Deferred.succeed(opened, undefined);
          yield* Deferred.await(claiming);
          const elsewhere = { workflow: "review", channel: "c9-elsewhere" };
          if (how === "expires") {
            yield* TestClock.adjust("1 millis");
            // Expired is gone, swept yet or not: the id sent again is a new signal, which the
            // claim still held for the old one must not spend.
            assert.equal(
              yield* workflows.signal(elsewhere, { merge: false }, { id: "s9" }),
              "buffered",
            );
          }
          if (how === "is delivered concurrently") assert.equal(yield* send, "delivered");
          yield* Deferred.succeed(claim, undefined);
          if (how === "expires") {
            const refused = yield* Effect.flip(Fiber.join(sent));
            assert.equal(refused.problem, "Buffered signal expired or was removed.");
            const sql = yield* Effect.provide(SqlClient.SqlClient, database);
            assert.lengthOf(yield* sql`SELECT 1 FROM workflow_signals WHERE signal_id = 's9'`, 0);
            assert.equal(
              yield* workflows.signal(address, { merge: false }, { id: "replacement" }),
              "delivered",
            );
          } else {
            assert.equal(yield* Fiber.join(sent), "delivered");
          }
          yield* clock.open;
          const done = yield* workflows.waitFor(runId, status("completed"));
          assert.equal(done.result, `2 checks, merge: ${how !== "expires"}`);
          if (how === "expires") {
            const later = yield* workflows.start(
              "review",
              { change: "c9-elsewhere" },
              { idempotencyKey: "c9-elsewhere" },
            );
            assert.equal(
              (yield* workflows.waitFor(later.runId, status("completed"))).result,
              "4 checks, merge: false",
            );
          }
        }).pipe(Effect.ensuring(clock.open)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a retired run past its timeout stops no schedule, and ends once it is restored", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    const hourly = workflow(
      "hourly",
      { version: 1, payload: Tick, triggers: [every("1 hour")] },
      () => Effect.void,
    );
    const approval = workflow("approval", { version: 1, payload: Schema.Struct({}) }, () =>
      Effect.map(
        wait("approved", { returns: Schema.Boolean, timeout: "30 minutes" }),
        Option.match({ onNone: () => "nobody answered", onSome: String }),
      ),
    );
    const runId = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        const { runId } = yield* workflows.start("approval", {}, { idempotencyKey: "a1" });
        yield* workflows.waitFor(runId, status("waiting"));
        // Long enough for the engine to note that the run is suspended.
        yield* TestClock.adjust("1 minute");
        return runId;
      }),
      [hourly, approval] as never,
    );
    yield* TestClock.adjust("2 hours");
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // The engine waits a while for a workflow to register before it gives up on its runs.
        yield* TestClock.adjust("5 minutes");
        yield* workflows.sweep;
        yield* TestClock.adjust("61 minutes");
        yield* workflows.sweep;
        const ticked = (yield* workflows.list()).filter((run) => run.workflow === "hourly");
        assert.lengthOf(ticked, 2);
        assert.equal((yield* workflows.get(runId)).run.status, "waiting");
      }),
      [hourly] as never,
    );
    yield* TestClock.adjust("1 hour");
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "nobody answered");
      }),
      [hourly, approval] as never,
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("reports delivery when an opening wait takes mail before the sender checks again", () =>
  Effect.gen(function* () {
    const buffered = yield* Deferred.make<void>();
    const consumed = yield* Deferred.make<void>();
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          mailPut: (mail) =>
            real.mailPut(mail).pipe(
              Effect.tap(() => Deferred.succeed(buffered, undefined)),
              Effect.tap(() => Deferred.await(consumed)),
            ),
        }),
      ),
    );
    const { boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const address = { workflow: "review", channel: "early-mail" };
        const send = workflows.signal(address, { merge: true }, { id: "early-mail" });
        const sent = yield* Effect.forkChild(send);
        yield* Deferred.await(buffered);
        const { runId } = yield* workflows.start(
          "review",
          { change: address.channel },
          { idempotencyKey: address.channel },
        );
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "2 checks, merge: true");
        yield* Deferred.succeed(consumed, undefined);
        assert.equal(yield* Fiber.join(sent), "delivered");
        assert.equal(yield* send, "already_delivered");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a wait another signal claimed first wakes with that signal's value", () =>
  Effect.gen(function* () {
    // A second signal claims the wait just before the early mail is handed to it.
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.gen(function* () {
        const real = yield* WorkflowStore.make;
        return WorkflowStore.WorkflowStore.of({
          ...real,
          mailDeliver: (signalId, runId, name, token, woke) =>
            Effect.andThen(
              real.waitSignalled(runId, name, token, { expired: false, value: { merge: true } }),
              real.mailDeliver(signalId, runId, name, token, woke),
            ),
        });
      }),
    );
    const { boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        assert.equal(
          yield* workflows.signal(
            { workflow: "review", channel: "c8" },
            { merge: false },
            { id: "s8" },
          ),
          "buffered",
        );
        const { runId } = yield* workflows.start(
          "review",
          { change: "c8" },
          { idempotencyKey: "c8" },
        );
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "2 checks, merge: true");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a wait past its timeout wakes with nothing, and a workflow may stop on its own", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "review",
          { change: "c3", timeout: "now" },
          { idempotencyKey: "c3" },
        );
        yield* workflows.waitFor(runId, atVerdict);
        yield* workflows.sweep;
        const stopped = yield* workflows.waitFor(runId, status("stopped"));
        assert.equal(stopped.detail, "nobody answered");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("the sweep does not pause a run that was resumed after the sweep read it", () =>
  Effect.gen(function* () {
    const raced = yield* Deferred.make<string | undefined>();
    let real: WorkflowStore.WorkflowStore["Service"] | undefined;
    let racing = false;
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (made) => {
        real = made;
        return WorkflowStore.WorkflowStore.of({
          ...made,
          runPaused: (runId, ...rest) =>
            Effect.gen(function* () {
              if (!racing) return yield* made.runPaused(runId, ...rest);
              racing = false;
              yield* made.runPaused(runId, "a newer pause");
              yield* made.runUnpaused(runId);
              const paused = yield* made.runPaused(runId, ...rest);
              yield* Deferred.succeed(raced, (yield* made.run(runId))?.status);
              return paused;
            }),
        });
      }),
    );
    const { boot, failures } = yield* harness(store);
    yield* Ref.set(failures, 1);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("flaky", { id: "r" }, { idempotencyKey: "r" });
        yield* workflows.waitFor(runId, status("paused"));
        racing = true;
        // The engine still holds the run as failed, so the sweep means to pause it again.
        yield* real!.runUnpaused(runId);
        assert.equal(yield* Deferred.await(raced), "running");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a cancelled run ends, and two steps with one name pause their run", () =>
  Effect.gen(function* () {
    // The start of `v3` is cut off once its row is written, before the engine has it.
    const cutOff = new Set(["v3"]);
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          runStarted: (run) =>
            Effect.tap(real.runStarted(run), () =>
              cutOff.delete(run.idempotencyKey) ? Effect.die("the server stopped") : Effect.void,
            ),
        }),
      ),
    );
    const { boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const waiting = yield* workflows.start(
          "review",
          { change: "c4" },
          { idempotencyKey: "c4" },
        );
        yield* workflows.waitFor(waiting.runId, atVerdict);
        yield* workflows.cancel(waiting.runId, "not needed");
        const cancelled = (yield* workflows.get(waiting.runId)).run;
        assert.equal(cancelled.status, "cancelled");
        assert.equal(cancelled.detail, "not needed");
        // A cancel with no reason gives none, rather than repeating that the run was cancelled.
        const unexplained = yield* workflows.start(
          "review",
          { change: "c5" },
          { idempotencyKey: "c5" },
        );
        yield* workflows.waitFor(unexplained.runId, atVerdict);
        yield* workflows.cancel(unexplained.runId);
        assert.equal((yield* workflows.get(unexplained.runId)).run.detail, null);
        // A signal for the wait it had is kept as mail, not delivered to a run that ended.
        assert.equal(
          yield* workflows.signal(
            { runId: waiting.runId, wait: "verdict" },
            { merge: true },
            { id: "s4" },
          ),
          "buffered",
        );
        // A file written for the old `title(name, text)` is refused, not titled with the name.
        assert.throws(
          () => (title as (...args: ReadonlyArray<string>) => unknown)("name", "Release v1"),
          /takes only the text/,
        );

        const twice = yield* workflows.start("twice", {}, { idempotencyKey: "t1" });
        const paused = yield* workflows.waitFor(twice.runId, status("paused"));
        assert.include(paused.detail ?? "", 'named "same"');
        // The cleanup step's name is taken by nothing else.
        const reserved = yield* workflows.start("reserved", {}, { idempotencyKey: "r1" });
        const refusedName = yield* workflows.waitFor(reserved.runId, status("paused"));
        assert.include(refusedName.detail ?? "", "cleanup step");

        const missing = yield* workflows
          .start("nothing", {}, { idempotencyKey: "n1" })
          .pipe(Effect.flip);
        assert.equal(missing._tag, "WorkflowNotRegisteredError");
        // A version asked for by name is that version or nothing, never the latest instead.
        const unknownVersion = yield* workflows
          .start("twice", {}, { idempotencyKey: "t2", version: 2 })
          .pipe(Effect.flip);
        assert.equal(unknownVersion.message, "Version 2 of workflow twice is not registered.");
        const older = yield* workflows.start("versioned", {}, { idempotencyKey: "v1", version: 1 });
        const latest = yield* workflows.start("versioned", {}, { idempotencyKey: "v2" });
        assert.equal((yield* workflows.waitFor(older.runId, status("completed"))).result, 1);
        assert.equal((yield* workflows.waitFor(latest.runId, status("completed"))).result, 2);
        // A key is one run of the workflow, whichever version starts it again.
        assert.deepStrictEqual(
          yield* workflows.start("versioned", {}, { idempotencyKey: "v1" }),
          older,
        );
        // A start cut off between its row and the engine is executed by the next start.
        const cut = yield* Effect.exit(
          workflows.start("versioned", {}, { idempotencyKey: "v3", version: 1 }),
        );
        assert.isTrue(Exit.isFailure(cut));
        const again = yield* workflows.start("versioned", {}, { idempotencyKey: "v3" });
        assert.equal((yield* workflows.waitFor(again.runId, status("completed"))).result, 1);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "an agent returns checked data, a person answers, and a later step continues the thread",
  () =>
    Effect.gen(function* () {
      let kept: WorkflowStore.WorkflowStore["Service"] | undefined;
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.tap(WorkflowStore.make, (real) => Effect.sync(() => void (kept = real))),
      );
      const { boot, agents } = yield* harness(store);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start(
            "fix",
            { project: "p1", issue: "https://github.com/me/app/issues/9" },
            { idempotencyKey: "f1" },
          );

          const write = yield* agents.started(runId, "write/0");
          assert.equal(write.project, "p1");
          assert.equal(write.thread, undefined);
          assert.deepStrictEqual(
            [write.outputSchema?.required, write.outputSchema?.additionalProperties],
            [["branch"], false],
          );
          // The number's own check reaches the agent, without the text JSON spells Infinity in.
          assert.deepStrictEqual(
            (write.outputSchema?.properties as Record<string, unknown> | undefined)?.commits,
            { anyOf: [{ type: "number", exclusiveMinimum: 0 }, { type: "null" }] },
          );
          // It ended its turn without a result: the same thread is asked for it, not for the work.
          yield* agents.end(runId, "write/0", { reply: "done" });
          const correction = yield* agents.started(runId, "write/0/correct/0");
          assert.equal(correction.thread, "thread-1");
          assert.include(correction.prompt, "without an accepted result");
          // What it then submitted does not fit, and it is told so, not that nothing came.
          yield* agents.end(runId, "write/0/correct/0", { output: { branch: 1 } });
          const misfit = yield* agents.started(runId, "write/0/correct/1");
          assert.include(misfit.prompt, "The result you submitted does not fit: Expected string");
          yield* agents.end(runId, "write/0/correct/1", {
            output: { branch: "fix/1" },
            reply: "Pushed fix/1.",
          });

          yield* workflows.waitFor(runId, (run) => run.detail === "merge");
          // A person reads what the agent said beside the data it returned.
          const detail = yield* workflows.get(runId);
          const written = detail.steps.find((step) => step.name === "write");
          assert.deepStrictEqual(
            [written?.result, written?.said],
            [{ branch: "fix/1" }, "Pushed fix/1."],
          );
          // Asked three times on its issue's thread, the step touched the issue once.
          assert.deepStrictEqual(
            detail.references.map(({ key, steps, origin }) => ({ key, steps, origin })),
            [{ key: "https://github.com/me/app/issues/9", steps: ["write"], origin: "step" }],
          );
          const [question] = yield* workflows.questions;
          // The agent whose work raised the question is one click from it.
          assert.deepStrictEqual(question?.thread, { threadId: "thread-1", environmentId: null });
          assert.deepStrictEqual(question?.request, {
            title: "Merge fix/1?",
            choices: ["Merge", "Leave", "Request changes"],
            choiceDetails: [
              {
                value: "Request changes",
                description: "Return the patch for review",
                requireReason: true,
              },
            ],
            links: [{ label: "Review checklist", url: "https://example.com/checklist" }],
            data: { branch: "fix/1" },
          });
          const refused = yield* workflows
            .signal({ runId, wait: "merge" }, { choice: "Maybe" }, { id: "a0" })
            .pipe(Effect.flip);
          assert.include(refused.message, "merge waits for");
          const missingReason = yield* workflows
            .answer(
              runId,
              "merge",
              { choice: "Request changes", reason: " " },
              Effect.succeed("Browser"),
            )
            .pipe(Effect.flip);
          assert.include(missingReason.message, "needs a reason");
          // A signal kept elsewhere under the answer's id is not the answer.
          const asked = yield* kept!.waitAt({ runId, wait: "merge" });
          yield* workflows.signal({ workflow: "review", channel: "unused" }, null, {
            id: `answer:${asked!.token}`,
          });
          const answeredAt = DateTime.formatIso(yield* DateTime.now);
          // Clicked twice: one answer, and nothing kept to answer it again.
          yield* Effect.all(
            [
              workflows.answer(
                runId,
                "merge",
                { choice: "Merge", answeredBy: "forged" },
                Effect.succeed("Browser"),
              ),
              workflows.answer(
                runId,
                "merge",
                { choice: "Merge", answeredBy: "forged" },
                Effect.succeed("Browser"),
              ),
            ],
            { concurrency: "unbounded" },
          );
          yield* workflows.answer(runId, "merge", { choice: "Leave" });
          assert.isUndefined(yield* kept!.mailNext([{ runId, wait: "merge" }]));

          const land = yield* agents.started(runId, "land/0");
          assert.equal(land.thread, "thread-1");
          assert.equal(land.outputSchema, undefined);
          yield* agents.end(runId, "land/0", { reply: "merged as abc123" });
          const done = yield* workflows.waitFor(runId, status("completed"));
          assert.equal(done.result, "fix/1: merged as abc123");
          assert.deepStrictEqual(yield* workflows.questions, []);
          // Each step keeps what it produced, for a person reading the run afterwards.
          const { steps } = yield* workflows.get(runId);
          assert.deepStrictEqual(
            steps.map((step) => step.name),
            ["write", "merge", "land"],
          );
          assert.deepStrictEqual(steps[0]?.result, { branch: "fix/1" });
          assert.deepStrictEqual(steps[1]?.result, {
            choice: "Merge",
            answeredBy: "Browser",
            answeredAt,
          });
          assert.equal(steps[2]?.result, "merged as abc123");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "an agent whose turn dies is tried on a new thread, then its run pauses until resumed",
  () =>
    Effect.gen(function* () {
      const exposed = exposedStore();
      const { boot, agents } = yield* harness(exposed.layer);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start(
            "fix",
            { project: "p1" },
            { idempotencyKey: "f2" },
          );
          yield* agents.started(runId, "write/0");
          // Its turn is stopped before the next one starts; a stop that fails pauses the run.
          agents.refuseStops(3);
          yield* agents.end(runId, "write/0", { ending: "failed", detail: "failed" });
          const refused = yield* workflows.waitFor(runId, status("paused"));
          assert.include(refused.detail ?? "", "the link is down");
          // A stop that did not get through is tried again by itself.
          assert.isNotNull(refused.resumesAt);
          assert.equal(agents.interrupted.length, 0);
          yield* agents.started(runId, "write/1");
          assert.equal(agents.interrupted.length, 1);
          yield* agents.end(runId, "write/1", { ending: "failed", detail: "provider error" });

          const paused = yield* workflows.waitFor(runId, status("paused"));
          assert.include(paused.detail ?? "", "provider error");
          // An agent that gave up starts its whole job again on resume: a person decides that.
          assert.isNull(paused.resumesAt);
          // A resume cut off before it reached the engine is put back by the sweep, still held.
          yield* (yield* exposed.store).runUnpaused(runId);
          const putBack = yield* workflows.waitFor(runId, status("paused"));
          assert.deepStrictEqual([putBack.status, putBack.resumesAt], ["paused", null]);
          yield* workflows.resume(runId);
          yield* agents.started(runId, "write/2");
          yield* agents.end(runId, "write/2", { output: { branch: "fix/2" } });
          yield* workflows.waitFor(runId, (run) => run.detail === "merge");
          yield* workflows.signal({ runId, wait: "merge" }, { choice: "Leave" }, { id: "a2" });
          const stopped = yield* workflows.waitFor(runId, status("stopped"));
          assert.equal(stopped.detail, "left");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a step that dies, or whose result cannot be stored, pauses its run like any failure",
  () =>
    Effect.gen(function* () {
      const { boot } = yield* harness();
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const dies = yield* workflows.start("broken", { how: "dies" }, { idempotencyKey: "b1" });
          const died = yield* workflows.waitFor(dies.runId, status("paused"));
          assert.include(died.detail ?? "", "null dereference");
          const unstorable = yield* workflows.start(
            "broken",
            { how: "unstorable" },
            { idempotencyKey: "b2" },
          );
          const refused = yield* workflows.waitFor(unstorable.runId, status("paused"));
          assert.include(refused.detail ?? "", "unstorable");
          assert.equal((yield* workflows.get(unstorable.runId)).steps[0]?.status, "failed");
          // Never marked done on the way, so each try counts as one more pause.
          yield* workflows.waitFor(unstorable.runId, (run) => run.pauses >= 2);

          const loose = yield* workflows.start(
            "broken",
            { how: "undefined" },
            { idempotencyKey: "b3" },
          );
          const done = yield* workflows.waitFor(loose.runId, status("completed", "paused"));
          assert.deepStrictEqual(
            [done.status, done.result],
            ["completed", { r: { outcome: "done" }, list: [null] }],
          );
          const nested = yield* workflows.start(
            "broken",
            { how: "nested" },
            { idempotencyKey: "b4" },
          );
          const where = yield* workflows.waitFor(nested.runId, status("paused"));
          assert.include(where.detail ?? "", "the result.deep[0].id is undefined");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a step that dies is retried like one that fails", () =>
  Effect.gen(function* () {
    let tries = 0;
    const dying = workflow("dying", { version: 1, payload: Schema.Struct({}) }, () =>
      step(
        "flaky",
        { returns: Schema.String, retry: { times: 2 } },
        Effect.suspend(() => {
          if (++tries < 3) throw new Error("not ready");
          return Effect.succeed("done");
        }),
      ),
    );
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("dying", {}, { idempotencyKey: "dying" });
        const done = yield* workflows.waitFor(runId, status("completed", "paused"));
        assert.deepStrictEqual([done.status, done.result], ["completed", "done"]);
      }),
      [dying],
    );
    assert.strictEqual(tries, 3);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "signals: one per wait, a retried id is not a second one, and early mail a wait cannot read is kept",
  () =>
    Effect.gen(function* () {
      let kept: WorkflowStore.WorkflowStore["Service"] | undefined;
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.tap(WorkflowStore.make, (real) => Effect.sync(() => void (kept = real))),
      );
      const { boot } = yield* harness(store);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const key = { workflow: "review", channel: "k1" };
          // Two signals before any run waits: the first is not what the wait expects.
          yield* workflows.signal(key, { merge: "x" }, { id: "bad" });
          yield* workflows.signal(key, { merge: true }, { id: "good" });
          const first = yield* workflows.start(
            "review",
            { change: "k1" },
            { idempotencyKey: "k1a" },
          );
          const done = yield* workflows.waitFor(first.runId, status("completed"));
          assert.equal(done.result, "2 checks, merge: true");
          // Left for whichever wait on the channel reads it, another version's perhaps.
          assert.equal((yield* kept!.mailNext([key]))?.signalId, "bad");
          // The sender retries the signal that was already delivered from the mail.
          assert.equal(
            yield* workflows.signal(key, { merge: true }, { id: "good" }),
            "already_delivered",
          );

          const second = yield* workflows.start(
            "review",
            { change: "k1" },
            { idempotencyKey: "k1b" },
          );
          const third = yield* workflows.start(
            "review",
            { change: "k1" },
            { idempotencyKey: "k1c" },
          );
          yield* workflows.waitFor(second.runId, atVerdict);
          yield* workflows.waitFor(third.runId, atVerdict);
          // Nothing was left over for them, and each new signal wakes one run.
          assert.equal(yield* workflows.signal(key, { merge: false }, { id: "s1" }), "delivered");
          assert.equal(yield* workflows.signal(key, { merge: true }, { id: "s2" }), "delivered");
          const results = [
            (yield* workflows.waitFor(second.runId, status("completed"))).result,
            (yield* workflows.waitFor(third.runId, status("completed"))).result,
          ];
          // Each new signal woke one of the two runs, whichever opened its wait first.
          assert.sameMembers(
            results.map((result) => String(result).split(", ")[1]),
            ["merge: false", "merge: true"],
          );
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("signals that race for the waits on one channel each wake one of them", () =>
  Effect.gen(function* () {
    // All three senders look before any claims, and the two that lose look again together.
    const barriers = [
      { at: 3, all: Deferred.makeUnsafe<void>() },
      { at: 5, all: Deferred.makeUnsafe<void>() },
    ];
    let looked = 0;
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          waitAt: (address) =>
            Effect.tap(real.waitAt(address), () => {
              if (!("channel" in address) || address.channel !== "k3") return Effect.void;
              const at = ++looked;
              const barrier = barriers.find((candidate) => at <= candidate.at);
              if (barrier === undefined) return Effect.void;
              return at === barrier.at
                ? Deferred.succeed(barrier.all, undefined)
                : Deferred.await(barrier.all);
            }),
        }),
      ),
    );
    const { boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const runs = yield* Effect.forEach(["k3a", "k3b", "k3c"], (key) =>
          workflows.start("review", { change: "k3" }, { idempotencyKey: key }),
        );
        yield* Effect.forEach(runs, (run) => workflows.waitFor(run.runId, atVerdict));
        const sent = yield* Effect.forEach(
          ["r1", "r2", "r3"],
          (id) => workflows.signal({ workflow: "review", channel: "k3" }, { merge: true }, { id }),
          { concurrency: "unbounded" },
        );
        assert.deepStrictEqual(sent, ["delivered", "delivered", "delivered"]);
        for (const run of runs) yield* workflows.waitFor(run.runId, status("completed"));
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "onEnd runs once however the run ends, and a cancelled run's is tried until it works",
  () =>
    Effect.gen(function* () {
      const { boot, counts, failures, latch, clock } = yield* harness();
      const ended = (step: { readonly name: string }) => step.name === "onEnd";
      const heldId = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const finished = yield* workflows.start(
            "owned",
            { mode: "finish" },
            { idempotencyKey: "f" },
          );
          const stopped = yield* workflows.start(
            "owned",
            { mode: "stop" },
            { idempotencyKey: "s" },
          );
          yield* workflows.waitFor(finished.runId, status("completed"));
          yield* workflows.waitFor(stopped.runId, status("stopped"));

          const held = yield* workflows.start("owned", { mode: "hold" }, { idempotencyKey: "h" });
          yield* workflows.waitFor(held.runId, status("waiting"));
          yield* Ref.set(failures, 1);
          // Time stands still from here, so no sweep tries again before the first try is read.
          yield* clock.close;
          yield* workflows.cancel(held.runId, "not needed");
          // The first try failed, which is on the run for a person to see.
          const firstTry = (yield* workflows.get(held.runId)).steps.find(ended);
          assert.deepStrictEqual(
            [firstTry?.status, firstTry?.detail],
            ["failed", "the machine would not go"],
          );
          // The next try rests a while however often the sweep looks, and needs its version.
          yield* workflows.sweep;
          const rested = (yield* workflows.get(held.runId)).steps.find(ended);
          assert.deepStrictEqual([rested?.status, rested?.attempts], ["failed", 1]);
          assert.deepInclude(yield* workflows.unfinished, { workflow: "owned", version: 1 });
          yield* clock.open;
          return held.runId;
        }),
      );
      // Days with the server down do not end the tries.
      yield* TestClock.adjust("2 days");
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          // The server's own sweep makes the next try.
          const { steps } = Option.getOrThrow(
            yield* workflows.watch.pipe(
              Stream.mapEffect(() => workflows.get(heldId)),
              Stream.filter((run) =>
                run.steps.some((step) => ended(step) && step.status === "completed"),
              ),
              Stream.runHead,
            ),
          );
          assert.deepStrictEqual(
            steps.map((step) => [step.name, step.status, step.attempts]),
            [
              ["take", "completed", 1],
              ["go", "failed", 1],
              ["onEnd", "completed", 2],
            ],
          );
          assert.notDeepInclude(yield* workflows.unfinished, { workflow: "owned", version: 1 });
          // Nothing is left to do, so another look changes nothing.
          yield* workflows.sweep;
          // A cleanup that works the first time is told why the run was cancelled, too.
          const second = yield* workflows.start(
            "owned",
            { mode: "hold" },
            { idempotencyKey: "h2" },
          );
          yield* workflows.waitFor(second.runId, status("waiting"));
          yield* workflows.cancel(second.runId, "changed my mind");
          const all = yield* Ref.get(counts);
          assert.deepStrictEqual(
            Object.entries(all).filter(([name]) => name.startsWith("end:")),
            [
              ["end:finish:completed:", 1],
              ["end:stop:stopped:no need", 1],
              ["end:hold:cancelled:not needed", 1],
              ["end:hold:cancelled:changed my mind", 1],
            ],
          );

          // Cancelled with a step still going: the cleanup waits for that step to finish.
          const busy = yield* workflows.start("owned", { mode: "busy" }, { idempotencyKey: "b" });
          yield* Deferred.await(latch.entered);
          // The cancel itself comes back after a while, the step still going.
          yield* workflows.cancel(busy.runId, "not needed");
          yield* Deferred.succeed(latch.release, undefined);
          yield* Deferred.await(latch.cleaned);
          assert.equal((yield* Ref.get(counts))["end:busy:after work"], 1);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a cancelled run's cleanup cut off by restarts runs again each time and finishes", () =>
  Effect.gen(function* () {
    // More restarts than a cleanup has tries, each while it is still at work.
    const started = Array.from({ length: 5 }, () => Deferred.makeUnsafe<void>());
    let tries = 0;
    const slow = workflow(
      "slowCleanup",
      {
        version: 1,
        payload: Schema.Struct({}),
        onEnd: () =>
          Effect.suspend(() => {
            const at = started[tries++];
            return at === undefined
              ? Effect.void
              : Effect.andThen(Deferred.succeed(at, undefined), Effect.never);
          }),
      },
      () => Effect.asVoid(wait("hold", { returns: Schema.Null })),
    );
    const { boot } = yield* harness();
    const cleanupOf = (runId: string) =>
      Stream.unwrap(
        Effect.map(Workflows.Workflows, (workflows) =>
          workflows.watch.pipe(
            Stream.mapEffect(() => workflows.get(runId)),
            Stream.map((run) => run.steps.find((step) => step.name === "onEnd")),
          ),
        ),
      );
    const runId = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("slowCleanup", {}, { idempotencyKey: "slow" });
        yield* workflows.waitFor(runId, status("waiting"));
        yield* workflows.cancel(runId, "not needed");
        yield* Deferred.await(started[0]!);
        return runId;
      }),
      [slow],
    );
    for (const at of started.slice(1)) {
      const step = yield* boot(
        Effect.andThen(Deferred.await(at), Stream.runHead(cleanupOf(runId))),
        [slow],
      );
      // Started again after a rest, and the try the restart cut off is not counted.
      assert.equal(Option.getOrThrow(step)?.attempts, 1);
    }
    const cleaned = yield* boot(
      Stream.runHead(Stream.filter(cleanupOf(runId), (step) => step?.status === "completed")),
      [slow],
    );
    assert.equal(Option.getOrThrow(cleaned)?.attempts, 1);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a cancelled run's cleanup cut off by killed processes keeps its tries and rests longer each time",
  () =>
    Effect.gen(function* () {
      const started = Array.from({ length: 6 }, () => Deferred.makeUnsafe<void>());
      const startedAt: Array<number> = [];
      let tries = 0;
      const slow = workflow(
        "killedCleanup",
        {
          version: 1,
          payload: Schema.Struct({}),
          onEnd: () =>
            Effect.gen(function* () {
              startedAt.push(yield* Clock.currentTimeMillis);
              const at = started[tries++];
              if (at !== undefined) {
                yield* Deferred.succeed(at, undefined);
                return yield* Effect.never;
              }
            }),
        },
        () => Effect.asVoid(wait("hold", { returns: Schema.Null })),
      );
      let killed = false;
      const { boot } = yield* harness(killableStore(() => killed));
      const killedAfter = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.tap(effect, () => Effect.sync(() => (killed = true)));
      const cleanupOf = (runId: string) =>
        Stream.unwrap(
          Effect.map(Workflows.Workflows, (workflows) =>
            workflows.watch.pipe(
              Stream.mapEffect(() => workflows.get(runId)),
              Stream.map((run) => run.steps.find((step) => step.name === "onEnd")),
            ),
          ),
        );
      const runId = yield* boot(
        killedAfter(
          Effect.gen(function* () {
            const workflows = yield* Workflows.Workflows;
            const { runId } = yield* workflows.start("killedCleanup", {}, { idempotencyKey: "k" });
            yield* workflows.waitFor(runId, status("waiting"));
            yield* workflows.cancel(runId, "not needed");
            yield* Deferred.await(started[0]!);
            return runId;
          }),
        ),
        [slow],
      );
      for (const at of started.slice(1)) {
        killed = false;
        const step = yield* boot(
          killedAfter(Effect.andThen(Deferred.await(at), Stream.runHead(cleanupOf(runId)))),
          [slow],
        );
        assert.equal(Option.getOrThrow(step)?.attempts, 1);
      }
      killed = false;
      const [cleaned, cancelledAt] = yield* boot(
        Effect.all([
          Stream.runHead(Stream.filter(cleanupOf(runId), (step) => step?.status === "completed")),
          Effect.map(
            Workflows.Workflows.use((workflows) => workflows.get(runId)),
            ({ run }) => Date.parse(run.endedAt!),
          ),
        ]),
        [slow],
      );
      assert.equal(Option.getOrThrow(cleaned)?.attempts, 1);
      // A cleanup that took the process down with it would do so at every start: each start
      // rests as long as the cleanup had gone on at the one before, from 5 minutes up. Time runs
      // a second at a time while a server is up, and the sweep looks every 15 seconds.
      for (const [i, at] of startedAt.slice(1).entries()) {
        const before = startedAt[i]!;
        const rest = Math.max(5 * 60_000, before - cancelledAt);
        assert.isAtLeast(at - before, rest, `start ${i + 1}`);
        assert.isAtMost(at - before, rest + 20_000, `start ${i + 1}`);
      }
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a cleanup try cut off long after its cancel rests no more than 5 hours", () =>
  Effect.gen(function* () {
    const cutOff = Deferred.makeUnsafe<void>();
    let tries = 0;
    const capped = workflow(
      "cappedCleanup",
      {
        version: 1,
        payload: Schema.Struct({}),
        onEnd: () =>
          Effect.suspend(() => {
            tries++;
            if (tries === 1) return Effect.fail("the machine would not go");
            return tries === 2
              ? Effect.andThen(Deferred.succeed(cutOff, undefined), Effect.never)
              : Effect.void;
          }),
      },
      () => Effect.asVoid(wait("hold", { returns: Schema.Null })),
    );
    let killed = false;
    const { boot, clock } = yield* harness(killableStore(() => killed));
    const cleanupOf = (workflows: Workflows.Workflows["Service"], runId: string) =>
      Effect.map(workflows.get(runId), (run) => run.steps.find((step) => step.name === "onEnd"));
    const runId = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("cappedCleanup", {}, { idempotencyKey: "c" });
        yield* workflows.waitFor(runId, status("waiting"));
        yield* workflows.cancel(runId, "not needed");
        return runId;
      }),
      [capped],
    );
    assert.equal(tries, 1);
    // Off for 6 hours, then the second try starts and is killed with the process.
    yield* TestClock.adjust("6 hours");
    yield* boot(
      Effect.tap(Deferred.await(cutOff), () => Effect.sync(() => (killed = true))),
      [capped],
    );
    killed = false;
    yield* clock.close;
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const cutOffTry = yield* cleanupOf(workflows, runId);
        assert.deepStrictEqual([cutOffTry?.status, cutOffTry?.attempts], ["running", 2]);
        const startedAt = Date.parse(cutOffTry!.startedAt);
        yield* TestClock.setTime(startedAt + (5 * 60 - 1) * 60_000);
        yield* workflows.sweep;
        assert.equal(tries, 2);
        yield* TestClock.setTime(startedAt + 5 * 60 * 60_000);
        yield* workflows.sweep;
        // The sweep starts a cleanup without waiting for it, and `watch` needs time to run.
        yield* clock.open;
        const done = Option.getOrThrow(
          yield* workflows.watch.pipe(
            Stream.mapEffect(() => cleanupOf(workflows, runId)),
            Stream.filter((step) => step?.status === "completed"),
            Stream.runHead,
          ),
        );
        assert.equal(tries, 3);
        assert.equal(done?.attempts, 2);
        assert.isAtLeast(Date.parse(done!.startedAt), startedAt + 5 * 60 * 60_000);
      }),
      [capped],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each(["stopped", "killed"] as const)(
  "a cancelled run's last cleanup try cut off when the server is %s still finishes",
  (how) =>
    Effect.gen(function* () {
      // Four tries fail, the fifth is cut off, and the one after it works.
      const cutOff = Deferred.makeUnsafe<void>();
      let tries = 0;
      const lastTry = workflow(
        "lastCleanup",
        {
          version: 1,
          payload: Schema.Struct({}),
          onEnd: () =>
            Effect.suspend(() => {
              tries++;
              if (tries <= 4) return Effect.fail("the machine would not go");
              return tries === 5
                ? Effect.andThen(Deferred.succeed(cutOff, undefined), Effect.never)
                : Effect.void;
            }),
        },
        () => Effect.asVoid(wait("hold", { returns: Schema.Null })),
      );
      let killed = false;
      const { boot } = yield* harness(killableStore(() => killed));
      const cleanupOf = (runId: string) =>
        Stream.unwrap(
          Effect.map(Workflows.Workflows, (workflows) =>
            workflows.watch.pipe(
              Stream.mapEffect(() => workflows.get(runId)),
              Stream.map((run) => run.steps.find((step) => step.name === "onEnd")),
            ),
          ),
        );
      const failedTry = (runId: string, attempts: number) =>
        Stream.runHead(
          Stream.filter(
            cleanupOf(runId),
            (step) => step?.status === "failed" && step.attempts === attempts,
          ),
        );
      const runId = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start("lastCleanup", {}, { idempotencyKey: "l" });
          yield* workflows.waitFor(runId, status("waiting"));
          yield* workflows.cancel(runId, "not needed");
          yield* failedTry(runId, 1);
          return runId;
        }),
        [lastTry],
      );
      // A day apart, past each try's rest.
      for (const attempts of [2, 3, 4]) {
        yield* TestClock.adjust("1 day");
        yield* boot(failedTry(runId, attempts), [lastTry]);
      }
      yield* TestClock.adjust("1 day");
      yield* boot(
        Effect.tap(Deferred.await(cutOff), () =>
          Effect.sync(() => {
            killed = how === "killed";
          }),
        ),
        [lastTry],
      );
      killed = false;
      // Off past the rest a try cut off this long after the cancel takes.
      yield* TestClock.adjust("5 hours");
      const cleaned = yield* boot(
        Stream.runHead(Stream.filter(cleanupOf(runId), (step) => step?.status === "completed")),
        [lastTry],
      );
      assert.equal(Option.getOrThrow(cleaned)?.attempts, 5);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("runs in the middle of a step wait for a person after two starts that ended early", () =>
  Effect.gen(function* () {
    const started = yield* Queue.unbounded<void>();
    const release = yield* Deferred.make<void>();
    const long = workflow("long", { version: 1, payload: Schema.Struct({}) }, () =>
      Effect.asVoid(
        step(
          "hold",
          { returns: Schema.Void },
          Effect.andThen(Queue.offer(started, undefined), Deferred.await(release)),
        ),
      ),
    );
    const { boot, database } = yield* harness();
    // `boot` alone ends without saying that the stop was planned, as a server that crashed does.
    const boots = <A, E>(use: Effect.Effect<A, E, Workflows.Workflows>) =>
      Effect.flatMap(WorkflowStore.make, WorkflowRuntime.startCounted).pipe(
        Effect.provide(database),
        Effect.andThen(boot(use, [long])),
      );
    const midStep = Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const { runId } = yield* workflows.start("long", {}, { idempotencyKey: "long" });
      yield* Queue.take(started);
      return runId;
    });
    const runId = yield* boots(midStep);
    const heldThenResumed = Effect.gen(function* () {
      const workflows = yield* Workflows.Workflows;
      const { run, steps } = yield* workflows.get(runId);
      assert.equal(run.status, "paused");
      assert.include(run.detail ?? "", "stopped unexpectedly more than once");
      // Resuming by itself would end the server again: a person decides that.
      assert.isNull(run.resumesAt);
      assert.equal(steps[0]?.status, "failed");
      assert.equal(yield* Queue.size(started), 0);
      yield* workflows.resume(runId);
      yield* Queue.take(started);
    });
    // Resumed, it may end the server twice again and no more.
    for (let round = 0; round < 2; round++) {
      yield* boots(midStep);
      yield* boots(heldThenResumed);
    }
    yield* Deferred.succeed(release, undefined);
    yield* boots(
      Effect.flatMap(Workflows.Workflows, (workflows) =>
        workflows.waitFor(runId, status("completed")),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("starts that were asked to stop are not counted, even when the stop is cut short", () =>
  Effect.gen(function* () {
    const { database } = yield* harness();
    yield* Effect.gen(function* () {
      const store = yield* WorkflowStore.make;
      for (let start = 0; start < 3; start++) {
        yield* WorkflowRuntime.startCounted(store);
        const before = process.listeners("SIGTERM");
        const scope = yield* Scope.make();
        yield* WorkflowRuntime.clearStarts(store).pipe(Scope.provide(scope));
        const added = process.listeners("SIGTERM").filter((listener) => !before.includes(listener));
        assert.lengthOf(added, 1);
        added[0]!("SIGTERM");
        yield* Effect.repeat(Effect.yieldNow, { times: 100 });
        // Read before the scope closes, which a killed server never does.
        const count = yield* store.mark("", "engine/starts");
        yield* Scope.close(scope, Exit.void);
        assert.equal(count, 1);
        assert.deepEqual(process.listeners("SIGTERM"), before);
      }
    }).pipe(Effect.provide(database));
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a stalled cancellation cleanup retry does not stop another run's timeout", () =>
  Effect.gen(function* () {
    const retried = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    let attempts = 0;
    const cleanup = workflow(
      "cleanup",
      {
        version: 1,
        payload: Schema.Struct({}),
        onEnd: () =>
          Effect.suspend(() =>
            ++attempts === 1
              ? Effect.fail("cleanup service unavailable")
              : Effect.andThen(Deferred.succeed(retried, undefined), Deferred.await(release)),
          ),
      },
      () => Effect.asVoid(wait("hold", { returns: Schema.Null })),
    );
    const timed = workflow("timed", { version: 1, payload: Schema.Struct({}) }, () =>
      Effect.asVoid(wait("reply", { returns: Schema.Null, timeout: "1 minute" })),
    );
    const { boot, clock } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const cancelled = yield* workflows.start("cleanup", {}, { idempotencyKey: "cleanup" });
        yield* workflows.waitFor(cancelled.runId, status("waiting"));
        yield* workflows.cancel(cancelled.runId);
        yield* Deferred.await(retried);
        const other = yield* workflows.start("timed", {}, { idempotencyKey: "timed" });
        yield* workflows.waitFor(other.runId, status("waiting"));
        yield* clock.close;
        yield* TestClock.adjust("2 minutes");
        const afterDeadline = yield* workflows.get(other.runId);
        yield* Deferred.succeed(release, undefined);
        yield* clock.open;
        assert.equal(afterDeadline.run.status, "completed");
      }).pipe(Effect.ensuring(Effect.andThen(Deferred.succeed(release, undefined), clock.open))),
      [cleanup, timed],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("cancelling a run paused at its failed onEnd still gives the cleanup every try", () =>
  Effect.gen(function* () {
    // Down for the body's own tries and the cancel's first, then back.
    let tries = 0;
    const outage = workflow(
      "outage",
      {
        version: 1,
        payload: Schema.Struct({}),
        onEnd: () =>
          Effect.suspend(() => (++tries <= 5 ? Effect.fail("cleanup service down") : Effect.void)),
      },
      () => Effect.void,
    );
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("outage", {}, { idempotencyKey: "outage" });
        yield* workflows.waitFor(runId, status("paused"));
        const cleanup = Effect.map(workflows.get(runId), (run) =>
          run.steps.find((step) => step.name === "onEnd"),
        );
        yield* workflows.cancel(runId, "not needed");
        // The body's tries are not the cancel's, so the next one rests and keeps its version.
        const first = yield* cleanup;
        assert.deepStrictEqual([first?.status, first?.attempts], ["failed", 1]);
        assert.deepInclude(yield* workflows.unfinished, { workflow: "outage", version: 1 });
        const cleaned = yield* workflows.watch.pipe(
          Stream.mapEffect(() => cleanup),
          Stream.filter((step) => step?.status === "completed"),
          Stream.runHead,
        );
        assert.equal(Option.getOrThrow(cleaned)?.attempts, 2);
      }),
      [outage],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an invoked run reports how it ended, and cancelling the parent cancels it", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // The kid of a parent that waits on it, once the kid itself waits.
        const heldKid = Effect.gen(function* () {
          const kid = (yield* workflows.list({})).find(
            (run) =>
              run.workflow === "kid" && (run.status === "running" || run.status === "waiting"),
          );
          return yield* workflows.waitFor(kid!.runId, status("waiting"));
        });
        const finished = yield* workflows.start(
          "parent",
          { mode: "finish" },
          { idempotencyKey: "f" },
        );
        const stopped = yield* workflows.start("parent", { mode: "stop" }, { idempotencyKey: "s" });
        assert.equal(
          (yield* workflows.waitFor(finished.runId, status("completed"))).result,
          "grown",
        );
        assert.deepStrictEqual(
          (yield* workflows.get(finished.runId)).children?.map(
            ({ workflow, status, parentStep }) => ({ workflow, status, parentStep }),
          ),
          [{ workflow: "kid", status: "completed", parentStep: "kid" }],
        );
        assert.equal(
          (yield* workflows.waitFor(stopped.runId, status("completed"))).result,
          "stopped: nothing to do",
        );

        const held = yield* workflows.start("parent", { mode: "hold" }, { idempotencyKey: "h" });
        yield* workflows.waitFor(held.runId, (run) => run.detail === "kid");
        const child = yield* heldKid;
        yield* workflows.cancel(held.runId, "not needed");
        assert.equal((yield* workflows.get(child.runId)).run.status, "cancelled");

        // A kid cancelled by itself is an outcome its parent hears, not a failure.
        const second = yield* workflows.start("parent", { mode: "hold" }, { idempotencyKey: "h2" });
        yield* workflows.waitFor(second.runId, (run) => run.detail === "kid");
        const lone = yield* heldKid;
        yield* workflows.cancel(lone.runId, "changed my mind");
        assert.equal(
          (yield* workflows.waitFor(second.runId, status("completed"))).result,
          "cancelled: changed my mind",
        );

        // Nor does a signal kept elsewhere under the id a kid's ending is told with keep it back.
        const third = yield* workflows.start("parent", { mode: "hold" }, { idempotencyKey: "h3" });
        yield* workflows.waitFor(third.runId, (run) => run.detail === "kid");
        const told = yield* heldKid;
        yield* workflows.signal({ workflow: "kid", channel: "unused" }, null, {
          id: `${told.runId}/ended`,
          ttl: "Infinity",
        });
        yield* workflows.signal({ runId: told.runId, wait: "go" }, "now", { id: "go-told" });
        assert.equal((yield* workflows.waitFor(third.runId, status("completed"))).result, "grown");

        const spawner = yield* workflows.start("spawner", {}, { idempotencyKey: "sp" });
        const spawned = (yield* workflows.waitFor(spawner.runId, status("completed")))
          .result as ReadonlyArray<string>;
        assert.equal(spawned.length, 2);
        for (const runId of spawned) {
          assert.equal((yield* workflows.waitFor(runId, status("completed"))).result, "grown");
        }

        // A name taken twice pauses the run before the kid it names is started.
        const clash = yield* workflows.start("clash", {}, { idempotencyKey: "c" });
        assert.include(
          (yield* workflows.waitFor(clash.runId, status("paused"))).detail ?? "",
          'named "kid"',
        );
        assert.deepStrictEqual(
          (yield* workflows.list()).filter((run) => run.parentRunId === clash.runId),
          [],
        );
        const byName = yield* workflows.start("clash", { byName: true }, { idempotencyKey: "n" });
        assert.include(
          (yield* workflows.waitFor(byName.runId, status("paused"))).detail ?? "",
          "invoke takes the workflow definition, not its name",
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a cancel cut off midway still tells the run that invoked it", () =>
  Effect.gen(function* () {
    // The cancel is cut off where it stops the run's steps, as a client that went away would.
    const reached = yield* Deferred.make<void>();
    let first = true;
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          stepsCancelled: (...args) => {
            if (!first) return real.stepsCancelled(...args);
            first = false;
            return Effect.andThen(Deferred.succeed(reached, undefined), Effect.never);
          },
        }),
      ),
    );
    const { boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const parent = yield* workflows.start("parent", { mode: "hold" }, { idempotencyKey: "h" });
        yield* workflows.waitFor(parent.runId, (run) => run.detail === "kid");
        const kid = (yield* workflows.list({})).find((run) => run.workflow === "kid");
        yield* workflows.waitFor(kid!.runId, status("waiting"));
        const cancelling = yield* Effect.forkChild(workflows.cancel(kid!.runId, "changed my mind"));
        yield* Deferred.await(reached);
        yield* Fiber.interrupt(cancelling);
        assert.equal(
          (yield* workflows.waitFor(parent.runId, status("completed"))).result,
          "cancelled: changed my mind",
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a watcher sees a question leave when it is answered while its run is paused", () =>
  Effect.gen(function* () {
    const { failures, latch, boot } = yield* harness();
    yield* Ref.set(failures, 1);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("doubting", {}, { idempotencyKey: "d1" });
        yield* workflows.waitFor(runId, (run) => run.status === "waiting" && run.detail === "sure");
        yield* Deferred.succeed(latch.bad, undefined);
        yield* workflows.waitFor(runId, status("paused"));
        // Subscribed once the run is paused: nothing else about it changes from here on.
        const listed = yield* Deferred.make<ReadonlyArray<string>>();
        const left = yield* workflows.watch.pipe(
          Stream.map((list) => list.questions.map((question) => question.name)),
          Stream.tap((names) => Deferred.succeed(listed, names)),
          Stream.drop(1),
          Stream.filter((names) => names.length === 0),
          Stream.runHead,
          Effect.timeoutOption("30 seconds"),
          Effect.forkScoped,
        );
        assert.deepStrictEqual(yield* Deferred.await(listed), ["sure"]);
        yield* workflows.answer(runId, "sure", { choice: "Yes" });
        // The paused run is not woken, so the claim itself has to be what tells the watcher.
        assert.deepStrictEqual(Option.flatten(yield* Fiber.join(left)), Option.some([]));
        assert.equal((yield* workflows.get(runId)).run.status, "paused");
      }).pipe(Effect.scoped),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

/** A store whose first cancel hangs before it reaches what the run invoked. */
const cutOffFirstCancel = Effect.fnUntraced(function* (
  more: (real: WorkflowStore.WorkflowStore["Service"]) => Partial<typeof real> = () => ({}),
) {
  const reached = yield* Deferred.make<void>();
  let first = true;
  const store = Layer.effect(
    WorkflowStore.WorkflowStore,
    Effect.map(WorkflowStore.make, (real) =>
      WorkflowStore.WorkflowStore.of({
        ...real,
        stepsCancelled: (...args) => {
          if (!first) return real.stepsCancelled(...args);
          first = false;
          return Effect.andThen(Deferred.succeed(reached, undefined), Effect.never);
        },
        ...more(real),
      }),
    ),
  );
  return { reached, store };
});

it.effect.each(["done", "still running"] as const)(
  "a run left behind by a cut-off cancel does not repeat its own onEnd, %s",
  (how) =>
    Effect.gen(function* () {
      const ending = yield* Deferred.make<void>();
      const swept = yield* Queue.unbounded<void>();
      const { reached, store } = yield* cutOffFirstCancel((real) => ({
        // The run's ending is lost, as when the server stops between its cleanup and that.
        runEnded: (runId, outcome, ...rest) =>
          outcome === "completed"
            ? Effect.as(Deferred.succeed(ending, undefined), false)
            : real.runEnded(runId, outcome, ...rest),
        // The last thing a sweep does.
        pruneSkipped: (...args) =>
          Effect.tap(real.pruneSkipped(...args), () => Queue.offer(swept, undefined)),
      }));
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      if (how === "done") yield* Deferred.succeed(release, undefined);
      let tries = 0;
      const worker = workflow(
        "worker",
        {
          version: 1,
          payload: Schema.Struct({}),
          onEnd: () =>
            Effect.suspend(() => {
              tries++;
              return Effect.andThen(Deferred.succeed(started, undefined), Deferred.await(release));
            }),
        },
        () => Effect.void,
      );
      const boss = workflow("boss", { version: 1, payload: Schema.Struct({}) }, () =>
        Effect.asVoid(invoke("worker", worker, {})),
      );
      const { boot } = yield* harness(store);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const parent = yield* workflows.start("boss", {}, { idempotencyKey: "boss" });
          yield* workflows.waitFor(parent.runId, (run) => run.detail === "worker");
          const child = (yield* workflows.list({})).find((run) => run.workflow === "worker")!;
          yield* Deferred.await(how === "done" ? ending : started);
          const cancelling = yield* Effect.forkChild(workflows.cancel(parent.runId));
          yield* Deferred.await(reached);
          yield* Fiber.interrupt(cancelling);
          yield* workflows.waitFor(child.runId, status("cancelled"));
          const twoSweeps = Effect.andThen(Queue.clear(swept), Queue.takeN(swept, 2));
          const cleanup = Effect.map(workflows.get(child.runId), (run) => {
            const step = run.steps.find((each) => each.name === "onEnd");
            return [step?.status, step?.attempts];
          });
          if (how === "still running") {
            assert.deepStrictEqual(yield* cleanup, ["running", 1]);
            yield* Deferred.succeed(release, undefined);
          }
          yield* twoSweeps;
          yield* twoSweeps;
          assert.deepStrictEqual(yield* cleanup, ["completed", 1]);
          assert.equal(tries, 1);
        }).pipe(Effect.ensuring(Deferred.succeed(release, undefined))),
        [worker, boss],
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a run left behind by a cut-off cancel still gives its cleanup every try", () =>
  Effect.gen(function* () {
    const { reached, store } = yield* cutOffFirstCancel();
    // Down for the body's own tries, then back.
    let tries = 0;
    const worker = workflow(
      "worker",
      {
        version: 1,
        payload: Schema.Struct({}),
        onEnd: () =>
          Effect.suspend(() => (++tries <= 4 ? Effect.fail("cleanup service down") : Effect.void)),
      },
      () => Effect.void,
    );
    const boss = workflow("boss", { version: 1, payload: Schema.Struct({}) }, () =>
      Effect.asVoid(invoke("worker", worker, {})),
    );
    const { boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const parent = yield* workflows.start("boss", {}, { idempotencyKey: "boss" });
        yield* workflows.waitFor(parent.runId, (run) => run.detail === "worker");
        const child = (yield* workflows.list({})).find((run) => run.workflow === "worker")!;
        yield* workflows.waitFor(child.runId, status("paused"));
        const cancelling = yield* Effect.forkChild(workflows.cancel(parent.runId));
        yield* Deferred.await(reached);
        yield* Fiber.interrupt(cancelling);
        const cleaned = yield* workflows.watch.pipe(
          Stream.mapEffect(() => workflows.get(child.runId)),
          Stream.map((run) => run.steps.find((step) => step.name === "onEnd")),
          Stream.filter((step) => step?.status === "completed"),
          Stream.runHead,
        );
        assert.equal(Option.getOrThrow(cleaned)?.attempts, 1);
      }),
      [worker, boss],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("two agents run side by side, and one past its time limit is stopped", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const run = yield* workflows.start("pair", {}, { idempotencyKey: "p" });
        // Both have started before either has ended.
        yield* agents.started(run.runId, "left/0");
        yield* agents.started(run.runId, "right/0");
        yield* agents.end(run.runId, "left/0", { reply: "done" });
        // The right one never answers. Its minute passes, and a stop that cannot get through
        // pauses the run without giving the turn up, so the next try stops it.
        agents.refuseStops(3);
        const refused = yield* workflows.waitFor(run.runId, status("paused"));
        assert.include(refused.detail ?? "", "the link is down");
        assert.equal(agents.interrupted.length, 0);
        const paused = yield* workflows.waitFor(
          run.runId,
          (current) => current.status === "paused" && current.detail !== refused.detail,
        );
        assert.include(paused.detail ?? "", "it was not done after 1m");
        assert.equal(agents.interrupted.length, 1);
        const { steps } = yield* workflows.get(run.runId);
        assert.deepStrictEqual(steps.map((step) => [step.name, step.status]).toSorted(), [
          ["left", "completed"],
          ["right", "failed"],
        ]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an agent step names the message it sent, for its first turn and each correction", () =>
  Effect.gen(function* () {
    const { boot, agents, database } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const sql = yield* Effect.provide(SqlClient.SqlClient, database);
        const { runId } = yield* workflows.start(
          "fix",
          { project: "p1" },
          { idempotencyKey: "message" },
        );
        for (const turn of ["write/0", "write/0/correct/0", "write/0/correct/1"]) {
          const { key } = yield* agents.started(runId, turn);
          assert.deepStrictEqual(
            yield* sql`SELECT message_id FROM workflow_steps WHERE run_id = ${runId} AND name = 'write'`,
            [{ message_id: agentMessageId(key) }],
            turn,
          );
          yield* agents.end(runId, turn, {});
        }
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a continued thread keeps how it started", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const run = yield* workflows.start(
          "fix",
          { project: "p1", reshape: true },
          { idempotencyKey: "r1" },
        );
        yield* agents.started(run.runId, "write/0");
        yield* agents.end(run.runId, "write/0", { output: { branch: "fix/1" } });
        yield* workflows.waitFor(run.runId, (current) => current.detail === "merge");
        yield* workflows.signal(
          { runId: run.runId, wait: "merge" },
          { choice: "Merge" },
          { id: "m" },
        );
        const paused = yield* workflows.waitFor(run.runId, status("paused"));
        assert.include(paused.detail ?? "", "Drop `model`");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an agent step in a linked environment keeps its thread there", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const run = yield* workflows.start(
          "fix",
          { project: "/work/app", environment: "env-b" },
          { idempotencyKey: "e1" },
        );
        const write = yield* agents.started(run.runId, "write/0");
        assert.equal(write.environment, "env-b");
        yield* agents.end(run.runId, "write/0", { output: { branch: "fix/1" } });
        yield* workflows.waitFor(run.runId, status("waiting"));
        yield* workflows.signal(
          { runId: run.runId, wait: "merge" },
          { choice: "Merge" },
          { id: "m1" },
        );

        // The step that continues the thread names no environment: the thread carries it.
        const land = yield* agents.started(run.runId, "land/0");
        assert.equal(land.environment, "env-b");
        assert.equal(land.thread, "thread-1");
        yield* workflows.waitFor(run.runId, (current) => current.detail === "agent land");
        const { steps } = yield* workflows.get(run.runId);
        assert.deepStrictEqual(
          steps.filter((step) => step.kind === "agent").map((step) => step.environmentId),
          ["env-b", "env-b"],
        );
        yield* workflows.cancel(run.runId, "not needed");
        // Only the step's own turn: someone else's turn on that thread is left alone.
        assert.deepStrictEqual(agents.interrupted, [
          { threadId: "thread-1", environment: "env-b", turnId: `${run.runId}/land/0` },
        ]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("stops a cancelled workflow's agent when its linked environment returns", () =>
  Effect.gen(function* () {
    let online = true;
    let workerStatus = "idle";
    let deliveredStops = 0;
    const { boot, agents } = yield* harness(undefined, ({ service }) => ({
      ...service,
      start: (input) =>
        Effect.tap(service.start(input), () => Effect.sync(() => (workerStatus = "working"))),
      interrupt: (turn) =>
        Effect.suspend(() => {
          if (!online) return Effect.fail(new WorkflowAgentError({ reason: "the link is down" }));
          if (turn.environment !== "env-b" || !turn.turnId?.endsWith("/write/0")) {
            return Effect.succeed("ended" as const);
          }
          workerStatus = "stopped";
          deliveredStops++;
          return Effect.succeed("stopped" as const);
        }),
    }));
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "fix",
          { project: "p1", environment: "env-b" },
          { idempotencyKey: "offline-cancel" },
        );
        yield* agents.started(runId, "write/0");
        yield* workflows.waitFor(runId, (run) => run.detail === "agent write");
        online = false;
        yield* workflows.cancel(runId);
        assert.equal((yield* workflows.get(runId)).run.status, "cancelled");
        yield* workflows.sweep;
        yield* TestClock.adjust("20 minutes");
        online = true;
        // The longest rest between two tries.
        yield* TestClock.adjust("5 minutes");
        yield* workflows.sweep;
        assert.equal(workerStatus, "stopped");
        yield* workflows.sweep;
        assert.equal(deliveredStops, 1);
        assert.equal(
          (yield* workflows.get(runId)).steps.find((step) => step.name === "write")?.status,
          "failed",
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a stop that never gets through is tried less and less often, and never dropped", () =>
  Effect.gen(function* () {
    let tries = 0;
    const { boot, agents, clock } = yield* harness(undefined, ({ service }) => ({
      ...service,
      interrupt: () =>
        Effect.suspend(() => {
          tries++;
          return Effect.fail(new WorkflowAgentError({ reason: "the link is down" }));
        }),
    }));
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "fix",
          { project: "p1", environment: "env-b" },
          { idempotencyKey: "never-back" },
        );
        yield* agents.started(runId, "write/0");
        yield* workflows.waitFor(runId, (run) => run.detail === "agent write");
        yield* workflows.cancel(runId);
        yield* clock.close;
        const halfHour = Effect.gen(function* () {
          const before = tries;
          for (let pass = 0; pass < 60; pass++) {
            yield* TestClock.adjust("30 seconds");
            yield* workflows.sweep;
          }
          return tries - before;
        });
        yield* halfHour;
        const later = yield* halfHour;
        assert.isAtLeast(later, 5);
        assert.isAtMost(later, 7);
      }).pipe(Effect.ensuring(clock.open)),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("cancelling a run stops its agent, and a turn a person stopped is not tried again", () =>
  Effect.gen(function* () {
    const { boot, agents, database } = yield* harness();
    let stoppedRunId = "";
    let upgradedRunId = "";
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const cancelled = yield* workflows.start(
          "fix",
          { project: "p1" },
          { idempotencyKey: "x1" },
        );
        yield* agents.started(cancelled.runId, "write/0");
        yield* workflows.waitFor(cancelled.runId, (run) => run.detail === "agent write");
        const { steps } = yield* workflows.get(cancelled.runId);
        yield* workflows.cancel(cancelled.runId, "not needed");
        assert.deepStrictEqual(agents.interrupted, [
          { threadId: steps[0]?.threadId ?? "no thread", turnId: `${cancelled.runId}/write/0` },
        ]);

        const stopped = yield* workflows.start("fix", { project: "p1" }, { idempotencyKey: "x2" });
        stoppedRunId = stopped.runId;
        yield* agents.started(stopped.runId, "write/0");
        yield* agents.end(stopped.runId, "write/0", { ending: "stopped", detail: "interrupted" });
        const paused = yield* workflows.waitFor(stopped.runId, status("paused"));
        assert.include(paused.detail ?? "", "stopped");
        // Resuming is the person saying go on: the resumed attempt keeps its own automatic retry.
        yield* workflows.resume(stopped.runId);
        yield* agents.started(stopped.runId, "write/2");
        yield* agents.end(stopped.runId, "write/2", { ending: "failed", detail: "provider error" });
        yield* agents.started(stopped.runId, "write/3");
        yield* agents.end(stopped.runId, "write/3", { output: { branch: "fix/3" } });
        yield* workflows.waitFor(stopped.runId, (run) => run.detail === "merge");

        const upgraded = yield* workflows.start("fix", { project: "p1" }, { idempotencyKey: "x3" });
        upgradedRunId = upgraded.runId;
        yield* agents.started(upgraded.runId, "write/0");
        yield* agents.end(upgraded.runId, "write/0", { ending: "stopped", detail: "interrupted" });
        yield* workflows.waitFor(upgraded.runId, status("paused"));
        yield* workflows.resume(upgraded.runId);
        yield* agents.started(upgraded.runId, "write/2");
      }),
    );

    // A server from before resumes recorded "even" left nothing there, and went on to round 1.
    yield* Effect.provide(
      Effect.flatMap(
        SqlClient.SqlClient,
        (sql) => sql`
          UPDATE cluster_replies SET payload = replace(payload, '"even"', 'null')
          WHERE request_id IN (SELECT id FROM cluster_messages WHERE entity_id = ${upgradedRunId})
        `,
      ),
      database,
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* agents.started(upgradedRunId, "write/1");
        // The run resumed above replays to where it was, without running `write` again.
        yield* workflows.signal(
          { runId: stoppedRunId, wait: "merge" },
          { choice: "Leave" },
          { id: "x2-leave" },
        );
        const ended = yield* workflows.waitFor(stoppedRunId, status("stopped"));
        assert.equal(ended.detail, "left");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a watcher is sent the runs again when one changes", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = Option.getOrThrow(yield* Stream.runHead(workflows.watch));
        assert.deepStrictEqual([first.runs, first.questions], [[], []]);
        // What exists is listed before anything has run, with what starts it.
        assert.deepInclude(first.workflows, {
          name: "inbound",
          version: 1,
          triggers: ["webhook push"],
        });
        const { runId } = yield* workflows.start(
          "review",
          { change: "c9", timeout: "1 hour" },
          { idempotencyKey: "c9" },
        );
        const seen = yield* workflows.watch.pipe(
          Stream.filter((snapshot) => snapshot.runs.some((run) => run.status === "waiting")),
          Stream.runHead,
        );
        assert.deepStrictEqual(
          Option.getOrThrow(seen).runs.map((run) => run.runId),
          [runId],
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each(["live list", "parent detail"] as const)(
  "the %s sends previews for new and older runs while their full results stay readable",
  (view) =>
    Effect.gen(function* () {
      const exposed = exposedStore();
      const { boot, database } = yield* harness(exposed.layer);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const store = yield* exposed.store;
          const sql = yield* SqlClient.SqlClient;
          const report = { summary: "Shipped\nwith notes", log: "x".repeat(5_000) };
          const preview = { summary: "Shipped" };
          const parentId = view === "parent detail" ? "parent" : undefined;
          for (const runId of parentId === undefined
            ? ["new", "older"]
            : [parentId, "new", "older"]) {
            yield* store.runStarted({
              runId,
              workflow: "inbound",
              version: 1,
              engineTag: "inbound@1",
              idempotencyKey: runId,
              input: {},
              parent:
                parentId === undefined || runId === parentId
                  ? undefined
                  : { runId: parentId, wait: runId },
            });
          }
          yield* store.runEnded("new", "completed", null, report);
          yield* sql`
          UPDATE workflow_runs
          SET status = 'completed', ended_at = started_at, result_json = ${JSON.stringify(report)}
          WHERE run_id = 'older'
        `;
          const stored = sql<{ run_id: string; preview_json: string }>`
          SELECT run_id, preview_json FROM workflow_run_result_previews ORDER BY run_id
        `;
          assert.deepStrictEqual(yield* stored, [
            { run_id: "new", preview_json: JSON.stringify(preview) },
          ]);
          const listed =
            parentId === undefined
              ? Option.getOrThrow(yield* Stream.runHead(workflows.watch)).runs
              : (yield* workflows.get(parentId)).children;
          assert.deepStrictEqual(
            listed?.map((run) => run.result),
            [preview, preview],
          );
          assert.deepStrictEqual(yield* stored, [
            { run_id: "new", preview_json: JSON.stringify(preview) },
            { run_id: "older", preview_json: JSON.stringify(preview) },
          ]);
          assert.deepStrictEqual(
            (yield* workflows.list())
              .filter((run) => run.runId !== parentId)
              .map((run) => run.result),
            [report, report],
          );
          assert.deepStrictEqual((yield* workflows.get("older")).run.result, report);
        }).pipe(Effect.provide(database)),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a schedule starts one run when it is due, and one for all the times a restart missed",
  () =>
    Effect.gen(function* () {
      const exposed = exposedStore();
      const { boot } = yield* harness(exposed.layer);
      const nextDue = Effect.flatMap(exposed.store, (store) =>
        store.triggerNext("nightly/every:3600000"),
      ).pipe(Effect.map((due) => Date.parse(due!)));
      const nightly = (workflows: Workflows.Workflows["Service"]) =>
        Effect.map(workflows.list(), (runs) => runs.filter((run) => run.workflow === "nightly"));
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          // The first look only notes when it is next due.
          yield* workflows.sweep;
          const firstDue = yield* nextDue;
          assert.deepStrictEqual(yield* nightly(workflows), []);
          // A start that fails is tried again, not passed over for the next time it is due.
          ticks.refused = true;
          yield* TestClock.adjust("61 minutes");
          yield* workflows.sweep;
          assert.deepStrictEqual(yield* nightly(workflows), []);
          ticks.refused = false;
          yield* workflows.sweep;
          yield* workflows.sweep;
          const [run] = yield* nightly(workflows);
          assert.equal((yield* nightly(workflows)).length, 1);
          // The sweep that started it was late, which does not push back the times after it.
          assert.equal((yield* nextDue) - firstDue, 3_600_000);
          const done = yield* workflows.waitFor(run!.runId, status("completed"));
          assert.match(String(done.result), /^1970-01-01T01:/);
        }),
      );
      yield* TestClock.adjust("3 hours");
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.sweep;
          yield* workflows.sweep;
          assert.equal((yield* nightly(workflows)).length, 2);
        }),
      );
      // Taken out of the file and put back long after it was due: due one interval from then.
      const others = triggered.filter((definition) => definition.name !== "nightly");
      yield* boot(
        Effect.flatMap(Workflows.Workflows, (workflows) => workflows.sweep),
        others,
      );
      yield* TestClock.adjust("3 hours");
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.sweep;
          yield* workflows.sweep;
          assert.equal((yield* nightly(workflows)).length, 2);
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an issue opened after the workflow loaded starts one run, which can comment on it", () =>
  Effect.gen(function* () {
    const starts: Array<string> = [];
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          runStarted: (run) =>
            Effect.andThen(
              Effect.sync(() => starts.push(run.idempotencyKey)),
              real.runStarted(run),
            ),
        }),
      ),
    );
    const { boot, forge } = yield* harness(store);
    const triaged = (workflows: Workflows.Workflows["Service"]) =>
      Effect.map(workflows.list(), (runs) => runs.filter((run) => run.workflow === "triage"));
    forge.open.push(issueAt("1", "1969-12-31T23:00:00.000Z"));
    // Before the mark too, written the way some hosts write a time.
    forge.open.push(issueAt("3", "1970-01-01T00:30:00+01:00"));
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // The first look only notes the time: what was there already starts nothing.
        yield* workflows.sweep;
        yield* TestClock.adjust("2 minutes");
        // One the workflow turns down comes first, and does not hold back the one after it.
        forge.open.push({ ...issueAt("bad", "1970-01-01T00:00:30.000Z"), title: 5 } as never);
        forge.open.push(issueAt("2", "1970-01-01T00:01:00.000Z"));
        yield* workflows.sweep;
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        const [run, ...others] = yield* triaged(workflows);
        assert.deepStrictEqual(others, []);
        const done = yield* workflows.waitFor(run!.runId, status("completed"));
        assert.equal(done.result, "#2");
        assert.deepStrictEqual(forge.comments, ["2: Looking at Issue 2."]);
        // The issue that started the run is the one its step commented on.
        assert.deepStrictEqual(
          (yield* workflows.get(run!.runId)).references.map(
            ({ kind, title, state, steps, origin }) => ({ kind, title, state, steps, origin }),
          ),
          [{ kind: "issue", title: "Issue 2", state: "open", steps: ["thank"], origin: "trigger" }],
        );
        // A later look still lists it, and leaves the run it has alone.
        const before = starts.length;
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        assert.deepStrictEqual(starts.slice(before), []);
        assert.deepStrictEqual(forge.asked.at(-1), {
          project: PROJECT,
          state: "all",
          sort: "created",
          limit: 100,
          labels: ["bug"],
          query: undefined,
        });
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a pull request opened behind hundreds of recently updated ones still starts a run", () =>
  Effect.gen(function* () {
    const { boot, forge } = yield* harness();
    const review = workflow(
      "review",
      {
        version: 1,
        payload: PullRequest,
        returns: Schema.Number,
        triggers: [pullRequests.opened({ project: PROJECT, query: "billing" })],
      },
      (pullRequest) => Effect.succeed(pullRequest.number),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        yield* TestClock.adjust("2 minutes");
        // A newer one is read first; it must not move the mark past the one behind the old ones.
        forge.openPullRequests.push(
          pullRequestAt(4000, "1970-01-01T00:01:50.000Z", "1970-01-01T00:01:50.000Z"),
          {
            ...pullRequestAt(1000, "1970-01-01T00:01:00.000Z", "1970-01-01T00:01:00.000Z"),
            title: "Billing retries",
          },
          {
            ...pullRequestAt(2000, "1970-01-01T00:01:45.000Z", "1970-01-01T00:01:45.000Z"),
            title: "Billing retries",
          },
          decodePullRequest({
            ...pullRequestAt(3000, "1969-12-01T00:00:00.000Z", "1969-12-01T00:00:00.000Z"),
            provider: "gitlab",
            host: "gitlab.com",
            repository: "me/docs",
            url: "https://gitlab.com/me/docs/-/merge_requests/3000",
          }),
        );
        for (let number = 1; number <= 600; number++) {
          forge.openPullRequests.push(
            pullRequestAt(number, "1969-12-01T00:00:00.000Z", "1970-01-01T00:01:30.000Z"),
          );
        }
        yield* workflows.sweep;
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        const runs = yield* workflows.list();
        const results = yield* Effect.forEach(runs, (run) =>
          Effect.map(workflows.waitFor(run.runId, status("completed")), (done) => done.result),
        );
        assert.deepStrictEqual(results.toSorted(), [1000, 2000]);
      }),
      [review],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an issue trigger's start cut off before the engine got it runs after a restart", () =>
  Effect.gen(function* () {
    let cutOff = true;
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) => ({
        ...real,
        runStarted: (run: Parameters<typeof real.runStarted>[0]) =>
          Effect.tap(real.runStarted(run), () => {
            if (run.workflow !== "triage" || !cutOff) return Effect.void;
            cutOff = false;
            return Effect.die("the server stopped before dispatch");
          }),
      })),
    );
    const { boot, forge, clock } = yield* harness(store);
    const trigger = triage.triggers.find((trigger) => trigger.kind === "issues");
    if (trigger?.kind !== "issues") throw new Error("triage watches issues");
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* clock.close;
        yield* workflows.sweep;
        const issue = issueAt("1", DateTime.formatIso(yield* DateTime.now));
        forge.open.push(issue);
        yield* Effect.exit(
          workflows.start("triage", issue, {
            idempotencyKey: `trigger:triage/${trigger.id}:${issue.url}`,
          }),
        );
        const [run] = yield* workflows.list();
        assert.strictEqual(run?.status, "running");
        assert.deepStrictEqual((yield* workflows.get(run!.runId)).steps, []);
        yield* clock.open;
      }),
      [triage],
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        const [run] = yield* workflows.list();
        yield* workflows.waitFor(run!.runId, status("completed"));
      }),
      [triage],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a cut-off run cancelled while the sweep hands it over is cleaned up after its step",
  () =>
    Effect.gen(function* () {
      const events: Array<string> = [];
      const made = workflow(
        "made",
        {
          version: 1,
          payload: Schema.Struct({}),
          onEnd: () => Effect.sync(() => events.push("removed")),
        },
        () =>
          Effect.andThen(
            step(
              "make",
              { returns: Schema.Void },
              Effect.asVoid(Effect.sync(() => events.push("made"))),
            ),
            wait("hold", { returns: Schema.Null }),
          ),
      );
      let cutOff = true;
      // The hand-off's read of the row is held until the test lets it go.
      let gate: "off" | "armed" | "held" = "off";
      const handing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const ended = yield* Deferred.make<void>();
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.map(WorkflowStore.make, (real) => ({
          ...real,
          runStarted: (run: Parameters<typeof real.runStarted>[0]) =>
            Effect.tap(real.runStarted(run), () => {
              if (!cutOff) return Effect.void;
              cutOff = false;
              return Effect.die("the server stopped before dispatch");
            }),
          run: (runId: string) => {
            if (gate !== "armed") return real.run(runId);
            gate = "held";
            return Effect.andThen(
              Effect.andThen(Deferred.succeed(handing, undefined), Deferred.await(release)),
              real.run(runId),
            );
          },
          runEnded: (...args: Parameters<typeof real.runEnded>) =>
            Effect.tap(real.runEnded(...args), () => Deferred.succeed(ended, undefined)),
        })),
      );
      const { boot } = yield* harness(store);
      const runId = yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* Effect.exit(workflows.start("made", {}, { idempotencyKey: "made" }));
          const [run] = yield* workflows.list();
          return run!.runId;
        }),
        [made],
      );
      gate = "armed";
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* Deferred.await(handing);
          const cancelled = yield* Effect.forkChild(workflows.cancel(runId));
          // Ended now, the cancel's cleanup could finish before the engine has the run to stop.
          const endedEarly = yield* Deferred.await(ended).pipe(Effect.timeoutOption("5 seconds"));
          assert.isTrue(Option.isNone(endedEarly));
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(cancelled);
          yield* workflows.watch.pipe(
            Stream.mapEffect(() => workflows.get(runId)),
            Stream.filter((run) =>
              run.steps.some((step) => step.name === "onEnd" && step.status === "completed"),
            ),
            Stream.runHead,
          );
          assert.strictEqual(events.at(-1), "removed");
        }),
        [made],
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an issue in a temporarily unreadable tracker scope still starts a run", () =>
  Effect.gen(function* () {
    const { boot, forge } = yield* harness();
    const triage = workflow(
      "triage",
      {
        version: 1,
        payload: Issue,
        returns: Schema.String,
        triggers: [issues.opened({ project: PROJECT })],
      },
      (issue) => Effect.succeed(issue.key),
    );
    const older = decodeIssue({
      ...issueAt("1000", "1970-01-01T00:01:00.000Z"),
      tracker: "linear",
      host: "linear.app",
      scope: "ENG",
      url: "https://linear.app/me/issue/ENG-1000",
    });
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        forge.unreadableIssueScopes.add(older.scope);
        forge.open.push(older, issueAt("2000", "1970-01-01T00:01:45.000Z"));
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        const runs = yield* workflows.list();
        assert.lengthOf(runs, 1);
        assert.equal(
          (yield* workflows.waitFor(runs[0]!.runId, status("completed"))).result,
          "2000",
        );
      }),
      [triage],
    );

    forge.unreadableIssueScopes.delete(older.scope);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        const runs = yield* workflows.list();
        const results = yield* Effect.forEach(runs, (run) =>
          Effect.map(workflows.waitFor(run.runId, status("completed")), (done) => done.result),
        );
        assert.deepStrictEqual(results.toSorted(), ["1000", "2000"]);
      }),
      [triage],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a pull request in a temporarily unreadable repository still starts a run", () =>
  Effect.gen(function* () {
    const { boot, forge } = yield* harness();
    const review = workflow(
      "review",
      {
        version: 1,
        payload: PullRequest,
        returns: Schema.Number,
        triggers: [pullRequests.opened({ project: PROJECT })],
      },
      (pullRequest) => Effect.succeed(pullRequest.number),
    );
    const older = decodePullRequest({
      ...pullRequestAt(1000, "1970-01-01T00:01:00.000Z", "1970-01-01T00:01:00.000Z"),
      provider: "gitlab",
      host: "gitlab.com",
      repository: "me/docs",
      url: "https://gitlab.com/me/docs/-/merge_requests/1000",
    });
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        forge.unreadablePullRequestRepositories.add(older.repository);
        forge.openPullRequests.push(
          older,
          pullRequestAt(2000, "1970-01-01T00:01:45.000Z", "1970-01-01T00:01:45.000Z"),
        );
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        const runs = yield* workflows.list();
        assert.lengthOf(runs, 1);
        assert.equal((yield* workflows.waitFor(runs[0]!.runId, status("completed"))).result, 2000);
      }),
      [review],
    );

    forge.unreadablePullRequestRepositories.delete(older.repository);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        yield* workflows.sweep;
        const runs = yield* workflows.list();
        const results = yield* Effect.forEach(runs, (run) =>
          Effect.map(workflows.waitFor(run.runId, status("completed")), (done) => done.result),
        );
        assert.deepStrictEqual(results.toSorted(), [1000, 2000]);
      }),
      [review],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an unrepresentable workflow interval does not block a healthy schedule", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-01-01T00:00:00Z"));
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const swept = yield* Effect.exit(workflows.sweep);
        assert.isTrue(
          Exit.isSuccess(swept),
          Exit.isFailure(swept) ? Cause.pretty(swept.cause) : "",
        );
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        assert.deepStrictEqual(
          new Set((yield* workflows.list()).map((run) => run.workflow)),
          new Set(["healthy"]),
        );
      }),
      (
        [
          ["oversized", every("20000000 weeks")],
          ["healthy", every("1 minute")],
        ] as const
      ).map(([name, trigger]) =>
        workflow(name, { version: 1, payload: Tick, triggers: [trigger] }, () => Effect.void),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a wait on a pull request ends when its checks have, and says how", () =>
  Effect.gen(function* () {
    const { boot, forge } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "land",
          { url: forge.pullRequest.url },
          { idempotencyKey: "pr-7" },
        );
        yield* workflows.waitFor(runId, status("waiting"));
        yield* workflows.sweep;
        assert.equal((yield* workflows.waitFor(runId, () => true)).status, "waiting");
        // Not a question for anyone: nothing waits on a person.
        assert.deepStrictEqual(yield* workflows.questions, []);
        forge.pullRequest.checks[0]!.status = "success";
        yield* TestClock.adjust("2 minutes");
        yield* workflows.sweep;
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "passing");
        // Each look kept it on the wait's step, and the replay after the wake added nothing.
        assert.deepStrictEqual(
          (yield* workflows.get(runId)).references.map(({ kind, steps, state }) => ({
            kind,
            steps,
            state,
          })),
          [{ kind: "pullRequest", steps: ["checks"], state: "open" }],
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a daily schedule saved in another time zone moves to its time here", () =>
  Effect.gen(function* () {
    const { boot, database } = yield* harness();
    const db = <A, E>(query: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
      Effect.flatMap(SqlClient.SqlClient, query).pipe(Effect.provide(database));
    const standup = [
      workflow(
        "standup",
        { version: 1, payload: Tick, triggers: [daily("09:00")] },
        () => Effect.void,
      ),
    ] as never;
    const swept = Effect.flatMap(Workflows.Workflows, (workflows) => workflows.sweep).pipe(
      Effect.andThen(
        db((sql) => sql<{ idempotency_key: string }>`SELECT idempotency_key FROM workflow_runs`),
      ),
      Effect.map((runs) => runs.map((run) => run.idempotency_key)),
    );
    const saved = db(
      (sql) => sql<{ trigger_id: string; next_at: string }>`SELECT * FROM workflow_triggers`,
    );
    assert.deepStrictEqual(yield* boot(swept, standup), []);
    const [upcoming] = yield* saved;
    // Saved an hour's zone to the east, a time moves to 09:00 here instead of starting early.
    const early = DateTime.formatIso(
      DateTime.subtract(DateTime.makeUnsafe(upcoming!.next_at), { hours: 1 }),
    );
    yield* db((sql) => sql`UPDATE workflow_triggers SET next_at = ${early}`);
    yield* TestClock.setTime(Date.parse(early) + 60_000);
    assert.deepStrictEqual(yield* boot(swept, standup), []);
    assert.deepStrictEqual(yield* saved, [upcoming!]);
    yield* TestClock.setTime(Date.parse(upcoming!.next_at) + 60_000);
    const key = `trigger:${upcoming!.trigger_id}:`;
    assert.deepStrictEqual(yield* boot(swept, standup), [`${key}${upcoming!.next_at}`]);
    // If its run had started before a crash, 09:00 here is that same run, not a second one.
    const [tomorrow] = yield* saved;
    const started = DateTime.formatIso(
      DateTime.subtract(DateTime.makeUnsafe(tomorrow!.next_at), { hours: 1 }),
    );
    yield* db((sql) => sql`UPDATE workflow_runs SET idempotency_key = ${key + started}`);
    yield* db((sql) => sql`UPDATE workflow_triggers SET next_at = ${started}`);
    yield* TestClock.setTime(Date.parse(started) + 60_000);
    assert.lengthOf(yield* boot(swept, standup), 1);
    yield* TestClock.setTime(Date.parse(tomorrow!.next_at) + 60_000);
    assert.lengthOf(yield* boot(swept, standup), 1);
    // Same crash, but the first sweep is at 09:01 here, inside the catch-up window.
    const nextDay = yield* saved;
    yield* db((sql) => sql`UPDATE workflow_triggers SET next_at = ${started}`);
    assert.lengthOf(yield* boot(swept, standup), 1);
    assert.deepStrictEqual(yield* saved, nextDay);
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it("an issue trigger keeps its labels when the caller's array changes", () => {
  const labels = ["bug", "urgent"];
  const trigger = issues.opened({ project: PROJECT, labels });
  labels.splice(0, labels.length, "docs");
  assert.deepStrictEqual(trigger, {
    kind: "issues",
    id: JSON.stringify(["issues", PROJECT, ["bug", "urgent"], ""]),
    project: PROJECT,
    labels: ["bug", "urgent"],
  });
});

it.effect("a step or sleep with an option it cannot use says which and what it takes", () =>
  Effect.gen(function* () {
    assert.throws(
      () =>
        step(
          "push",
          { returns: Schema.Void, retry: { times: 2, shedule: 1 } as never },
          Effect.void,
        ),
      'step("push")\'s retry does not take `shedule`',
    );
    const slept = yield* Effect.exit(sleep("z", "soon" as never) as unknown as Effect.Effect<void>);
    assert.include(
      String(Exit.isFailure(slept) ? Cause.squash(slept.cause) : ""),
      'sleep("z") cannot read "soon" as a duration. Write one such as "5 minutes".',
    );
    const forever = yield* Effect.exit(sleep("z", "Infinity") as unknown as Effect.Effect<void>);
    assert.include(
      String(Exit.isFailure(forever) ? Cause.squash(forever.cause) : ""),
      'sleep("z") cannot read "Infinity" as a duration. Write one such as "5 minutes".',
    );
  }),
);

it("a daily schedule keeps its weekdays when the caller's array changes", () => {
  const weekdays = [3, 1];
  const trigger = daily("09:00", { weekdays });
  weekdays.splice(0, weekdays.length, 0);
  assert.deepStrictEqual(trigger, {
    kind: "schedule",
    id: "daily:09:00:1,3",
    schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [3, 1] },
  });
});

it("hooks of different workflows never share an id", () => {
  assert.notEqual(Workflows.hookId("a.b", "c"), Workflows.hookId("a", "b.c"));
  assert.equal(Workflows.hookId("inbound", "push"), "wf-inbound.push");
});

it("every accepts bigint nanoseconds and rejects short or infinite workflow intervals", () => {
  assert.deepStrictEqual(every(60_000_000_000n), every("1 minute"));
  assert.throws(() => every(1_000n), /^every\(1000n\) is shorter than the shortest, one minute\.$/);
  assert.throws(() => every("Infinity"), /^every\("Infinity"\) needs a finite interval\.$/);
});

it.effect("a daily workflow summary lists weekdays only when restricted", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    const definitions = [
      ["empty", daily("09:00", { weekdays: [] })],
      ["omitted", daily("09:00")],
      ["restricted", daily("09:00", { weekdays: [1, 3] })],
      ["repeated", daily("09:00", { weekdays: [3, 1, 1] })],
      ["everyDay", daily("09:00", { weekdays: [6, 5, 4, 3, 2, 1, 0] })],
    ] as const;
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const snapshot = Option.getOrThrow(yield* Stream.runHead(workflows.watch));
        const summaries = Object.fromEntries(
          snapshot.workflows.map(({ name, triggers }) => [name, triggers]),
        );
        assert.deepStrictEqual(summaries, {
          empty: ["daily at 09:00"],
          omitted: ["daily at 09:00"],
          restricted: ["daily at 09:00 on Mon, Wed"],
          repeated: ["daily at 09:00 on Mon, Wed"],
          everyDay: ["daily at 09:00"],
        });
      }),
      definitions.map(([name, trigger]) =>
        workflow(name, { version: 1, payload: Tick, triggers: [trigger] }, () => Effect.void),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it("a workflow refuses two issue triggers whose labels differ only by repetition", () => {
  assert.throws(
    () =>
      checkTriggers("triage", [
        issues.opened({ project: "p", labels: ["bug"] }),
        issues.opened({ project: "p", labels: ["bug", "bug"] }),
      ]),
    /^workflow\("triage"\) lists the same trigger twice\. List it once\.$/,
  );
  checkTriggers("triage", [
    issues.opened({ project: "p", labels: ["bug"] }),
    issues.opened({ project: "p", labels: ["bug", "ui"] }),
  ]);
});

it.effect("the sweep deletes skipped runs past the number the settings keep", () =>
  Effect.gen(function* () {
    const exposed = exposedStore();
    const { boot } = yield* harness(exposed.layer);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const store = yield* exposed.store;
        const [hook] = yield* workflows.hooks;
        const [hookId, token] = hook!.path.split("/").slice(-2).map(decodeURIComponent);
        const deliver = (body: string, delivery: string) =>
          Effect.map(
            workflows.deliver({
              hookId: hookId!,
              token: token!,
              request: { method: "POST", headers: { "x-delivery": delivery }, query: "", body },
            }),
            Option.getOrThrow,
          );
        const ping = yield* deliver("ping", "d1");
        yield* workflows.waitFor(ping.runId, status("skipped"));
        const hello = yield* deliver("hello", "d2");
        yield* workflows.waitFor(hello.runId, status("completed"));
        assert.isNull((yield* store.run(ping.runId))?.input_json);

        // Deleted once its engine journal is, which waits an hour after the run ends.
        yield* workflows.sweep;
        assert.isDefined(yield* store.run(ping.runId));
        yield* TestClock.adjust("2 hours");
        yield* workflows.sweep;
        assert.isUndefined(yield* store.run(ping.runId));
        assert.isDefined(yield* store.run(hello.runId));
        // A retry of the deleted run says so and starts nothing.
        const before = (yield* store.runs(undefined)).length;
        const retried = yield* workflows
          .deliver({
            hookId: hookId!,
            token: token!,
            request: { method: "POST", headers: { "x-delivery": "d1" }, query: "", body: "ping" },
          })
          .pipe(Effect.flip);
        assert.equal(retried._tag, "WorkflowInputError");
        assert.lengthOf(yield* store.runs(undefined), before);
      }),
    ).pipe(
      Effect.provide(
        ServerSettings.ServerSettingsService.layerTest({ workflowSkippedRunsKept: 0 }),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("keeps every skipped run while the settings cannot be read", () =>
  Effect.gen(function* () {
    const exposed = exposedStore();
    const { boot } = yield* harness(exposed.layer);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const store = yield* exposed.store;
        const count = DEFAULT_WORKFLOW_SKIPPED_RUNS_KEPT + 1;
        for (let index = 0; index < count; index++) {
          const runId = `skipped-${index}`;
          yield* store.runStarted({
            runId,
            workflow: "quiet",
            version: 1,
            engineTag: "quiet@1",
            idempotencyKey: runId,
            input: null,
          });
          yield* store.runEnded(runId, "skipped", "nothing to do", null);
          yield* store.enginePruned(runId);
        }
        yield* workflows.sweep;
        assert.isDefined(yield* store.run("skipped-0"));
        assert.isDefined(yield* store.run(`skipped-${count - 1}`));
      }),
      [workflow("quiet", { version: 1, payload: Schema.Null }, () => Effect.void)],
    ).pipe(
      Effect.provide(
        Layer.effect(
          ServerSettings.ServerSettingsService,
          ServerSettings.ServerSettingsService.pipe(
            Effect.map((service) => ({
              ...service,
              getSettings: Effect.fail(
                new ServerSettingsError({
                  settingsPath: "settings.json",
                  operation: "read-file",
                  cause: "unreadable",
                }),
              ),
            })),
          ),
        ).pipe(Layer.provide(ServerSettings.ServerSettingsService.layerTest())),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a schedule moves past a time whose skipped run was deleted", () =>
  Effect.gen(function* () {
    const exposed = exposedStore();
    const { boot } = yield* harness(exposed.layer);
    const trigger = every("1 minute");
    if (trigger.kind !== "schedule") throw new Error("every is a schedule");
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const store = yield* exposed.store;
        const id = `minutely/${trigger.id}`;
        yield* workflows.sweep;
        const due = yield* store.triggerNext(id);
        const runId = "skipped-run";
        yield* store.runStarted({
          runId,
          workflow: "minutely",
          version: 1,
          engineTag: "minutely@1",
          idempotencyKey: `trigger:${id}:${due}`,
          input: { scheduledAt: due ?? null },
        });
        yield* store.runEnded(runId, "skipped", "nothing to do", null);
        yield* store.enginePruned(runId);
        yield* store.pruneSkipped(0, 100);
        yield* TestClock.adjust("1 minute");
        yield* workflows.sweep;
        assert.lengthOf(yield* workflows.list(), 0);
        yield* TestClock.adjust("1 minute");
        yield* workflows.sweep;
        assert.lengthOf(yield* workflows.list(), 1);
      }),
      [workflow("minutely", { version: 1, payload: Tick, triggers: [trigger] }, () => Effect.void)],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("does not run an issue trigger again after its skipped run is pruned", () =>
  Effect.gen(function* () {
    const definition = workflow(
      "skip-issue",
      { version: 1, payload: Issue, triggers: [issues.opened({ project: PROJECT })] },
      (issue) =>
        Effect.gen(function* () {
          yield* step("comment", { returns: Schema.Void }, issues.comment(issue, "Checking."));
          return yield* skip("does not need work");
        }),
    );
    const { boot, forge } = yield* harness();
    yield* Effect.gen(function* () {
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.sweep;
          forge.open.push(issueAt("1", "1970-01-01T00:01:00Z"));
          yield* TestClock.adjust("2 minutes");
          yield* workflows.sweep;
          const [run] = yield* workflows.list();
          yield* workflows.waitFor(run!.runId, status("skipped"));
          // An empty poll leaves the cursor behind the run, and the sweep prunes it.
          forge.open.length = 0;
          yield* TestClock.adjust("2 hours");
          yield* workflows.sweep;
          assert.lengthOf(yield* workflows.list(), 0);
        }),
        [definition],
      );
      forge.open.push(issueAt("1", "1970-01-01T00:01:00Z"), issueAt("2", "1970-01-01T00:01:00Z"));
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          yield* workflows.sweep;
          const runs = yield* workflows.list();
          assert.lengthOf(runs, 1);
          yield* workflows.waitFor(runs[0]!.runId, status("skipped"));
          assert.deepStrictEqual(forge.comments, ["1: Checking.", "2: Checking."]);
        }),
        [definition],
      );
    }).pipe(
      Effect.provide(
        ServerSettings.ServerSettingsService.layerTest({ workflowSkippedRunsKept: 0 }),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a request to a hook starts a run, its retry is the same run, and a bad token none", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    const request = (body: string, delivery: string) => ({
      method: "POST",
      headers: { "x-delivery": delivery },
      query: "",
      body,
    });
    const token = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const [hook] = yield* workflows.hooks;
        assert.equal(hook?.workflow, "inbound");
        const [hookId, token] = hook!.path.split("/").slice(-2).map(decodeURIComponent);
        const deliver = (body: string, delivery: string, withToken = token!) =>
          workflows.deliver({
            hookId: hookId!,
            token: withToken,
            request: request(body, delivery),
          });

        assert.isTrue(Option.isNone(yield* deliver("hello", "d1", "not the token")));
        const first = Option.getOrThrow(yield* deliver("hello", "d1"));
        assert.deepStrictEqual(Option.getOrThrow(yield* deliver("hello", "d1")), first);
        const done = yield* workflows.waitFor(first.runId, status("completed"));
        assert.equal(done.result, "hello");

        const ping = Option.getOrThrow(yield* deliver("ping", "d2"));
        const skipped = yield* workflows.waitFor(ping.runId, status("skipped"));
        assert.equal(skipped.detail, "only a ping");

        const send = (headers: Record<string, string>, body: string) =>
          workflows.deliver({
            hookId: hookId!,
            token: token!,
            request: { method: "POST", headers, query: "", body },
          });
        // With no key from the workflow, the id the sender keeps on its retry makes it one run.
        const github = { "x-github-delivery": "g1" };
        const sent = Option.getOrThrow(yield* send(github, "{}"));
        assert.deepStrictEqual(Option.getOrThrow(yield* send(github, "{}")), sent);
        // A key the workflow cannot read off the request turns the request down.
        const unreadable = yield* send({}, "not json").pipe(Effect.flip);
        assert.equal(unreadable._tag, "WorkflowInputError");
        return token;
      }),
    );
    // The URL a sender was given still works after a restart.
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        assert.isTrue((yield* workflows.hooks)[0]?.path.endsWith(`/${token}`));
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a hook starts sixty runs a minute; a retry of one it started still answers", () =>
  Effect.gen(function* () {
    const { boot, clock } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const [hook] = yield* workflows.hooks;
        const [hookId, token] = hook!.path.split("/").slice(-2).map(decodeURIComponent);
        const deliver = (delivery: string) =>
          workflows.deliver({
            hookId: hookId!,
            token: token!,
            request: { method: "POST", headers: { "x-delivery": delivery }, query: "", body: "hi" },
          });
        // Time stands still, so every request falls in the same minute.
        yield* clock.close;
        const first = Option.getOrThrow(yield* deliver("d0"));
        for (let sent = 1; sent < 60; sent++) yield* deliver(`d${sent}`);
        const refused = yield* deliver("d60").pipe(Effect.flip);
        assert.equal(refused._tag, "WorkflowHookBusyError");
        assert.deepStrictEqual(Option.getOrThrow(yield* deliver("d0")), first);
        yield* TestClock.adjust("1 minute");
        assert.isTrue(Option.isSome(yield* deliver("d60")));
        yield* clock.open;
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a step finds runs by their key, wakes everyone at a key, and cancels another run", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const visit = (key: string, at: string) =>
          workflows.start("gate", { gate: at }, { idempotencyKey: key });
        const keeper = Effect.fn(function* (act: "look" | "page" | "open" | "dismiss" | "leave") {
          const run = yield* workflows.start("keeper", { act }, { idempotencyKey: act });
          return yield* workflows.waitFor(run.runId, status("completed", "paused"));
        });
        const [one, two, three] = yield* Effect.all([
          visit("visit/1", "north"),
          visit("visit/2", "north"),
          visit("visit/3", "south"),
        ]);
        // Not at a gate, and not started as a visit: none of the keeper's business.
        yield* workflows.start("review", { change: "north" }, { idempotencyKey: "other" });
        for (const run of [one, two, three]) yield* workflows.waitFor(run.runId, status("waiting"));

        assert.deepStrictEqual((yield* keeper("look")).result, [
          "visit/1 waiting",
          "visit/2 waiting",
          "visit/3 waiting",
        ]);
        assert.deepStrictEqual((yield* keeper("page")).result, {
          pages: 2,
          keys: ["visit/1", "visit/2", "visit/3"],
        });
        // The server's own list pages the same way.
        const listed = (yield* workflows.list({ limit: 500 })).map((run) => run.runId);
        const firstPage = yield* workflows.list({ limit: 2 });
        const rest = yield* workflows.list({ before: firstPage[1]!.runId, limit: 500 });
        assert.deepStrictEqual(
          [...firstPage, ...rest].map((run) => run.runId),
          listed,
        );
        assert.lengthOf(listed, 6);
        const unknown = yield* workflows
          .list({ before: "no-such-run", limit: 2 })
          .pipe(Effect.flip);
        assert.equal(unknown._tag, "WorkflowInputError");
        for (const limit of [-1, 0, 1.5, 502, Number.NaN]) {
          const refused = yield* workflows.list({ limit }).pipe(Effect.flip);
          assert.equal(refused._tag, "WorkflowInputError", String(limit));
        }
        assert.lengthOf(yield* workflows.list({ limit: 1 }), 1);
        // The look-ahead of the largest page `t3_workflow` allows.
        assert.lengthOf(yield* workflows.list({ limit: 501 }), 6);
        // Both at the north gate go through on one signal; the one at the south gate stays.
        assert.equal((yield* keeper("open")).result, 2);
        for (const run of [one, two]) {
          assert.equal((yield* workflows.waitFor(run.runId, status("completed"))).result, "go on");
        }
        assert.equal((yield* workflows.get(three.runId)).run.status, "waiting");

        yield* keeper("dismiss");
        const dismissed = (yield* workflows.get(three.runId)).run;
        assert.deepStrictEqual(
          [dismissed.status, dismissed.detail],
          ["cancelled", "the gate is closed"],
        );
        // A run ends itself with `stop`; cancelling itself would cut the cancel short.
        const left = yield* keeper("leave");
        assert.equal(left.status, "paused");
        assert.include(left.detail ?? "", "cannot cancel itself");
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect(
  "a run that pauses while an answer is being delivered gets the answer on its resume",
  () =>
    Effect.gen(function* () {
      // Between the wake's look at the run and its delivery, `bad` fails and pauses the run.
      let armed: string | undefined;
      let failBad: Effect.Effect<void> = Effect.void;
      const paused = yield* Deferred.make<void>();
      const store = Layer.effect(
        WorkflowStore.WorkflowStore,
        Effect.map(WorkflowStore.make, (real) =>
          WorkflowStore.WorkflowStore.of({
            ...real,
            waitSignalled: (runId, ...rest) =>
              Effect.tap(real.waitSignalled(runId, ...rest), (taken) =>
                Effect.sync(() => void (taken ? (armed = runId) : undefined)),
              ),
            runPaused: (runId, ...rest) =>
              Effect.andThen(real.runPaused(runId, ...rest), Deferred.succeed(paused, undefined)),
            run: (runId) =>
              Effect.flatMap(real.run(runId), (row) => {
                if (armed !== runId) return Effect.succeed(row);
                armed = undefined;
                return Effect.as(Effect.andThen(failBad, Deferred.await(paused)), row);
              }),
          }),
        ),
      );
      const { failures, latch, boot } = yield* harness(store);
      failBad = Deferred.succeed(latch.bad, undefined).pipe(Effect.asVoid);
      yield* Ref.set(failures, 1);
      yield* boot(
        Effect.gen(function* () {
          const workflows = yield* Workflows.Workflows;
          const { runId } = yield* workflows.start("doubting", {}, { idempotencyKey: "d1" });
          yield* workflows.waitFor(
            runId,
            (run) => run.status === "waiting" && run.detail === "sure",
          );
          yield* workflows.answer(runId, "sure", { choice: "Yes" });
          assert.equal((yield* workflows.waitFor(runId, status("paused"))).pauses, 1);
          // The engine replays it for the wake, but its failed step waits for the resume.
          // The resume runs `bad` again and delivers the answer the claim kept.
          yield* workflows.resume(runId);
          const done = yield* workflows.waitFor(runId, status("completed"));
          assert.deepStrictEqual(done.result, "1 Yes");
        }),
      );
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an answer delivered as its run pauses does not run the failed step again", () =>
  Effect.gen(function* () {
    let real: WorkflowStore.WorkflowStore["Service"] | undefined;
    let delivering = false;
    let bads = 0;
    let looks = 0;
    let failBad: Effect.Effect<void> = Effect.void;
    const paused = yield* Deferred.make<void>();
    const replayed = yield* Deferred.make<"looked" | "ran">();
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (made) => {
        real = made;
        return WorkflowStore.WorkflowStore.of({
          ...made,
          waitSignalled: (...args) =>
            Effect.tap(made.waitSignalled(...args), (taken) =>
              Effect.sync(() => void (delivering = taken)),
            ),
          runPaused: (...args) =>
            Effect.tap(made.runPaused(...args), () => Deferred.succeed(paused, undefined)),
          stepStarted: (runId, name, ...rest) =>
            // Counted as it runs: a replay builds the step's effect even when it does not run it.
            Effect.suspend(() =>
              Effect.andThen(
                name === "bad" && ++bads > 1 ? Deferred.succeed(replayed, "ran") : Effect.void,
                made.stepStarted(runId, name, ...rest),
              ),
            ),
          run: (runId) =>
            Effect.flatMap(made.run(runId), (row) => {
              // The wake saw the run going on, and is sent just after the run paused.
              if (delivering) {
                delivering = false;
                return Effect.as(Effect.andThen(failBad, Deferred.await(paused)), row);
              }
              // The replay looks once as its body begins, and once before the failed step.
              return row?.status === "paused" && ++looks === 2
                ? Effect.as(Deferred.succeed(replayed, "looked"), row)
                : Effect.succeed(row);
            }),
        });
      }),
    );
    const { failures, latch, boot } = yield* harness(store);
    failBad = Deferred.succeed(latch.bad, undefined).pipe(Effect.asVoid);
    yield* Ref.set(failures, 1);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("doubting", {}, { idempotencyKey: "d1" });
        yield* workflows.waitFor(runId, (run) => run.status === "waiting" && run.detail === "sure");
        yield* workflows.answer(runId, "sure", { choice: "Yes" });
        assert.equal(yield* Deferred.await(replayed), "looked");
        assert.deepInclude(yield* real!.run(runId), { status: "paused", pauses: 1 });
        // A second answer to the question is dropped: the first one is still kept for the resume.
        yield* workflows.answer(runId, "sure", { choice: "No" });
        assert.equal(bads, 1);
        yield* workflows.resume(runId);
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "1 Yes");
        assert.equal(bads, 2);
        assert.lengthOf(yield* real!.waitsClaimed(runId), 0);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a step of a paused run waits for the resume, even when the engine replays it", () =>
  Effect.gen(function* () {
    // The row is paused while the engine still runs, as when a wake preempts a failing step.
    let real: WorkflowStore.WorkflowStore["Service"] | undefined;
    let workEnded = false;
    const next = yield* Deferred.make<"looked" | "took">();
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (made) => {
        real = made;
        return WorkflowStore.WorkflowStore.of({
          ...made,
          stepEnded: (runId, name, ...rest) =>
            Effect.tap(made.stepEnded(runId, name, ...rest), () =>
              Effect.sync(() => void (name === "work" ? (workEnded = true) : undefined)),
            ),
          run: (runId) =>
            Effect.tap(made.run(runId), () =>
              workEnded ? Deferred.succeed(next, "looked") : Effect.void,
            ),
          stepStarted: (runId, name, ...rest) =>
            Effect.andThen(
              name === "take" ? Deferred.succeed(next, "took") : Effect.void,
              made.stepStarted(runId, name, ...rest),
            ),
        });
      }),
    );
    const { counts, latch, boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start(
          "owned",
          { mode: "busy" },
          { idempotencyKey: "p" },
        );
        yield* Deferred.await(latch.entered);
        yield* real!.runPaused(runId, "work: a sibling failed");
        yield* Deferred.succeed(latch.release, undefined);
        // The next step looks at the run before it starts, and finds it paused.
        assert.equal(yield* Deferred.await(next), "looked");
        yield* workflows.resume(runId);
        assert.equal((yield* workflows.waitFor(runId, status("completed"))).status, "completed");
        assert.equal((yield* Ref.get(counts)).take, 1);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it("tags refuses a list with a gap in it", () => {
  // The same list `tags([, "pr"])` makes: a first entry that was never set.
  const gapped = new Array<string>(2);
  gapped[1] = "pr";
  assert.throws(() => tags(gapped), /tags takes one list of words/);
});

it.effect("questions carry their kind and runs their tags, and both can be filtered by", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const sort = (key: string, runTags: ReadonlyArray<string>, kind?: string) =>
          workflows.start(
            "sorter",
            { tags: runTags, ...(kind === undefined ? {} : { kind }) },
            { idempotencyKey: key },
          );
        const [feature, intended, plain] = yield* Effect.all([
          sort("a", ["pr", "backlog"], "feature"),
          sort("b", ["pr"], "intended"),
          sort("c", []),
        ]);
        for (const run of [feature, intended, plain]) {
          yield* workflows.waitFor(run.runId, status("waiting"));
        }
        const snapshot = Option.getOrThrow(yield* Stream.runHead(workflows.watch));
        // The page reads the labels and their order from what the workflow declares.
        assert.deepStrictEqual(
          snapshot.workflows.find((workflow) => workflow.name === "sorter")?.asks,
          [
            { kind: "feature", label: "Feature wanted?" },
            { kind: "intended", label: "Bug or intended?" },
          ],
        );
        assert.deepStrictEqual(
          // The clock can tick between the asks, so their order is not fixed here.
          new Map(snapshot.questions.map((question) => [question.runId, question.kind])),
          new Map([
            [feature.runId, "feature"],
            [intended.runId, "intended"],
            [plain.runId, undefined],
          ]),
        );
        assert.deepStrictEqual(
          [feature, intended, plain].map(
            (run) => snapshot.runs.find((listed) => listed.runId === run.runId)?.tags,
          ),
          [["pr", "backlog"], ["pr"], undefined],
        );
        assert.deepStrictEqual(
          (yield* workflows.list({ tag: "backlog" })).map((run) => run.runId),
          [feature.runId],
        );
        assert.deepStrictEqual(
          (yield* workflows.list({ tag: "pr", status: "completed" })).map((run) => run.runId),
          [],
        );
        const find = Effect.fn(function* (
          key: string,
          filter: { readonly kind?: string; readonly tag?: string },
        ) {
          const run = yield* workflows.start("finder", filter, { idempotencyKey: key });
          return (yield* workflows.waitFor(run.runId, status("completed", "paused"))).result;
        });
        assert.deepStrictEqual(yield* find("by-tag", { tag: "pr" }), ["a pr+backlog", "b pr"]);
        assert.deepStrictEqual(yield* find("by-kind", { kind: "intended" }), ["b pr"]);
        // Answered, the question is no longer open, so its run is no longer one of that kind.
        yield* workflows.answer(intended.runId, "sort", { choice: "Yes" });
        yield* workflows.waitFor(intended.runId, status("completed"));
        assert.deepStrictEqual(yield* find("by-kind-after", { kind: "intended" }), []);

        // A kind the workflow does not declare is asked all the same, and kept as it was written.
        const typo = yield* sort("d", [], "feture");
        yield* workflows.waitFor(typo.runId, status("waiting"));
        const after = Option.getOrThrow(yield* Stream.runHead(workflows.watch));
        assert.equal(
          after.questions.find((question) => question.runId === typo.runId)?.kind,
          "feture",
        );
        assert.deepStrictEqual(yield* find("by-typo", { kind: "feture" }), ["d "]);
        yield* workflows.answer(typo.runId, "sort", { choice: "No" });
        assert.equal(
          (yield* workflows.waitFor(typo.runId, status("completed"))).status,
          "completed",
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a linked agent keeps its turn when only the wait for it lost the link", () =>
  Effect.gen(function* () {
    let drops = 1;
    let reads = 0;
    let waitsOn: Deferred.Deferred<void> | undefined;
    const { boot, agents } = yield* harness(undefined, ({ service }) => ({
      ...service,
      result: (turn, options) =>
        Effect.suspend(() => {
          // Only the linked machine is out of reach, not the one the fallback runs on.
          if (turn.environment === undefined) return service.result(turn, options);
          reads++;
          const lost = Effect.fail(new WorkflowAgentError({ reason: "the link is down" }));
          if (waitsOn !== undefined) return Effect.andThen(Deferred.await(waitsOn), lost);
          return drops-- > 0 ? lost : service.result(turn, options);
        }),
    }));
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // The link is back by the next call, and the turn there never stopped working.
        const { runId } = yield* workflows.start(
          "fallback",
          { project: "p1", environment: "env-b" },
          { idempotencyKey: "blip" },
        );
        yield* agents.started(runId, "first/0");
        yield* Effect.raceFirst(
          agents.started(runId, "first/1"),
          workflows
            .waitFor(runId, (run) => run.detail === "agent first")
            .pipe(
              Effect.andThen(TestClock.adjust("5 minutes")),
              Effect.andThen(agents.end(runId, "first/0", { output: { head: "abc" } })),
              Effect.andThen(workflows.waitFor(runId, status("completed", "paused"))),
            ),
        );
        assert.deepStrictEqual(agents.interrupted, []);
        assert.equal((yield* workflows.get(runId)).run.result, "abc");

        // A link that stays down is not waited on for ever. The step fails with its turn left
        // alone, since a stop would reach a healthy turn once the link is back, and the workflow
        // goes on to its fallback.
        drops = Infinity;
        const down = yield* workflows.start(
          "fallback",
          { project: "p1", environment: "env-b" },
          { idempotencyKey: "down" },
        );
        yield* agents.started(down.runId, "second/0");
        yield* agents.end(down.runId, "second/0", { output: { head: "def" } });
        const fellBack = yield* workflows.waitFor(down.runId, status("completed", "paused"));
        assert.deepStrictEqual(
          [fellBack.result, reads, agents.interrupted],
          [
            "def after: the agent's turn was cut short: the link is down; its turn may still be running",
            6,
            [],
          ],
        );

        // While the link is down the step is still running and the run keeps what it holds, so
        // cancelling the run reaches the turn it has been watching all along.
        const outage = yield* Deferred.make<void>();
        waitsOn = outage;
        const cancelled = yield* workflows.start(
          "fallback",
          { project: "p1", environment: "env-b" },
          { idempotencyKey: "cancelled" },
        );
        yield* agents.started(cancelled.runId, "first/0");
        const held = yield* workflows.waitFor(
          cancelled.runId,
          (run) => run.detail === "agent first",
        );
        assert.deepStrictEqual(
          [held.status, (yield* workflows.get(cancelled.runId)).steps[0]?.status],
          ["waiting", "running"],
        );
        yield* workflows.cancel(cancelled.runId);
        assert.deepStrictEqual(
          agents.interrupted.map((stop) => stop.turnId),
          [`${cancelled.runId}/first/0`],
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a workflow can take an agent's failure as an answer and go on", () =>
  Effect.gen(function* () {
    const { boot, agents } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // The first agent's turn dies, and so does the one more try it gets.
        const died = yield* workflows.start("fallback", { project: "p1" }, { idempotencyKey: "d" });
        yield* agents.started(died.runId, "first/0");
        yield* agents.end(died.runId, "first/0", { ending: "failed", detail: "failed" });
        yield* agents.started(died.runId, "first/1");
        yield* agents.end(died.runId, "first/1", { ending: "failed", detail: "failed" });
        yield* agents.started(died.runId, "second/0");
        yield* agents.end(died.runId, "second/0", { output: { head: "abc" } });
        const done = yield* workflows.waitFor(died.runId, status("completed", "paused"));
        assert.deepStrictEqual(
          [done.status, done.pauses, done.result],
          ["completed", 0, "abc after: the agent's turn was cut short: failed"],
        );
        const { steps } = yield* workflows.get(died.runId);
        assert.deepStrictEqual(
          steps.map((step) => [step.name, step.status]),
          [
            ["first", "failed"],
            ["second", "completed"],
          ],
        );

        // A usage limit ends a second try the same way: the step fails with it at once.
        const limited = yield* workflows.start(
          "fallback",
          { project: "p1" },
          { idempotencyKey: "limit" },
        );
        yield* agents.started(limited.runId, "first/0");
        yield* agents.end(limited.runId, "first/0", {
          ending: "failed",
          detail: "failed: You've hit your usage limit.",
          usageLimited: true,
        });
        yield* agents.started(limited.runId, "second/0");
        yield* agents.end(limited.runId, "second/0", { output: { head: "xyz" } });
        const waited = yield* workflows.waitFor(limited.runId, status("completed", "paused"));
        assert.equal(
          waited.result,
          "xyz after: the agent's turn was cut short: failed: You've hit your usage limit.",
        );

        // So does a prompt the model refused.
        const refused = yield* workflows.start(
          "fallback",
          { project: "p1" },
          { idempotencyKey: "refused" },
        );
        yield* agents.started(refused.runId, "first/0");
        yield* agents.end(refused.runId, "first/0", {
          ending: "failed",
          detail: "failed: The model refused this message.",
          refused: true,
        });
        yield* agents.started(refused.runId, "second/0");
        yield* agents.end(refused.runId, "second/0", { output: { head: "uvw" } });
        const refusal = yield* workflows.waitFor(refused.runId, status("completed", "paused"));
        assert.equal(
          refusal.result,
          "uvw after: the agent's turn was cut short: failed: The model refused this message.",
        );

        // An agent that cannot be started at all is an answer too.
        const lost = yield* workflows.start(
          "fallback",
          { project: "nowhere" },
          { idempotencyKey: "n" },
        );
        yield* agents.started(lost.runId, "second/0");
        yield* agents.end(lost.runId, "second/0", { output: { head: "def" } });
        const found = yield* workflows.waitFor(lost.runId, status("completed", "paused"));
        assert.equal(
          found.result,
          "def after: the agent could not be started: No project is registered there.",
        );

        // A result that cannot be read leaves the turn maybe running: a stop that fails gives up
        // the step, and no second turn starts beside it.
        const stopsBefore = agents.interrupted.length;
        agents.refuseStops(3);
        agents.unreadableResult("first/0");
        const unread = yield* workflows.start(
          "fallback",
          { project: "p1" },
          { idempotencyKey: "u" },
        );
        yield* agents.started(unread.runId, "second/0");
        assert.equal(agents.interrupted.length, stopsBefore);
        yield* agents.end(unread.runId, "second/0", { output: { head: "jkl" } });
        const gaveUp = yield* workflows.waitFor(unread.runId, status("completed", "paused"));
        assert.include(gaveUp.result as string, "its turn could not be stopped");

        // One past its time whose turn cannot be stopped says so, for the workflow to weigh.
        agents.refuseStops(3);
        const stuck = yield* workflows.start(
          "fallback",
          { project: "p1", timeout: "1 minute" },
          { idempotencyKey: "s" },
        );
        yield* agents.started(stuck.runId, "second/0");
        yield* agents.end(stuck.runId, "second/0", { output: { head: "ghi" } });
        const weighed = yield* workflows.waitFor(stuck.runId, status("completed", "paused"));
        assert.include(weighed.result as string, "its turn could not be stopped");

        // A stop turned down once gets through on its retry, and the step says it was stopped.
        const before = agents.interrupted.length;
        agents.refuseStops(1);
        const late = yield* workflows.start(
          "fallback",
          { project: "p1", timeout: "1 minute" },
          { idempotencyKey: "l" },
        );
        yield* agents.started(late.runId, "second/0");
        assert.equal(agents.interrupted.length, before + 1);
        yield* agents.end(late.runId, "second/0", { output: { head: "mno" } });
        const retried = yield* workflows.waitFor(late.runId, status("completed", "paused"));
        assert.equal(retried.status, "completed");
        assert.notInclude(retried.result as string, "could not be stopped");

        // A result that arrived as its time ran out, before it was read, is still the answer.
        agents.unansweredResult("first/0");
        const lastMinute = yield* workflows.start(
          "fallback",
          { project: "p1", timeout: "1 minute" },
          { idempotencyKey: "m" },
        );
        yield* agents.started(lastMinute.runId, "first/0");
        yield* agents.end(lastMinute.runId, "first/0", { output: { head: "pqr" } });
        yield* agents.end(lastMinute.runId, "second/0", { output: { head: "not needed" } });
        const answered = yield* workflows.waitFor(lastMinute.runId, status("completed", "paused"));
        assert.equal(answered.result, "pqr");

        // One whose turn had ended without its result is not said to be stopped: the agent may
        // answer from a later turn nobody stopped.
        agents.unansweredResult("first/0");
        const owing = yield* workflows.start(
          "fallback",
          { project: "p1", timeout: "1 minute" },
          { idempotencyKey: "o" },
        );
        yield* agents.started(owing.runId, "first/0");
        yield* agents.end(owing.runId, "first/0", {});
        yield* agents.started(owing.runId, "second/0");
        yield* agents.end(owing.runId, "second/0", { output: { head: "stu" } });
        const owed = yield* workflows.waitFor(owing.runId, status("completed", "paused"));
        assert.include(owed.result as string, "may still be at work");

        // One that did the work and never gave its result is not given the job again: it may
        // have acted on it already.
        const silent = yield* workflows.start(
          "fallback",
          { project: "p1", thread: true },
          { idempotencyKey: "q" },
        );
        for (const key of ["first/0", "first/0/correct/0", "first/0/correct/1"]) {
          yield* agents.started(silent.runId, key);
          yield* agents.end(silent.runId, key, {});
        }
        yield* agents.end(silent.runId, "first/1", { output: { head: "twice" } });
        yield* agents.end(silent.runId, "second/0", { output: { head: "vwx" } });
        const once = yield* workflows.waitFor(silent.runId, status("completed", "paused"));
        assert.match(
          once.result as string,
          /^vwx after: the agent did not return a result: .* in thread-\d+$/,
        );

        // A correction that cannot be sent leaves the failure with the thread the work is in.
        const unasked = yield* workflows.start(
          "fallback",
          { project: "p1", thread: true },
          { idempotencyKey: "c" },
        );
        agents.unstartable(unasked.runId, "first/0/correct/0");
        yield* agents.started(unasked.runId, "first/0");
        yield* agents.end(unasked.runId, "first/0", {});
        yield* agents.end(unasked.runId, "second/0", { output: { head: "yz" } });
        const kept = yield* workflows.waitFor(unasked.runId, status("completed", "paused"));
        assert.match(kept.result as string, /could not be asked again: .* in thread-\d+$/);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it("error text cuts at 2,000 units without leaving half an emoji", () => {
  assert.equal(text(`${"a".repeat(1_999)}\u{1F680}tail`), "a".repeat(1_999));
  assert.equal(
    text(new Error("outer", { cause: `${"a".repeat(1_992)}\u{1F680}tail` })),
    `outer: ${"a".repeat(1_992)}`,
  );
});

it.effect("a run cancelled while its start is in flight never executes a step", () =>
  Effect.gen(function* () {
    const executed = yield* Ref.make(0);
    const written = yield* Deferred.make<string>();
    const gate = yield* Deferred.make<void>();
    let gated = false;
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          runStarted: (run) =>
            Effect.tap(real.runStarted(run), () => {
              if (gated) return Effect.void;
              gated = true;
              return Effect.andThen(Deferred.succeed(written, run.runId), Deferred.await(gate));
            }),
        }),
      ),
    );
    const effects = workflow("effects", { version: 1, payload: Schema.Struct({}) }, () =>
      step(
        "act",
        { returns: Schema.Void, ...once },
        Ref.update(executed, (n) => n + 1),
      ),
    );
    const { boot, database } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const starting = yield* Effect.forkChild(
          workflows.start("effects", {}, { idempotencyKey: "e1" }),
        );
        const runId = yield* Deferred.await(written);
        yield* workflows.cancel(runId, "not wanted");
        assert.equal((yield* workflows.get(runId)).run.status, "cancelled");
        yield* Deferred.succeed(gate, undefined);
        yield* Fiber.join(starting);
        // A start hands its run over before it returns, and the engine journals what it is handed.
        const journal = yield* Effect.flatMap(
          SqlClient.SqlClient,
          (sql) => sql<{ readonly n: number | bigint }>`
            SELECT COUNT(*) AS n FROM cluster_messages WHERE entity_id = ${runId}
          `,
        ).pipe(Effect.provide(database));
        assert.equal(Number(journal[0]?.n ?? 0), 0, "the cancelled run was handed to the engine");
        assert.equal(yield* Ref.get(executed), 0);
      }),
      [effects],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("an answer that arrives after its question timed out is not kept for a later one", () =>
  Effect.gen(function* () {
    const looked = yield* Deferred.make<WorkflowStore.WorkflowStore["Service"]>();
    const release = yield* Deferred.make<void>();
    // Let the answer find the open question, then time it out before the answer can claim it.
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.gen(function* () {
        const real = yield* WorkflowStore.make;
        return WorkflowStore.WorkflowStore.of({
          ...real,
          waitAt: Effect.fnUntraced(function* (address) {
            const wait = yield* real.waitAt(address);
            if (wait?.name === "wanted" && (yield* Deferred.succeed(looked, real))) {
              yield* Deferred.await(release);
            }
            return wait;
          }),
        });
      }),
    );
    const asking = workflow("asking", { version: 1, payload: Schema.Struct({}) }, () =>
      Effect.andThen(
        ask("wanted", { title: "Wanted?", choices: ["Yes", "No"], timeout: "1 minute" }),
        Effect.asVoid(ask("again", { title: "Still wanted?", choices: ["Yes", "No"] })),
      ),
    );
    const { boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("asking", {}, { idempotencyKey: "asking" });
        yield* workflows.waitFor(runId, (run) => run.detail === "wanted");
        const answer = yield* Effect.forkChild(
          workflows.answer(runId, "wanted", { choice: "Yes" }),
        );
        const kept = yield* Deferred.await(looked);
        yield* workflows.waitFor(runId, (run) => run.detail === "again");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(answer);
        assert.isUndefined(yield* kept.mailNext([{ runId, wait: "wanted" }]));
        assert.deepStrictEqual(
          (yield* workflows.questions).map((question) => question.name),
          ["again"],
        );
      }),
      [asking],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("the cleanup sweep reads no cancelled run whose version has no onEnd", () =>
  Effect.gen(function* () {
    const { boot, database } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // `reading` has no `onEnd`, so nothing is left to clean up once it is cancelled.
        const { runId } = yield* workflows.start("reading", {}, { idempotencyKey: "r" });
        yield* workflows.waitFor(runId, status("waiting"));
        yield* workflows.cancel(runId, "not needed");
        yield* workflows.waitFor(runId, status("cancelled"));
        const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
        yield* workflows.sweep.pipe(
          Effect.provideService(Statement.CurrentTransformer, (statement) => {
            statements.push(statement.compile());
            return Effect.succeed(statement);
          }),
        );
        const toEnd = statements.filter(([query]) => query.includes("end_attempts"));
        const read = yield* Effect.forEach(toEnd, ([query, params]) =>
          Effect.flatMap(SqlClient.SqlClient, (sql) =>
            sql.unsafe<{ run_id: string; engine_tag: string }>(query, params),
          ).pipe(Effect.provide(database)),
        );
        assert.deepStrictEqual(
          read.flat().map((row) => row.engine_tag),
          [],
          "each sweep loads the input of a cancelled run it can never clean up",
        );
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

// Workflow files are not typechecked, and a body reached the server's own forge with BigInts on.
const forgeInBody = workflow(
  "forgeInBody",
  { version: 1, payload: Schema.Struct({}), returns: Schema.Number },
  () =>
    (issues.list({ project: "project-1" }) as unknown as Effect.Effect<ReadonlyArray<Issue>>).pipe(
      Effect.map((found) => found.length),
    ),
);

it.effect("a forge call in a workflow body reads the server's tables as plain numbers", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("forgeInBody", {}, { idempotencyKey: "body" });
        const ended = yield* workflows.waitFor(runId, status("completed", "paused"));
        assert.equal(ended.detail, null);
        assert.equal(ended.status, "completed");
      }),
      [forgeInBody],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a watcher refreshes progress only for runs that change", () =>
  Effect.gen(function* () {
    const made = yield* Deferred.make<WorkflowStore.WorkflowStore["Service"]>();
    const reads: Array<ReadonlyArray<string>> = [];
    const layer = Layer.effect(
      WorkflowStore.WorkflowStore,
      WorkflowStore.make.pipe(
        Effect.tap((store) => Deferred.succeed(made, store)),
        Effect.map((store) =>
          WorkflowStore.WorkflowStore.of({
            ...store,
            progress: (runIds) =>
              Effect.tap(store.progress(runIds), () => Effect.sync(() => reads.push(runIds))),
          }),
        ),
      ),
    );
    const { boot } = yield* harness(layer);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const store = yield* Deferred.await(made);
        for (const runId of ["finished", "first", "second"]) {
          yield* store.runStarted({
            runId,
            workflow: "review",
            version: 1,
            engineTag: "review@1",
            idempotencyKey: runId,
            input: null,
          });
        }
        yield* store.stepStarted("finished", "review", "step");
        yield* store.stepEnded("finished", "review", "completed", null);
        yield* store.runEnded("finished", "completed", null, null);
        yield* store.stepStarted("first", "review", "step");

        const pull = yield* Stream.toPull(workflows.watch);
        const [initial] = yield* pull;
        assert.equal(initial.runs.find((run) => run.runId === "finished")?.progress?.done, 1);
        assert.isUndefined(initial.runs.find((run) => run.runId === "second")?.progress);

        yield* store.stepStarted("first", "checks", "step");
        yield* store.stepEnded("first", "checks", "completed", null);
        yield* store.stepStarted("second", "review", "step");
        const [parallel] = yield* pull;
        const first = parallel.runs.find((run) => run.runId === "first");
        assert.equal(first?.progress?.done, 1);
        assert.equal(first?.progress?.step?.name, "review");
        assert.equal(
          parallel.runs.find((run) => run.runId === "second")?.progress?.step?.status,
          "running",
        );

        yield* store.stepEnded("first", "review", "failed", null);
        const [failed] = yield* pull;
        assert.equal(failed.runs.find((run) => run.runId === "first")?.progress?.failed, 1);

        yield* store.stepStarted("first", "review", "step");
        yield* store.stepStarted("finished", "cleanup", "step");
        const [reopened] = yield* pull;
        const retried = reopened.runs.find((run) => run.runId === "first")?.progress;
        assert.equal(retried?.failed, 0);
        assert.equal(retried?.step?.status, "running");
        assert.equal(
          reopened.runs.find((run) => run.runId === "finished")?.progress?.step?.name,
          "cleanup",
        );
        assert.deepEqual(
          reads.map((ids) => ids.toSorted()),
          [["finished", "first", "second"], ["first", "second"], ["first"], ["finished", "first"]],
        );
      }).pipe(Effect.scoped),
      [],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("one run moving sends a watcher an update about that run, not the whole list", () =>
  Effect.gen(function* () {
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // Half the other runs wait at a gate, half wait on a question to a person.
        const park = (from: number, to: number) =>
          Effect.forEach(
            Array.from({ length: to - from }, (_, i) => from + i),
            (i) =>
              i % 2 === 0
                ? workflows.start("gate", { gate: "south" }, { idempotencyKey: `visit/${i}` })
                : workflows.start("sorter", { tags: [] }, { idempotencyKey: `asked/${i}` }),
            { discard: true },
          );
        // The size of the first update a watcher gets after `mover` ends, let through a gate or
        // by its question being answered.
        const updateWhen = Effect.fnUntraced(function* (mover: string, by: "signal" | "answer") {
          const { runId } =
            by === "signal"
              ? yield* workflows.start("gate", { gate: mover }, { idempotencyKey: mover })
              : yield* workflows.start("sorter", { tags: [] }, { idempotencyKey: mover });
          yield* workflows.waitFor(runId, status("waiting"));
          const subscribed = yield* Deferred.make<void>();
          const updates = Workflows.changedLists(workflows.watch);
          const update = yield* updates.pipe(
            Stream.tap(() => Deferred.succeed(subscribed, undefined)),
            Stream.drop(1),
            Stream.map((sent) => JSON.stringify(sent)),
            Stream.filter((text) => text.includes(runId) && text.includes('"completed"')),
            Stream.map((text) => text.length),
            Stream.runHead,
            Effect.forkScoped,
          );
          yield* Deferred.await(subscribed);
          yield* by === "signal"
            ? workflows.signal({ runId, wait: "through" }, "go on", { id: mover })
            : Effect.asVoid(workflows.answer(runId, "sort", { choice: "No" }));
          return Option.getOrThrow(yield* Fiber.join(update));
        });

        yield* park(0, 10);
        const fewOthers = [
          yield* updateWhen("north-1", "signal"),
          yield* updateWhen("asked-1", "answer"),
        ];
        yield* park(10, 100);
        const manyOthers = [
          yield* updateWhen("north-2", "signal"),
          yield* updateWhen("asked-2", "answer"),
        ];
        for (const [index, few] of fewOthers.entries()) {
          const many = manyOthers[index] ?? 0;
          assert.isBelow(many, few * 2, `${few} bytes beside 10 runs, ${many} beside 100`);
        }
      }).pipe(Effect.scoped),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a start that loses the key executes the input that won it", () =>
  Effect.gen(function* () {
    const store = Layer.effect(
      WorkflowStore.WorkflowStore,
      Effect.map(WorkflowStore.make, (real) =>
        WorkflowStore.WorkflowStore.of({
          ...real,
          // Another start saved its input after the lookup and stopped before dispatch.
          runStarted: (run) =>
            run.input === "second"
              ? Effect.andThen(
                  real.runStarted({ ...run, input: "first", subject: undefined }),
                  real.runStarted(run),
                )
              : real.runStarted(run),
        }),
      ),
    );
    const echo = workflow(
      "echo",
      { version: 1, payload: Schema.String, returns: Schema.String },
      (input) => Effect.succeed(input),
    );
    const { boot } = yield* harness(store);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("echo", "second", {
          idempotencyKey: "one",
          subject: { kind: "thread", key: "t2", address: { threadId: "t2" }, title: "" },
        });
        const done = yield* workflows.waitFor(runId, status("completed"));
        assert.equal(done.result, "first");
        assert.equal(done.subject, undefined);
      }),
      [echo],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a watcher keeps a waiting run newer ones push out of the list, until it is done", () =>
  Effect.gen(function* () {
    const exposed = exposedStore();
    const { boot, clock } = yield* harness(exposed.layer);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const store = yield* exposed.store;
        const pause = Effect.fnUntraced(function* (runId: string, later = true) {
          if (later) yield* TestClock.adjust("1 second");
          yield* store.runStarted({
            runId,
            workflow: "inbound",
            version: 1,
            engineTag: "inbound@1",
            idempotencyKey: runId,
            input: {},
          });
          yield* store.runPaused(runId, "gave up", true);
        });
        yield* pause("old");
        yield* store.waitOpened({
          runId: "old",
          name: "approve",
          workflow: "inbound",
          key: undefined,
          token: "t",
          schemaJson: "{}",
          requestJson: '{"title":"Ship it?"}',
          watchJson: null,
          deadline: null,
        });
        for (let index = 1; index < WorkflowStore.WAITING_LISTED; index++) {
          yield* pause(`paused-${index}`);
        }
        const pull = yield* Stream.toPull(Workflows.changedLists(workflows.watch));
        const first = yield* pull;
        assert.isTrue(
          first.some((update) => update.questions.some((question) => question.runId === "old")),
        );
        yield* pause("new");
        const removed: Array<string> = [];
        const closed: Array<string> = [];
        while (true) {
          const updates = yield* pull;
          for (const update of updates) {
            if (!("_tag" in update)) continue;
            removed.push(...update.removed);
            closed.push(...update.closed.map((question) => question.runId));
          }
          if (updates.some((update) => update.runs.some((run) => run.runId === "new"))) break;
        }
        assert.deepStrictEqual([removed, closed], [[], []]);
        // A new watcher is sent only the newest, and told what is left out.
        const fresh = Option.getOrThrow(yield* Stream.runHead(workflows.watch));
        assert.isFalse(fresh.runs.some((run) => run.runId === "old"));
        assert.deepStrictEqual(fresh.unlisted, { runs: 1, questions: 1 });
        // Read on its own, the run left out still has its question.
        assert.deepStrictEqual(
          (yield* workflows.get("old")).questions.map((question) => question.name),
          ["approve"],
        );
        // Once a newer one is done, the one left out is listed again.
        yield* store.runEnded("new", "cancelled", null, null);
        const after = Option.getOrThrow(yield* Stream.runHead(workflows.watch));
        assert.isTrue(after.questions.some((question) => question.runId === "old"));
        assert.isUndefined(after.unlisted);
        // Kept past the limit again, the watcher starts over on a whole list rather than grow.
        // One more the watcher is sent, then a batch that pushes it and the rest out of the list,
        // held still so the watcher reads the list once for them all.
        yield* pause("sent");
        while (!(yield* pull).some((update) => update.runs.some((run) => run.runId === "sent"))) {
          // Until the watcher has it.
        }
        yield* clock.close;
        yield* TestClock.adjust("1 second");
        for (let index = 0; index < WorkflowStore.WAITING_LISTED; index++) {
          yield* pause(`newer-${index}`, false);
        }
        yield* clock.open;
        while (true) {
          const updates = yield* pull;
          const whole = updates.find((update) => !("_tag" in update));
          if (whole === undefined) {
            assert.isFalse(updates.some((update) => "_tag" in update && update.closed.length > 0));
            continue;
          }
          assert.isFalse(whole.runs.some((run) => run.runId === "old"));
          assert.isAtMost(whole.runs.length, 3 * WorkflowStore.WAITING_LISTED);
          break;
        }
      }).pipe(Effect.scoped),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a workflow with a concurrency runs that many at once and queues the rest", () =>
  Effect.gen(function* () {
    entered.length = 0;
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = yield* workflows.start("solo", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(first.runId, (run) => run.detail === "done");
        const second = yield* workflows.start("solo", { id: "b" }, { idempotencyKey: "b" });
        const queued = yield* workflows.waitFor(second.runId, (run) => run.status === "waiting");
        assert.equal(queued.detail, "queue solo");
        assert.deepStrictEqual(entered, ["a"]);
        // Only the pool lets a queued run in; a signal to where it waits is refused.
        const refused = yield* Effect.flip(
          workflows.signal({ runId: second.runId, wait: `${PLACE}solo` }, null, { id: "jump" }),
        );
        assert.equal(refused._tag, "WorkflowInputError");
        assert.equal((yield* workflows.get(second.runId)).run.detail, "queue solo");
        yield* workflows.signal({ runId: first.runId, wait: "done" }, null, { id: "done-a" });
        yield* workflows.waitFor(second.runId, (run) => run.detail === "done");
        assert.deepStrictEqual(entered, ["a", "b"]);
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a run that pauses gives its place back, and once resumed queues for it again", () =>
  Effect.gen(function* () {
    entered.length = 0;
    lockFailures.left = 1;
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = yield* workflows.start("locked", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(first.runId, status("paused"));
        const second = yield* workflows.start("locked", { id: "b" }, { idempotencyKey: "b" });
        yield* workflows.waitFor(second.runId, (run) => run.detail === "done");
        yield* workflows.resume(first.runId);
        const queued = yield* workflows.waitFor(first.runId, (run) => run.status === "waiting");
        assert.equal(queued.detail, "queue q");
        assert.deepStrictEqual(entered, ["b"]);
        // Its timeline shows it queued again at the step that holds the place, first in line.
        const step = (yield* workflows.get(first.runId)).steps.find(
          (one) => one.name === `${PLACE}q`,
        );
        assert.deepStrictEqual([step?.status, step?.ahead], ["running", 0]);
        yield* workflows.signal({ runId: second.runId, wait: "done" }, null, { id: "done-b" });
        yield* workflows.waitFor(first.runId, (run) => run.detail === "done");
        assert.deepStrictEqual(entered, ["b", "a"]);
        yield* workflows.signal({ runId: first.runId, wait: "done" }, null, { id: "done-a" });
        yield* workflows.waitFor(first.runId, status("completed"));
      }),
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a pool grant committed before a restart preserves a requested resume", () =>
  Effect.gen(function* () {
    lockFailures.left = 1;
    const locked = pooled.find((definition) => definition.name === "locked")!;
    const registered = [{ ...locked, resumeAfter: [] }];
    const { boot, database } = yield* harness();
    const { first, second } = yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const first = yield* workflows.start("locked", { id: "a" }, { idempotencyKey: "a" });
        yield* workflows.waitFor(first.runId, status("paused"));
        const second = yield* workflows.start("locked", { id: "b" }, { idempotencyKey: "b" });
        yield* workflows.waitFor(second.runId, (run) => run.detail === "done");
        yield* workflows.resume(first.runId);
        yield* workflows.waitFor(first.runId, (run) => run.detail === "queue q");
        return { first, second };
      }),
      registered,
    );
    // Leave exactly the durable writes made when the holder ends and gives out its place,
    // before placesTaken can deliver the grant to the resumed engine.
    yield* Effect.gen(function* () {
      const store = yield* WorkflowStore.WorkflowStore;
      yield* store.runEnded(second.runId, "completed", null, null);
      const granted = yield* store.placesGiven;
      assert.deepStrictEqual(
        granted.map((place) => [place.run_id, place.state]),
        [[first.runId, "returning"]],
      );
    }).pipe(Effect.provide(WorkflowStore.layer.pipe(Layer.provide(database))), Effect.scoped);
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const recovered = yield* workflows.waitFor(
          first.runId,
          (run) => run.status === "paused" || run.detail === "done",
        );
        assert.equal(recovered.detail, "done");
      }),
      registered,
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("finds runs by a declared issue and by the pull request they opened", () =>
  Effect.gen(function* () {
    const exposed = exposedStore();
    const { boot } = yield* harness(exposed.layer);
    const issue = {
      projectId: ProjectId.make("project-1"),
      tracker: IssueTrackerKind.make("github"),
      host: "github.com",
      scope: "example/project",
      key: "42",
    };
    const issueUrl = "https://github.com/example/project/issues/42";
    const pullUrl = "https://github.com/example/project/pull/4";
    const definition = workflow("subject", { version: 1, payload: Schema.Struct({}) }, () =>
      Effect.andThen(
        subject(issue),
        Effect.asVoid(
          ask("ship", {
            title: "Ship?",
            choices: ["Yes", "No"],
          }),
        ),
      ),
    );
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const store = yield* exposed.store;
        const { runId } = yield* workflows.start("subject", {}, { idempotencyKey: "request" });
        yield* workflows.waitFor(runId, status("waiting"));
        const byIssue = yield* workflows.about({ subject: issueUrl, issue });
        assert.deepStrictEqual(
          byIssue.runs.map((run) => run.runId),
          [runId],
        );
        assert.deepStrictEqual(
          byIssue.questions.map((question) => question.name),
          ["ship"],
        );
        assert.deepInclude((yield* workflows.get(runId)).run.subject, { kind: "issue", url: null });

        yield* store.referenceNoted(runId, null, {
          kind: "pullRequest",
          key: "4",
          address: {},
          title: "A fix",
          url: pullUrl,
        });
        for (let index = 0; index < 500; index++) {
          const skipped = `skipped-${index}`;
          yield* store.runStarted({
            runId: skipped,
            workflow: "subject",
            version: 1,
            engineTag: "subject@1",
            idempotencyKey: skipped,
            input: {},
          });
          yield* store.referenceNoted(skipped, null, {
            kind: "pullRequest",
            key: "4",
            address: {},
            title: "A fix",
            url: pullUrl,
          });
          yield* store.runEnded(skipped, "skipped", null, null);
        }
        const byPull = yield* workflows.about({ subject: pullUrl });
        assert.lengthOf(byPull.runs, 500);
        assert.include(
          byPull.runs.map((run) => run.runId),
          runId,
        );
        assert.deepStrictEqual(
          byPull.questions.map((question) => question.runId),
          [runId],
        );
      }),
      [definition],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it("normalizes equivalent daily schedules while keeping older definitions loadable", () => {
  const equivalent = [
    daily("9:00"),
    daily("09:00"),
    daily(" 09:00 ", { weekdays: [] }),
    daily("09:00", { weekdays: [6, 5, 4, 3, 2, 1, 0] }),
  ];
  const standup = workflow(
    "standup",
    { version: 1, payload: Tick, triggers: equivalent },
    () => Effect.void,
  );
  assert.deepStrictEqual(
    standup.triggers.map((trigger) => ("id" in trigger ? trigger.id : "")),
    ["daily:09:00:all"],
  );
  assert.deepStrictEqual(
    checkTriggers("standup", [
      daily("9:00", { weekdays: [3, 1, 1] }),
      daily("09:00", { weekdays: [1, 3] }),
      daily("09:00", { weekdays: [2] }),
    ]).map((trigger) => ("id" in trigger ? trigger.id : "")),
    ["daily:09:00:1,3", "daily:09:00:2"],
  );
  assert.throws(
    () => checkTriggers("standup", [daily("09:00"), daily("09:00")]),
    /same schedule twice/,
  );
});

it.effect.each(["one legacy cursor", "both cursors", "receipt for a pruned run"] as const)(
  "continues a saved daily schedule with %s across restarts",
  (savedState) =>
    Effect.gen(function* () {
      const { boot, database } = yield* harness();
      const db = <A, E>(query: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
        Effect.flatMap(SqlClient.SqlClient, query).pipe(Effect.provide(database));
      const standup = (triggers: ReadonlyArray<ReturnType<typeof daily>>) => [
        workflow("standup", { version: 1, payload: Tick, triggers }, ({ scheduledAt }) =>
          Effect.succeed(scheduledAt),
        ),
      ];
      const swept = Effect.flatMap(Workflows.Workflows, (workflows) => workflows.sweep).pipe(
        Effect.andThen(
          db(
            (sql) =>
              sql<{
                idempotency_key: string;
              }>`SELECT idempotency_key FROM workflow_runs ORDER BY rowid`,
          ),
        ),
        Effect.map((runs) => runs.map((run) => run.idempotency_key)),
      );
      const saved = db(
        (sql) => sql<{ trigger_id: string; next_at: string }>`
      SELECT trigger_id, next_at FROM workflow_triggers ORDER BY trigger_id
    `,
      );
      const dailyAtNine = standup([daily("09:00")]);
      assert.deepStrictEqual(yield* boot(swept, dailyAtNine), []);
      const [first] = yield* saved;
      assert.isDefined(first);
      const legacy = "standup/daily:9:00:all";
      const canonical = "standup/daily:09:00:all";
      const due = first!.next_at;
      const pruned = savedState === "receipt for a pruned run";
      const multiple = savedState !== "one legacy cursor";
      yield* db((sql) => sql`UPDATE workflow_triggers SET trigger_id = ${legacy}`);
      if (multiple) {
        const later = DateTime.formatIso(
          DateTime.addDuration(DateTime.makeUnsafe(due), Duration.days(1)),
        );
        yield* db(
          (sql) => sql`
        INSERT INTO workflow_triggers (trigger_id, next_at) VALUES (${canonical}, ${later})
      `,
        );
      }
      if (pruned) {
        yield* db(
          (sql) => sql`
        INSERT INTO workflow_opened_run_receipts (workflow, idempotency_key)
        VALUES ('standup', ${`trigger:${legacy}:${due}`})
      `,
        );
      }

      yield* TestClock.setTime(Date.parse(due) + 60_000);
      const activeId = multiple ? canonical : legacy;
      const firstRun = pruned ? [] : [`trigger:${activeId}:${due}`];
      assert.deepStrictEqual(yield* boot(swept, dailyAtNine), firstRun);
      const rows = yield* saved;
      assert.deepStrictEqual(
        rows.map((row) => row.trigger_id),
        multiple ? [canonical, legacy] : [legacy],
      );
      const next = rows[0]!.next_at;
      assert.isAbove(Date.parse(next), Date.parse(due));
      assert.isTrue(rows.every((row) => row.next_at === next));

      // A committed start (or a pruned receipt) still counts after a crash before cursor advancement.
      yield* db((sql) => sql`UPDATE workflow_triggers SET next_at = ${due}`);
      const equivalent = standup([daily(" 9:00", { weekdays: [] }), daily("09:00")]);
      assert.deepStrictEqual(yield* boot(swept, equivalent), firstRun);
      yield* TestClock.setTime(Date.parse(next) + 60_000);
      assert.deepStrictEqual(yield* boot(swept, equivalent), [
        ...firstRun,
        `trigger:${activeId}:${next}`,
      ]);
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect.each(["ask", "leave"] as const)(
  "a workflow can %s a pool place before the engine link is published",
  (operation) =>
    Effect.gen(function* () {
      const { database } = yield* harness();
      const queued = yield* Deferred.make<string>();
      const left = yield* Deferred.make<void>();
      const definition = workflow("early-pool", { version: 1, payload: Schema.Struct({}) }, () =>
        within("startup", { limit: 1 }, Effect.void).pipe(
          Effect.andThen(Deferred.succeed(left, undefined)),
          Effect.andThen(Effect.asVoid(wait("stop here", { returns: Schema.Null }))),
        ),
      );
      const engine = engineWorkflow(definition);
      const storeLayer = Layer.effect(
        WorkflowStore.WorkflowStore,
        WorkflowStore.make.pipe(
          Effect.map((store) =>
            WorkflowStore.WorkflowStore.of({
              ...store,
              runStatus: (runId, status, detail) =>
                store
                  .runStatus(runId, status, detail)
                  .pipe(
                    Effect.andThen(
                      detail === "queue startup" ? Deferred.succeed(queued, runId) : Effect.void,
                    ),
                    Effect.asVoid,
                  ),
            }),
          ),
        ),
      );
      const layer = layerDefinition(definition, engine).pipe(
        Layer.provide(Layer.merge(layerEngineLink, layerKeyValues)),
        Layer.provide(Layer.succeed(WorkflowAgents, fakeAgents().service)),
        Layer.provideMerge(storeLayer),
        Layer.provideMerge(DurableWorkflowEngine.layerMemory),
        Layer.provideMerge(database),
      );
      yield* Effect.gen(function* () {
        const store = yield* WorkflowStore.WorkflowStore;
        yield* engine.execute({ idempotencyKey: "early", input: {} }, { discard: true });
        const runId = yield* Deferred.await(queued);
        const name = `${PLACE}startup`;
        if (operation === "ask") {
          assert.deepStrictEqual(
            (yield* store.placesUnwoken).map((place) => [place.run_id, place.name]),
            [[runId, name]],
          );
          return;
        }
        yield* store.placeAsked({ runId, name, pool: "startup", size: 1 });
        const waiting = yield* store.waitAt({ runId, wait: name });
        const value = { expired: false, value: null };
        yield* store.waitSignalled(runId, name, waiting!.token, value);
        yield* DurableDeferred.succeed(wakeOf(name), {
          token: waiting!.token as DurableDeferred.Token,
          value,
        });
        yield* Deferred.await(left);
        const sql = yield* SqlClient.SqlClient;
        assert.deepStrictEqual(
          yield* sql`SELECT name FROM workflow_pool_places WHERE run_id = ${runId}`,
          [],
        );
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);

it.effect("a run is running during a step that retakes a pool place", () =>
  Effect.gen(function* () {
    const working = yield* Deferred.make<void>();
    const finish = yield* Deferred.make<void>();
    let tries = 0;
    const definition = workflow(
      "resume-pool",
      { version: 1, payload: Schema.Struct({}), concurrency: 1, resumeAfter: [] },
      () =>
        step(
          "build",
          { returns: Schema.Void, ...once },
          Effect.suspend(() => {
            if (tries++ === 0) return Effect.fail("retry the build");
            return Deferred.succeed(working, undefined).pipe(
              Effect.andThen(Deferred.await(finish)),
            );
          }),
        ),
    );
    const { boot } = yield* harness();
    yield* boot(
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        const { runId } = yield* workflows.start("resume-pool", {}, { idempotencyKey: "build" });
        yield* workflows.waitFor(runId, status("paused"));
        yield* workflows.resume(runId);
        yield* Deferred.await(working);
        const { run } = yield* workflows.get(runId);
        yield* Deferred.succeed(finish, undefined);
        assert.deepStrictEqual([run.status, run.detail], ["running", null]);
        yield* workflows.waitFor(runId, status("completed"));
      }),
      [definition],
    );
  }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
);
