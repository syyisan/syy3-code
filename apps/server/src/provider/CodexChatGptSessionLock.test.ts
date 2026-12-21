// @effect-diagnostics nodeBuiltinImport:off - A separate Node process proves filesystem exclusion.
import * as NodeChildProcess from "node:child_process";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import { assert, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import { withChatGptSessionLock } from "./CodexChatGptSessionLock.ts";

const lease = vi.hoisted(() => ({ compromise: undefined as (() => void) | undefined }));
vi.mock("proper-lockfile", async (importOriginal) => {
  const actual = await importOriginal<typeof import("proper-lockfile")>();
  return {
    ...actual,
    lock: (file: string, options: Parameters<typeof actual.lock>[1]) => {
      lease.compromise = () => options?.onCompromised?.(new Error("lease lost"));
      return actual.lock(file, options);
    },
  };
});

const execFile = NodeUtil.promisify(NodeChildProcess.execFile);
const lockModule = NodeModule.createRequire(import.meta.url).resolve("proper-lockfile");
const instanceId = ProviderInstanceId.make("cross-process-test");
const probe = (directory: string) =>
  Effect.promise(async () => {
    const { stdout } = await execFile(process.execPath, [
      "-e",
      `
    const { lock } = require(process.argv[1]);
    lock(process.argv[2], { realpath: false }).then(async release => {
      await release(); process.stdout.write('acquired');
    }, error => {
      if (error.code === 'ELOCKED') process.stdout.write('blocked');
      else { console.error(error); process.exitCode = 1; }
    });
  `,
      lockModule,
      NodePath.join(directory, "session.bin"),
    ]);
    return stdout;
  });

it.live("excludes another process and releases after the credential update", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const blocked = yield* withChatGptSessionLock(
        directory,
        "session",
        instanceId,
        probe(directory),
      );
      assert.strictEqual(blocked, "blocked");
      assert.strictEqual(yield* probe(directory), "acquired");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("releases the cross-process lease when the operation is interrupted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const entered = yield* Deferred.make<void>();
      const operation = yield* withChatGptSessionLock(
        directory,
        "session",
        instanceId,
        Effect.gen(function* () {
          yield* Deferred.succeed(entered, undefined);
          return yield* Effect.never;
        }),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(entered);
      assert.strictEqual(yield* probe(directory), "blocked");
      yield* Fiber.interrupt(operation);
      assert.strictEqual(yield* probe(directory), "acquired");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a lost lease does not let a second update in while the first still runs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const events: Array<string> = [];
      const scope = yield* Effect.scope;
      const second = yield* withChatGptSessionLock(
        directory,
        "session",
        instanceId,
        Effect.gen(function* () {
          yield* fs.remove(NodePath.join(directory, "session.bin.lock"), { recursive: true });
          const waiting = yield* withChatGptSessionLock(
            directory,
            "session",
            instanceId,
            Effect.sync(() => void events.push("second")),
          ).pipe(Effect.forkIn(scope, { startImmediately: true }));
          yield* probe(directory);
          events.push("first");
          return waiting;
        }),
      );
      yield* Fiber.join(second);
      assert.deepStrictEqual(events, ["first", "second"]);
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("an update that takes a lost lease again keeps its result", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const checks: Array<string> = [];
      const saved = NodePath.join(directory, "session.bin");
      const result = yield* withChatGptSessionLock(
        directory,
        "session",
        instanceId,
        (assertHeld, reacquire) =>
          Effect.gen(function* () {
            const check = assertHeld.pipe(
              Effect.match({
                onSuccess: () => void checks.push("held"),
                onFailure: (error) => void checks.push(error.operation),
              }),
            );
            yield* check;
            yield* fs.remove(NodePath.join(directory, "session.bin.lock"), { recursive: true });
            lease.compromise!();
            yield* check;
            yield* reacquire;
            yield* check;
            yield* fs.writeFileString(saved, "renewed");
            return "renewed";
          }).pipe(Effect.uninterruptible),
      );
      assert.deepStrictEqual(checks, ["held", "credential-lock", "held"]);
      assert.strictEqual(result, "renewed");
      assert.strictEqual(yield* fs.readFileString(saved), "renewed");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a lease that another server took stays lost", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      let held: Exit.Exit<void, unknown> | undefined;
      const error = yield* withChatGptSessionLock(
        directory,
        "session",
        instanceId,
        (assertHeld, reacquire) =>
          Effect.gen(function* () {
            // The lock folder stays, as it does when an older server holds the lease.
            lease.compromise!();
            assert.isTrue(Exit.isFailure(yield* Effect.exit(reacquire)));
            held = yield* Effect.exit(assertHeld);
          }),
      ).pipe(Effect.flip);
      assert.isTrue(held !== undefined && Exit.isFailure(held));
      assert.strictEqual(error.operation, "credential-lock");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a task that loses the lease and does not take it back fails", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped();
      const error = yield* withChatGptSessionLock(directory, "session", instanceId, () =>
        Effect.sync(() => {
          lease.compromise!();
          return "read before the loss";
        }),
      ).pipe(Effect.flip);
      assert.strictEqual(error.operation, "credential-lock");
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);
