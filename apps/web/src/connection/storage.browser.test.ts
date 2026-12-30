import { Persistence } from "@t3tools/client-runtime/platform";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { TestClock } from "effect/testing";

import { stubGlobal } from "../../test/render";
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

describe("saved threads", () => {
  const settled = <A>(request: IDBRequest<A>) =>
    new Promise<A>((resolve, reject) => {
      request.addEventListener("success", () => resolve(request.result));
      request.addEventListener("error", () => reject(request.error));
    });
  const withThreadRows = <A>(use: (rows: IDBObjectStore) => IDBRequest<A>) =>
    Effect.promise(async () => {
      const database = await settled(indexedDB.open("t3code:connection-runtime"));
      try {
        return await settled(
          use(database.transaction("thread", "readwrite").objectStore("thread")),
        );
      } finally {
        database.close();
      }
    });
  const projection = makeThreadProjectionFixture();
  const threadId = projection.thread.id;

  it.effect("are stored gzipped, and replace a plain copy from an older version", () =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("packed-thread");
      const key = `${environmentId}:${threadId}`;
      const snapshot = { snapshotSequence: 7, projection };
      const packed = { head: expect.any(String), gzip: expect.any(Uint8Array) };

      yield* cache.saveThread(environmentId, snapshot);
      const row = yield* withThreadRows((rows) => rows.get(key));
      expect(row).toEqual(packed);
      expect(yield* cache.loadThread(environmentId, threadId)).toEqual(Option.some(snapshot));

      const text = yield* Effect.promise(() =>
        new Response(
          new Blob([row.gzip]).stream().pipeThrough(new DecompressionStream("gzip")),
        ).text(),
      );
      expect(text.startsWith(`${row.head}"projection":`)).toBe(true);
      yield* withThreadRows((rows) => rows.put(text, key));
      expect(yield* cache.loadThread(environmentId, threadId)).toEqual(Option.some(snapshot));

      yield* cache.saveThread(environmentId, snapshot);
      expect(yield* withThreadRows((rows) => rows.get(key))).toEqual(packed);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );

  /** Holds the first compression until released; later ones run as usual. */
  const holdFirstCompression = () => {
    const NativeCompressionStream = CompressionStream;
    const started = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    let held = false;
    const stub = stubGlobal(
      "CompressionStream",
      function HeldCompressionStream(format: CompressionFormat) {
        const native = new NativeCompressionStream(format);
        if (held) return native;
        held = true;
        const gate = new TransformStream<Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>>({
          transform: async (chunk, controller) => {
            started.resolve();
            await released.promise;
            controller.enqueue(chunk);
          },
        });
        void gate.readable.pipeTo(native.writable);
        return { readable: native.readable, writable: gate.writable };
      },
    );
    return {
      started: started.promise,
      release: released.resolve,
      [Symbol.dispose]: () => stub[Symbol.dispose](),
    };
  };

  it.effect(
    "keeps a newer saved thread and an in-flight restore when a deletion arrives late",
    () =>
      Effect.gen(function* () {
        const cache = yield* Persistence.EnvironmentCacheStore;
        const environmentId = EnvironmentId.make("late-delete");
        const deletion = { snapshotSequence: 6, eventLogId: "log-a" };
        yield* cache.saveThread(environmentId, {
          snapshotSequence: 5,
          eventLogId: "log-a",
          projection,
        });
        yield* cache.removeThread(environmentId, threadId, deletion);
        expect(yield* cache.loadThread(environmentId, threadId)).toEqual(Option.none());

        yield* cache.saveThread(environmentId, {
          snapshotSequence: 7,
          eventLogId: "log-a",
          projection,
        });
        yield* cache.removeThread(environmentId, threadId, deletion);
        expect(
          Option.getOrThrow(yield* cache.loadThread(environmentId, threadId)).snapshotSequence,
        ).toBe(7);

        using compression = holdFirstCompression();
        const restored = yield* Effect.forkChild(
          cache.saveThread(environmentId, {
            snapshotSequence: 2,
            eventLogId: "log-b",
            projection,
          }),
        );
        yield* Effect.promise(() => compression.started);
        yield* cache.removeThread(environmentId, threadId, deletion);
        compression.release();
        yield* Fiber.join(restored);
        expect(Option.getOrThrow(yield* cache.loadThread(environmentId, threadId)).eventLogId).toBe(
          "log-b",
        );
      }).pipe(Effect.provide(ConnectionStorage.layer)),
  );

  it.effect.each([
    { during: "a newer save", expected: Option.some(8) },
    { during: "a removal", expected: Option.none() },
    { during: "an environment clear", expected: Option.none() },
  ])("a save still compressing does not undo $during", ({ during, expected }) =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make(`compressing during ${during}`);
      using compression = holdFirstCompression();
      const older = yield* Effect.forkChild(
        cache.saveThread(environmentId, { snapshotSequence: 7, projection }),
      );
      yield* Effect.promise(() => compression.started);
      yield* during === "a newer save"
        ? cache.saveThread(environmentId, { snapshotSequence: 8, projection })
        : during === "a removal"
          ? cache.removeThread(environmentId, threadId)
          : cache.clear(environmentId);
      compression.release();
      yield* Fiber.join(older);

      const loaded = yield* cache.loadThread(environmentId, threadId);
      expect(Option.map(loaded, (snapshot) => snapshot.snapshotSequence)).toEqual(expected);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );

  it.effect.each([
    {
      failure: "cannot start",
      stub: function UnavailableCompressionStream() {
        throw new Error("no compression");
      },
    },
    {
      failure: "breaks partway",
      stub: class extends TransformStream {
        constructor() {
          super({ transform: () => Promise.reject(new Error("broken compression")) });
        }
      },
    },
  ])("a save whose compression $failure fails like any other and keeps the last copy", ({ stub }) =>
    Effect.gen(function* () {
      const cache = yield* Persistence.EnvironmentCacheStore;
      const environmentId = EnvironmentId.make("failed-compression");
      yield* cache.saveThread(environmentId, { snapshotSequence: 7, projection });
      using _broken = stubGlobal("CompressionStream", stub);

      const error = yield* Effect.flip(
        cache.saveThread(environmentId, { snapshotSequence: 8, projection }),
      );
      expect(error).toMatchObject({
        _tag: "ConnectionPersistenceError",
        operation: "save-thread",
      });
      const loaded = yield* cache.loadThread(environmentId, threadId);
      expect(Option.getOrThrow(loaded).snapshotSequence).toBe(7);
    }).pipe(Effect.provide(ConnectionStorage.layer)),
  );
});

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
