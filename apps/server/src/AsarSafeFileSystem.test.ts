import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import { vi } from "vite-plus/test";

import * as AsarSafeFileSystem from "./AsarSafeFileSystem.ts";

const layer = AsarSafeFileSystem.layer.pipe(Layer.provide(NodeServices.layer));

const withOriginalFs = <A, E, R>(
  rm: (path: string, options: unknown) => Promise<void>,
  effect: Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const real = process.getBuiltinModule.bind(process);
      return vi
        .spyOn(process, "getBuiltinModule")
        .mockImplementation(((id: string) =>
          id === "original-fs" ? { promises: { rm } } : real(id as never)) as never);
    }),
    () => effect,
    (spy) => Effect.sync(() => spy.mockRestore()),
  );

it.effect("removes a folder recursively through original-fs when Electron provides it", () =>
  Effect.gen(function* () {
    const calls: Array<{ readonly path: string; readonly options: unknown }> = [];
    yield* withOriginalFs(
      async (path, options) => void calls.push({ path, options }),
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        yield* fileSystem.remove("/worktree", { recursive: true, force: true });
      }).pipe(Effect.provide(layer)),
    );
    assert.deepEqual(calls, [{ path: "/worktree", options: { recursive: true, force: true } }]);
  }),
);

it.effect("reports an original-fs failure as a platform error", () =>
  Effect.gen(function* () {
    const error = yield* withOriginalFs(
      () => Promise.reject(Object.assign(new Error("busy"), { code: "EBUSY" })),
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        return yield* fileSystem.remove("/worktree", { recursive: true }).pipe(Effect.flip);
      }).pipe(Effect.provide(layer)),
    );
    assert.strictEqual(error.reason._tag, "Busy");
  }),
);

it.effect("leaves the file system alone under plain Node", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const directory = yield* fileSystem.makeTempDirectoryScoped();
    yield* fileSystem.writeFileString(`${directory}/a.txt`, "a");
    yield* fileSystem.remove(directory, { recursive: true });
    assert.isFalse(yield* fileSystem.exists(directory));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);
