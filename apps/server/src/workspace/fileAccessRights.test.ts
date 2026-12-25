// @effect-diagnostics nodeBuiltinImport:off - The files sit outside any Effect.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { describe, expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import { FileAccessRights, limitAccessRights } from "./fileAccessRights.ts";

const restored = async () => undefined;
const notNeeded = async () => true;

const makeFolder = Effect.acquireRelease(
  Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-rights-"))),
  (folder) => Effect.promise(() => NodeFSP.rm(folder, { recursive: true, force: true })),
);

describe("FileAccessRights", () => {
  it.effect("copies the rights of many files at once", () =>
    Effect.gen(function* () {
      const folder = yield* makeFolder;
      const rights = yield* FileAccessRights;
      const from = NodePath.join(folder, "from");
      const targets = Array.from({ length: 300 }, (_, index) => NodePath.join(folder, `${index}`));
      const copied = yield* Effect.promise(async () => {
        await Promise.all([from, ...targets].map((target) => NodeFSP.writeFile(target, "")));
        return Promise.all(targets.map((target) => rights.copy(from, target)));
      });

      expect(copied.filter((restore) => restore === null)).toHaveLength(0);
    }),
  );

  it.effect.runIf(HostProcess.Platform.defaultValue() === "win32")(
    "leaves a file to its owner",
    () =>
      Effect.gen(function* () {
        const file = NodePath.join(yield* makeFolder, "file");
        const rights = yield* FileAccessRights;
        yield* Effect.promise(() => NodeFSP.writeFile(file, "text"));

        expect(yield* Effect.promise(() => rights.restrictToOwner(file))).toBe(true);
        expect(yield* Effect.promise(() => NodeFSP.readFile(file, "utf8"))).toBe("text");
      }),
  );

  it("counts a call that throws as not possible, and goes on", async () => {
    const { copy } = limitAccessRights({
      copy: (from) => {
        if (from === "bad") throw new Error("too many calls");
        return Promise.resolve(restored);
      },
      restrictToOwner: notNeeded,
    });

    const results = await Promise.all(
      Array.from({ length: 20 }, (_, index) => copy(index < 10 ? "bad" : "good", "to")),
    );

    expect(results.map((restore) => restore !== null)).toEqual(
      Array.from({ length: 20 }, (_, index) => index >= 10),
    );
  });

  it("gives up on a drive that never answers without holding up other files", async () => {
    vi.useFakeTimers();
    using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
    let answer = () => {};
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const abandonedOnAnswer: Array<boolean> = [];
    const { copy } = limitAccessRights({
      copy: async (from, _to, abandoned) => {
        if (from === "dead") {
          await answered;
          abandonedOnAnswer.push(abandoned());
        }
        return restored;
      },
      restrictToOwner: notNeeded,
    });

    const dead = copy("dead", "to");
    expect(await copy("good", "to")).not.toBeNull();
    // Even when dead drives take every place, the next one is not kept waiting for good.
    const others = Array.from({ length: 3 }, () => copy("dead", "to"));
    const next = copy("good", "to");
    await vi.runAllTimersAsync();
    expect(await Promise.all([dead, ...others, next])).toEqual([null, null, null, null, null]);

    answer();
    await vi.runAllTimersAsync();
    expect(abandonedOnAnswer).toEqual([true, true, true, true]);
    expect(await copy("good", "to")).not.toBeNull();
  });
});
