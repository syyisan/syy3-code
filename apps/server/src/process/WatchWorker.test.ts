import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import * as HostProcess from "@t3tools/shared/HostProcess";

import * as WatchWorker from "./WatchWorker.ts";

const layer = WatchWorker.layer.pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provide(Layer.succeed(HostProcess.Platform, "win32")),
);

it.live("reports a file's creation, update and removal in a folder that can then be deleted", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-watch-worker-" });
    const folder = path.join(root, "folder");
    const file = path.join(folder, "settings.json");
    yield* fs.makeDirectory(folder);
    const mac = HostProcess.Platform.defaultValue() === "darwin";
    type Change = Effect.Effect<void, PlatformError.PlatformError>;
    const next = (tag: string, undo: Change, change: Change) =>
      Effect.gen(function* () {
        const ready = yield* Deferred.make<void>();
        const seen = yield* fs
          .watch(folder, { onReady: () => Deferred.doneUnsafe(ready, Exit.void) })
          .pipe(
            Stream.filter(
              (event) =>
                event.path === "settings.json" &&
                // macOS still reports a new file's first edit as part of its creation.
                (event._tag === tag || (mac && tag === "Update" && event._tag === "Create")),
            ),
            Stream.runHead,
            Effect.forkChild,
          );
        yield* Deferred.await(ready);
        yield* change;
        if (!mac) return yield* Fiber.join(seen);
        // A macOS watch can miss a change made just after it registers.
        const again = undo.pipe(Effect.andThen(change), Effect.uninterruptible);
        return yield* Effect.raceFirst(Fiber.join(seen), Effect.forever(again));
      });

    const write = (text: string) => fs.writeFileString(file, text);
    const remove = fs.remove(file);
    expect((yield* next("Create", remove, write("{}")))._tag).toBe("Some");
    expect((yield* next("Update", write("{}"), write('{"a":1}')))._tag).toBe("Some");
    expect((yield* next("Remove", write("{}"), remove))._tag).toBe("Some");
    yield* fs.remove(folder);
    expect(yield* fs.exists(folder)).toBe(false);
  }).pipe(Effect.provide(layer)),
);
