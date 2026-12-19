import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { type ClientActivityReportInput, EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { useThreadPopoutStore, type ThreadPopout } from "../threadPopoutStore.ts";
import {
  layer,
  observeBackgroundActivitySubscription,
  retainedBackgroundScopes,
} from "./backgroundActivityReporter.ts";

const reports = vi.hoisted(() => [] as Array<ClientActivityReportInput>);
vi.mock(import("@t3tools/client-runtime/rpc"), async (importOriginal) => {
  const { sync } = await import("effect/Effect");
  return {
    ...(await importOriginal()),
    request: ((_method: string, input: ClientActivityReportInput) =>
      sync(() => void reports.push(input))) as never,
  };
});

describe("wasRecentlyInteracted", () => {
  it.effect("retains an observed subscription until its returned finalizer runs", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("environment-observation-test");
      const scope = { type: "vcs-status" as const, cwd: "/repo" };
      const releasePassive = yield* observeBackgroundActivitySubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: scope.cwd, includeRemote: false },
      });
      expect(retainedBackgroundScopes(environmentId)).toEqual([]);
      const release = yield* observeBackgroundActivitySubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: scope.cwd },
      });

      expect(retainedBackgroundScopes(environmentId)).toEqual([scope]);

      yield* releasePassive;
      expect(retainedBackgroundScopes(environmentId)).toEqual([scope]);

      yield* release;
      expect(retainedBackgroundScopes(environmentId)).toEqual([]);
    }),
  );

  it.effect("keeps delimiter-containing environment and scope values distinct", () =>
    Effect.gen(function* () {
      const firstEnvironmentId = EnvironmentId.make("a");
      const secondEnvironmentId = EnvironmentId.make("a:vcs-status:b");
      const releaseFirst = yield* observeBackgroundActivitySubscription({
        environmentId: firstEnvironmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "b:vcs-status:c" },
      });
      const releaseSecond = yield* observeBackgroundActivitySubscription({
        environmentId: secondEnvironmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "c" },
      });

      expect(retainedBackgroundScopes(firstEnvironmentId)).toEqual([
        { type: "vcs-status", cwd: "b:vcs-status:c" },
      ]);
      expect(retainedBackgroundScopes(secondEnvironmentId)).toEqual([
        { type: "vcs-status", cwd: "c" },
      ]);

      yield* Effect.all([releaseFirst, releaseSecond]);
    }),
  );
});

describe("layer", () => {
  beforeEach(() => {
    const target = new EventTarget();
    const listeners = {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
    };
    const document = { ...listeners, visibilityState: "visible", hasFocus: () => true };
    vi.stubGlobal("window", {
      ...listeners,
      document,
      localStorage: { getItem: () => "client", setItem: () => undefined },
    });
    vi.stubGlobal("document", document);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // As when an environment's connection is torn down while its report is in flight.
  it.effect("keeps reporting after a report is interrupted", () =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make(
        new Map([[EnvironmentId.make("environment-reporter-test"), {}]]),
      );
      let calls = 0;
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        run: () => {
          calls += 1;
          return calls === 1 ? Effect.failCause(Cause.interrupt()) : Effect.void;
        },
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(1);

      yield* TestClock.adjust("25 seconds");
      expect(calls).toBe(2);
    }),
  );

  it.effect("keeps reporting after a report never settles", () =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make(
        new Map([[EnvironmentId.make("environment-reporter-test"), {}]]),
      );
      let calls = 0;
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        run: () => {
          calls += 1;
          return calls === 1 ? Effect.never : Effect.void;
        },
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(1);

      yield* TestClock.adjust("25 seconds");
      expect(calls).toBe(2);
    }),
  );

  it.effect("counts focus and input in a thread pop-out until it closes", () =>
    Effect.gen(function* () {
      const view = new EventTarget();
      const popout = {
        window: Object.assign(view, {
          document: Object.assign(new EventTarget(), {
            visibilityState: "visible",
            hasFocus: () => true,
          }),
        }),
      } as unknown as ThreadPopout;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => useThreadPopoutStore.setState({ popouts: [] })),
      );
      vi.spyOn(document, "hasFocus").mockReturnValue(false);
      reports.length = 0;
      const entries = yield* SubscriptionRef.make(
        new Map([[EnvironmentId.make("environment-reporter-test"), {}]]),
      );
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        run: (_environmentId: EnvironmentId, effect: Effect.Effect<void>) => effect,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      // Past the recent-interaction window, and between two scheduled reports.
      yield* TestClock.adjust("60 seconds");
      expect(reports.at(-1)).toMatchObject({ focused: false, recentlyInteracted: false });

      useThreadPopoutStore.setState({ popouts: [popout] });
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)).toMatchObject({ focused: true, recentlyInteracted: false });

      view.dispatchEvent(new Event("keydown"));
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)).toMatchObject({ focused: true, recentlyInteracted: true });

      useThreadPopoutStore.setState({ popouts: [] });
      yield* TestClock.adjust("75 seconds");
      view.dispatchEvent(new Event("keydown"));
      yield* TestClock.adjust("1 second");
      expect(reports.at(-1)).toMatchObject({ focused: false, recentlyInteracted: false });
    }),
  );
});
