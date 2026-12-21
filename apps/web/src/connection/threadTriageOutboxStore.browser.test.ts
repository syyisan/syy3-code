import { CommandId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";

import { browserThreadTriageOutboxStore as store } from "./threadTriageOutboxStore";

const KEY = "t3code:thread-triage-outbox";
const environmentId = EnvironmentId.make("triage-outbox");
const entry = (id: string) => ({
  environmentId,
  threadId: ThreadId.make(id),
  commandId: CommandId.make(id),
  action: { type: "settle" as const },
  queuedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
  seen: "",
});
const add = (id: string) => store.update((stored) => [...stored, entry(id)]);
const clean = Effect.sync(() => {
  vi.unstubAllGlobals();
  window.localStorage.removeItem(KEY);
});

it.effect("waits for another tab that holds the outbox", () =>
  Effect.gen(function* () {
    const held = Promise.withResolvers<void>();
    const taken = Promise.withResolvers<void>();
    const otherTab = navigator.locks.request(KEY, () => {
      taken.resolve();
      return held.promise;
    });
    yield* Effect.promise(() => taken.promise);
    const adding = yield* add("waiting").pipe(Effect.forkChild({ startImmediately: true }));
    const { pending } = yield* Effect.promise(() => navigator.locks.query());
    expect(pending?.map((lock) => lock.name)).toContain(KEY);
    expect(window.localStorage.getItem(KEY)).toBeNull();
    held.resolve();
    yield* Effect.promise(() => otherTab);
    expect(yield* Fiber.join(adding)).toHaveLength(1);
    expect(window.localStorage.getItem(KEY)).toContain("waiting");
  }).pipe(Effect.ensuring(clean)),
);

it.effect("stores changes where the page has no Web Locks", () =>
  Effect.gen(function* () {
    vi.stubGlobal("navigator", { locks: undefined });
    yield* add("first");
    yield* add("second");
    expect((yield* store.update((stored) => stored)).map((item) => item.commandId)).toEqual([
      "first",
      "second",
    ]);
    yield* store.clearEnvironment(environmentId);
    expect(yield* store.update((stored) => stored)).toEqual([]);
  }).pipe(Effect.ensuring(clean)),
);
