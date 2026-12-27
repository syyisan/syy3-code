import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";

import { makeThreadProjectionFixture } from "../test-fixtures";
import * as ConnectionStorage from "./storage";

describe("IndexedDB query cache", () => {
  it.effect("round trips per environment and clears with the environment", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const first = EnvironmentId.make("query-first");
      yield* store.save(first, "pr", "cached");
      expect(yield* store.load(first, "pr")).toEqual(Option.some("cached"));
      expect(yield* store.load(EnvironmentId.make("query-second"), "pr")).toEqual(Option.none());
      yield* (yield* Persistence.EnvironmentCacheStore).clear(first);
      expect(yield* store.load(first, "pr")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );

  it.effect("two tabs' bursts of saves end within 256 rows and 32 MiB", () =>
    Effect.gen(function* () {
      const openTab = Layer.build(Layer.fresh(ConnectionStorage.layer)).pipe(
        Effect.map((context) => Context.get(context, EnvironmentQueryStore)!),
      );
      const tabs = [yield* openTab, yield* openTab];
      const environmentId = EnvironmentId.make("query-bounded");
      const saveAll = (keys: ReadonlyArray<string>, payload: (key: string) => string) =>
        Effect.forEach(keys, (key, index) =>
          tabs[index % 2]!.save(environmentId, key, payload(key)).pipe(
            Effect.andThen(TestClock.adjust("1 millis")),
          ),
        );
      const loadAll = (keys: ReadonlyArray<string>) =>
        Effect.forEach(keys, (key) => tabs[0]!.load(environmentId, key)).pipe(
          Effect.map((loaded) => loaded.filter(Option.isSome).map((stored) => stored.value)),
        );

      const rows = Array.from({ length: 300 }, (_, index) => `row-${index}`);
      yield* saveAll(rows, (key) => key);
      const keptRows = yield* loadAll(rows);
      expect(keptRows.length).toBeLessThanOrEqual(256);
      expect(keptRows).not.toContain("row-0");
      expect(keptRows).toContain("row-299");

      const answer = "x".repeat(4 * 1024 * 1024);
      const large = Array.from({ length: 9 }, (_, index) => `large-${index}`);
      yield* saveAll(large, () => answer);
      const keptBytes = (yield* loadAll([...rows, ...large])).reduce(
        (total, payload) => total + payload.length,
        0,
      );
      expect(keptBytes).toBeLessThanOrEqual(32 * 1024 * 1024);
      expect(yield* tabs[1]!.load(environmentId, "large-8")).toEqual(Option.some(answer));
    }),
  );

  it.effect("drops the older copy when an answer grows too large to keep", () =>
    Effect.gen(function* () {
      const store = (yield* EnvironmentQueryStore)!;
      const environmentId = EnvironmentId.make("query-oversize");
      yield* store.save(environmentId, "diff", "small");
      yield* store.save(environmentId, "diff", "x".repeat(4 * 1024 * 1024 + 1));
      expect(yield* store.load(environmentId, "diff")).toEqual(Option.none());
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

it.effect("opens a saved thread whose text is gzipped", () =>
  Effect.gen(function* () {
    const cache = yield* Persistence.EnvironmentCacheStore;
    const environmentId = EnvironmentId.make("packed-thread");
    const projection = makeThreadProjectionFixture();
    yield* cache.saveThread(environmentId, { snapshotSequence: 7, projection });
    yield* Effect.promise(async () => {
      const settled = <A>(request: IDBRequest<A>) =>
        new Promise<A>((resolve, reject) => {
          request.addEventListener("success", () => resolve(request.result));
          request.addEventListener("error", () => reject(request.error));
        });
      const database = await settled(indexedDB.open("t3code:connection-runtime"));
      const key = `${environmentId}:${projection.thread.id}`;
      const text: string = await settled(
        database.transaction("thread").objectStore("thread").get(key),
      );
      const gzip = await new Response(
        new Blob([text]).stream().pipeThrough(new CompressionStream("gzip")),
      ).arrayBuffer();
      const store = database.transaction("thread", "readwrite").objectStore("thread");
      await settled(
        store.put(
          { head: text.slice(0, text.indexOf('"projection":')), gzip: new Uint8Array(gzip) },
          key,
        ),
      );
      database.close();
    });

    const loaded = Option.getOrThrow(yield* cache.loadThread(environmentId, projection.thread.id));
    expect(loaded.snapshotSequence).toBe(7);
    expect(loaded.projection.thread.id).toBe(projection.thread.id);
  }).pipe(Effect.provide(ConnectionStorage.layer)),
);

it.effect("checks that a connection can be saved without leaving anything in the catalog", () =>
  Effect.gen(function* () {
    const registrations = yield* Persistence.ConnectionRegistrationStore;
    const catalogRows = Effect.promise(
      () =>
        new Promise<ReadonlyArray<IDBValidKey>>((resolve, reject) => {
          const opened = indexedDB.open("t3code:connection-runtime");
          opened.addEventListener("error", () => reject(opened.error));
          opened.addEventListener("success", () => {
            const database = opened.result;
            const keys = database.transaction("catalog").objectStore("catalog").getAllKeys();
            keys.addEventListener("error", () => reject(keys.error));
            keys.addEventListener("success", () => {
              database.close();
              resolve(keys.result);
            });
          });
        }),
    );
    yield* registrations.setPinned(EnvironmentId.make("pinned"), true);
    const before = yield* catalogRows;

    yield* registrations.assertCanSave;

    expect(before).not.toEqual([]);
    expect(yield* catalogRows).toEqual(before);
  }).pipe(Effect.provide(ConnectionStorage.layer)),
);
