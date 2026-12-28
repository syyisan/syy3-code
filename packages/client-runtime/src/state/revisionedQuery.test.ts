import { VcsStatusResult } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import {
  branchChangesStatusRevision,
  revisionedQuery,
  workingTreeStatusRevision,
} from "./revisionedQuery.ts";

const decodeStatus = Schema.decodeSync(VcsStatusResult);
const status = (insertions: number, path = "a.txt", headSha = "sha-a", refName = "dev") =>
  decodeStatus({
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName,
    headSha,
    hasWorkingTreeChanges: insertions > 0,
    workingTree: {
      rootPath: "/repo",
      files: insertions > 0 ? [{ path, insertions, deletions: 0 }] : [],
      insertions,
      deletions: 0,
    },
    hasUpstream: true,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
  });

it("rereads the Uncommitted list when Git status reports a commit no mutation made", async () => {
  let reads = 0;
  const query = Atom.make(() => (reads += 1)).pipe(Atom.keepAlive);
  const registry = AtomRegistry.make();
  // Mobile reads the working tree without a workspace mutation id.
  const read = (current: VcsStatusResult) => {
    const detail = workingTreeStatusRevision(current);
    return registry.mount(revisionedQuery(query, null, detail === undefined ? {} : { detail }));
  };

  const dirty = read(status(1));
  await Promise.resolve();
  expect(reads).toBe(1);
  // The same status read again, as a rerender does, does not refetch.
  read(status(1));
  await Promise.resolve();
  expect(reads).toBe(1);

  read(status(0));
  await Promise.resolve();
  expect(reads).toBe(2);

  // A pull or reset moves HEAD with the same totals.
  read(status(0, "a.txt", "sha-b"));
  await Promise.resolve();
  expect(reads).toBe(3);
  dirty();
});

it("rereads the Uncommitted list when a different file changes at the same totals", async () => {
  let reads = 0;
  const query = Atom.make(() => (reads += 1)).pipe(Atom.keepAlive);
  const registry = AtomRegistry.make();
  const read = (current: VcsStatusResult) => {
    const detail = workingTreeStatusRevision(current);
    return registry.mount(revisionedQuery(query, null, detail === undefined ? {} : { detail }));
  };

  const first = read(status(1, "first.txt"));
  await Promise.resolve();
  expect(reads).toBe(1);

  read(status(1, "second.txt"));
  await Promise.resolve();
  expect(reads).toBe(2);
  first();
});

it("rereads the branch diff when the first status it sees is for a branch checked out since", async () => {
  let reads = 0;
  const query = Atom.make(() => (reads += 1)).pipe(Atom.keepAlive);
  const registry = AtomRegistry.make();
  const read = (current: VcsStatusResult | undefined) => {
    const detail = branchChangesStatusRevision(current);
    return registry.mount(
      revisionedQuery(query, "mutation-1", detail === undefined ? {} : { detail }),
    );
  };

  // Read while status is still pending, as the first branch.
  const pending = read(undefined);
  await Promise.resolve();
  expect(reads).toBe(1);

  read(status(0, "a.txt", "sha-b", "second-topic"));
  await Promise.resolve();
  expect(reads).toBe(2);
  // The same status read again, as a rerender does, does not refetch.
  read(status(0, "a.txt", "sha-b", "second-topic"));
  await Promise.resolve();
  expect(reads).toBe(2);
  pending();
});

it("hides an older revision's value until a refetch succeeds, even past a failed one", async () => {
  type Result = AsyncResult.AsyncResult<string, string>;
  let current: Result = AsyncResult.success("dev commits");
  const source = Atom.make(() => current).pipe(Atom.keepAlive);
  // A refetch keeps the last value while it waits, as an environment query does.
  const query = Atom.readable(
    (get) => get(source),
    (refresh) => {
      current = AsyncResult.waiting(current);
      refresh(source);
    },
  );
  const registry = AtomRegistry.make();
  const settle = (next: Result) => {
    current = next;
    registry.refresh(source);
  };
  const list = (detail: string) => revisionedQuery(query, null, { detail, hideStale: true });
  registry.mount(list("dev"));
  await Promise.resolve();
  settle(AsyncResult.success("dev commits"));

  const topic = list("topic");
  registry.mount(topic);
  const shown = () => Option.getOrNull(AsyncResult.value(registry.get(topic)));
  expect(shown()).toBeNull();
  await Promise.resolve();
  expect(registry.get(topic).waiting).toBe(true);
  expect(shown()).toBeNull();

  settle(
    AsyncResult.failure(Cause.fail("offline"), {
      previousSuccess: Option.some(AsyncResult.success("dev commits")),
    }),
  );
  expect(registry.get(topic)._tag).toBe("Failure");
  expect(shown()).toBeNull();

  settle(AsyncResult.success("topic commits"));
  expect(shown()).toBe("topic commits");
  // A reread under the same revision keeps showing the list.
  registry.refresh(topic);
  expect(shown()).toBe("topic commits");
});
