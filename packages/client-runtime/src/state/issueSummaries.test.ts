import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  WS_METHODS,
  type IssueRef,
  type IssueSummariesInput,
  type IssueSummary,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry, type AsyncResult } from "effect/reactivity";

import { AVAILABLE_CONNECTION_STATE, BearerConnectionTarget } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createIssueEnvironmentAtoms } from "./issues.ts";

const environmentId = EnvironmentId.make("issues-environment");
const project = ProjectId.make("project");
const otherProject = ProjectId.make("other-project");
const GITLAB = IssueTrackerKind.make("gitlab");

const ref = (projectId: ProjectId, key: string): IssueRef => ({
  projectId,
  tracker: GITLAB,
  host: "gitlab.com",
  scope: "acme/app",
  key,
});

const makeHarness = Effect.fnUntraced(function* () {
  const reads: IssueSummariesInput[] = [];
  const details: IssueRef[] = [];
  let updatedAt = "2026-10-01T00:00:00.000Z";
  const issue = (input: Pick<IssueRef, "scope">, key: string): IssueSummary => ({
    tracker: GITLAB,
    host: "gitlab.com",
    scope: input.scope,
    key,
    displayKey: `#${key}`,
    title: `Issue ${key}`,
    url: `https://gitlab.com/${input.scope}/-/issues/${key}`,
    author: null,
    state: { category: "open", name: "opened" },
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt,
    closedAt: null,
    assignees: [],
    labels: [],
    commentCount: 0,
  });
  const session = (gitLabIssueSummaries: boolean) =>
    Option.some({
      client: {
        [WS_METHODS.issuesSummaries]: (input: IssueSummariesInput) =>
          Effect.sync(() => {
            reads.push(input);
            // A second binding may see fewer issues even when both point at one repository.
            return input.keys
              .toReversed()
              .filter((key) => input.projectId !== otherProject || key !== "2")
              .map((key) => issue(input, key));
          }),
        [WS_METHODS.issuesDetail]: (input: IssueRef) =>
          Effect.sync(() => {
            details.push(input);
            return { ...issue(input, input.key), body: "", comments: [], commentsCursor: null };
          }),
      },
      initialConfig: Effect.succeed({
        environment: { capabilities: { issues: true, gitLabIssueSummaries } },
      }),
    } as unknown as RpcSession);
  const current = yield* SubscriptionRef.make(session(true));
  const supervisor = {
    target: new BearerConnectionTarget({ environmentId, label: "Test", connectionId: "test" }),
    session: current,
    state: yield* SubscriptionRef.make({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected" as const,
    }),
  } as EnvironmentSupervisor.EnvironmentSupervisor["Service"];
  const runtime = Atom.runtime(
    Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, {
      run: (_id, effect) =>
        Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      followStream: (_id, stream) =>
        Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    } as EnvironmentRegistry.EnvironmentRegistry["Service"]),
  );
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
    Effect.sync(() => value.dispose()),
  );
  const read = <A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) =>
    AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true }).pipe(
      Effect.tap(() => Effect.yieldNow),
    );
  return {
    issues: createIssueEnvironmentAtoms(runtime),
    registry,
    read,
    reads,
    details,
    connect: (summaries: boolean) => SubscriptionRef.set(current, session(summaries)),
    touch: () => {
      updatedAt = "2026-10-02T00:00:00.000Z";
    },
  };
});

describe("linked GitLab issue summaries", () => {
  it.live("shares one read per project binding and never reads a discussion", () =>
    Effect.gen(function* () {
      const { issues, registry, read, reads, details, connect } = yield* makeHarness();
      const links = [
        ...["1", "2", "3", "4"].map((key) => ref(project, key)),
        ...["1", "2"].map((key) => ref(otherProject, key)),
      ];
      const atoms = links.map((input) => issues.linked(environmentId, input as never, "summary"));
      for (const atom of atoms) registry.mount(atom);

      const answers = yield* Effect.forEach(atoms, read);
      expect(answers.map((answer) => answer?.key ?? null)).toEqual(["1", "2", "3", "4", "1", null]);
      expect(reads.map((input) => [input.projectId, input.keys])).toEqual([
        [project, ["1", "2", "3", "4"]],
        [otherProject, ["1", "2"]],
      ]);
      expect(details).toEqual([]);

      // A mounted badge can outlive a reconnect to an older server, which has no such method.
      yield* connect(false);
      registry.refresh(atoms[0]!);
      expect(yield* read(atoms[0]!)).toBeNull();
      expect(reads).toHaveLength(2);
    }).pipe(Effect.scoped),
  );

  it.live("rereads a shown badge only when the opened issue differs from it", () =>
    Effect.gen(function* () {
      const { issues, registry, read, reads, touch } = yield* makeHarness();
      const target = { environmentId, input: ref(project, "1") };
      // Opening an issue with no badge must not ask for one.
      yield* read(issues.detail({ environmentId, input: ref(project, "9") }));
      expect(reads).toHaveLength(0);

      const badge = issues.summary(target);
      registry.mount(badge);
      yield* read(badge);
      yield* read(issues.detail(target));
      yield* read(badge);
      expect(reads).toHaveLength(1);

      touch();
      registry.refresh(issues.detail(target));
      yield* read(issues.detail(target));
      expect((yield* read(badge))?.updatedAt).toBe("2026-10-02T00:00:00.000Z");
      expect(reads).toHaveLength(2);
    }).pipe(Effect.scoped),
  );
});
