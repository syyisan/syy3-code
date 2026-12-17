import * as NodeServices from "@effect/platform-node/NodeServices";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import { watchDirectoryEntry, watchDirectoryPath } from "./watchDirectoryReplacements.ts";

// Watches under this root open but report only what a test sends.
const silent = vi.hoisted(() => ({
  root: null as string | null,
  listeners: new Map<string, (event: string, filename: string | null) => void>(),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const watch = (...args: Parameters<typeof actual.watch>) => {
    const [path, listener] = args;
    if (path !== silent.root) return actual.watch(...args);
    const report = listener as (event: string, filename: string | null) => void;
    silent.listeners.set(silent.root, report);
    return { on: () => undefined, close: () => silent.listeners.delete(path as string) };
  };
  return { ...actual, watch };
});

it.live.skipIf(!symlinksSupported)(
  "backs off stopped watches for an unchanged linked directory",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped();
      const entry = path.join(base, "linked");
      const first = path.join(base, "first", "themes");
      const second = path.join(base, "second", "themes");
      yield* fs.makeDirectory(first, { recursive: true });
      yield* fs.makeDirectory(second, { recursive: true });
      yield* fs.symlink(first, entry);
      const firstIdentity = yield* fs.stat(first);
      const secondIdentity = yield* fs.stat(second);
      let identity = firstIdentity;
      const events = yield* Queue.unbounded<"probe" | "refresh">();

      // An ended child emits a final refresh, as it does when registration fails.
      yield* watchDirectoryPath(entry, Stream.succeed(undefined), Effect.succeed(false)).pipe(
        Stream.runForEach(() => Queue.offer(events, "refresh")),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            stat: (file) =>
              file === entry
                ? Queue.offer(events, "probe").pipe(Effect.map(() => identity))
                : fs.stat(file),
          }),
        ),
        Effect.forkScoped,
      );
      assert.deepEqual(
        yield* Queue.takeN(events, 10),
        // Each acquire stats too: the first, a retry after 1 tick, then after 2 more.
        [
          "probe",
          "probe",
          "refresh",
          "probe",
          "probe",
          "refresh",
          "probe",
          "probe",
          "probe",
          "refresh",
        ],
      );

      identity = secondIdentity;
      assert.deepEqual(yield* Queue.takeN(events, 3), ["probe", "probe", "refresh"]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.live.skipIf(!symlinksSupported)(
  "rebuilds when a probe sees a tree other than the one the watches were acquired on",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const base = yield* fs.makeTempDirectoryScoped();
      const entry = path.join(base, "linked");
      const first = path.join(base, "first");
      const second = path.join(base, "second");
      yield* fs.makeDirectory(first);
      yield* fs.makeDirectory(second);
      yield* fs.symlink(first, entry);
      const a = yield* fs.stat(first);
      const b = yield* fs.stat(second);
      // Probe A, acquire A, probe B, swap back and acquire A, then B returns for the next probe.
      const identities = [a, a, b, a, b, b];
      const refreshes = yield* Queue.unbounded<void>();

      yield* watchDirectoryPath(
        entry,
        Stream.concat(Stream.succeed(undefined), Stream.never),
        Effect.succeed(false),
      ).pipe(
        Stream.runForEach(() => Queue.offer(refreshes, undefined)),
        Effect.provideService(
          FileSystem.FileSystem,
          FileSystem.FileSystem.of({
            ...fs,
            stat: (file) =>
              file === entry ? Effect.sync(() => identities.shift() ?? b) : fs.stat(file),
          }),
        ),
        Effect.forkScoped,
      );
      yield* Queue.takeN(refreshes, 3);
      assert.deepEqual(identities, []);
    }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect.each([
  { name: "a same-mode chmod", replace: false, expected: false },
  { name: "a replacement", replace: true, expected: true },
] as const)("reports a parent rename event for $name: $expected", ({ replace, expected }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = path.resolve(yield* fs.makeTempDirectoryScoped());
    silent.root = root;
    const entry = path.join(root, "codex-home");
    yield* fs.makeDirectory(entry, { mode: 0o700 });
    const ready = yield* Deferred.make<void>();
    const pull = yield* Stream.toPull(watchDirectoryEntry(entry, ready));
    const next = yield* pull.pipe(Effect.timeoutOption("1 second"), Effect.forkScoped);
    yield* Deferred.await(ready);

    // Linux reports chmod on a directory as a "rename" of it in the parent watch.
    if (replace) {
      // Recreating in place can get back the same inode and birth time, so create the new
      // directory while the old one exists. Windows cannot rename over a directory.
      const replacement = path.join(root, "codex-home.next");
      yield* fs.makeDirectory(replacement, { mode: 0o700 });
      yield* fs.remove(entry, { recursive: true });
      yield* fs.rename(replacement, entry);
    } else {
      yield* fs.chmod(entry, 0o700);
    }
    const listener = silent.listeners.get(root);
    assert.isDefined(listener);
    listener("rename", "codex-home");

    yield* TestClock.adjust("1 second");
    assert.equal(Option.isSome(yield* Fiber.join(next)), expected);
  }).pipe(Effect.provide(NodeServices.layer)),
);
