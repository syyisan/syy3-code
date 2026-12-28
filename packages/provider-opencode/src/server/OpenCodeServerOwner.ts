import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";

const OPENCODE_SERVER_IDLE_TTL = "30 seconds";

interface OpenCodeServerOwnerState {
  server: OpenCodeRuntime.OpenCodeServerProcess | null;
  serverScope: Scope.Closeable | null;
  /** Never lent again; its last borrower closes it. */
  retired: OpenCodeRuntime.OpenCodeServerProcess | null;
  /** Retired servers a new one took over from while they were still borrowed. */
  readonly replaced: Map<
    OpenCodeRuntime.OpenCodeServerProcess,
    { readonly scope: Scope.Closeable; borrowers: number }
  >;
  borrowers: number;
  environmentKey: string | undefined;
  idleCloseFiber: Fiber.Fiber<void, never> | null;
}

export class OpenCodeServerOwner extends Context.Service<
  OpenCodeServerOwner,
  {
    readonly withServer: <A, E, R>(
      use: (server: OpenCodeRuntime.OpenCodeServerProcess) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | OpenCodeRuntime.OpenCodeRuntimeError, R>;
    /** Lends this server to no one again and closes it on its last release, without the idle TTL. */
    readonly retire: (server: OpenCodeRuntime.OpenCodeServerProcess) => Effect.Effect<void>;
    /** Whether a borrow would reuse a server, borrowed or in its idle TTL; never starts one. */
    readonly isRunning: Effect.Effect<boolean>;
    /** Stops a server no one is borrowing now instead of waiting out its idle TTL. */
    readonly closeIdle: Effect.Effect<void>;
  }
>()("@t3tools/provider-opencode/server/OpenCodeServerOwner") {}

/** Runs in each server process's scope, so what it acquires lives as long as that process. */
export type PrepareEnvironment = (
  environment: NodeJS.ProcessEnv,
) => Effect.Effect<NodeJS.ProcessEnv, never, Scope.Scope>;

export const make = Effect.fn("OpenCodeServerOwner.make")(function* (input: {
  readonly binaryPath: string;
  readonly directory: string;
  readonly serverPassword?: string;
  readonly environment?: NodeJS.ProcessEnv | Effect.Effect<NodeJS.ProcessEnv>;
  readonly prepareEnvironment?: PrepareEnvironment;
  /** When this changes, an idle server is replaced so new sessions see the new environment. */
  readonly environmentKey?: Effect.Effect<string>;
  /** Runs in the server process's scope, like `prepareEnvironment`. */
  readonly verify?: (
    url: string,
  ) => Effect.Effect<string, OpenCodeRuntime.OpenCodeRuntimeError, Scope.Scope>;
}) {
  const runtime = yield* OpenCodeRuntime.OpenCodeRuntime;
  const { verify } = input;
  const ownerScope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
    Scope.close(scope, Exit.void),
  );
  const mutex = yield* Semaphore.make(1);
  const state: OpenCodeServerOwnerState = {
    server: null,
    serverScope: null,
    retired: null,
    replaced: new Map(),
    borrowers: 0,
    environmentKey: undefined,
    idleCloseFiber: null,
  };

  const cancelIdleClose = Effect.fn("OpenCodeServerOwner.cancelIdleClose")(function* () {
    const fiber = state.idleCloseFiber;
    state.idleCloseFiber = null;
    if (fiber !== null) {
      yield* Fiber.interrupt(fiber).pipe(Effect.ignore);
    }
  });

  const closeServer = Effect.fn("OpenCodeServerOwner.closeServer")(function* (
    expected?: OpenCodeRuntime.OpenCodeServerProcess,
  ) {
    if (expected !== undefined && state.server !== expected) {
      return;
    }
    const scope = state.serverScope;
    state.server = null;
    state.serverScope = null;
    if (scope !== null) {
      yield* Scope.close(scope, Exit.void).pipe(Effect.ignore);
    }
  });

  const watchServerExit = Effect.fn("OpenCodeServerOwner.watchServerExit")(function* (
    server: OpenCodeRuntime.OpenCodeServerProcess,
  ) {
    yield* server.exitCode;
    yield* mutex.withPermit(
      Effect.gen(function* () {
        if (state.server !== server) {
          return;
        }
        yield* cancelIdleClose();
        yield* closeServer(server);
      }),
    );
  });

  // Runs uninterruptible: an interruption between dropping the idle timer and counting the
  // borrower would leave a server that nothing closes.
  const borrowServer = Effect.fnUntraced(function* (
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>,
  ) {
    const environmentKey =
      input.environmentKey === undefined ? undefined : yield* restore(input.environmentKey);
    if (state.server !== null) {
      const stale = state.borrowers === 0 && environmentKey !== state.environmentKey;
      // Read before `retired`, which Force stop can set during this wait.
      const running = !stale && (yield* restore(state.server.isRunning));
      yield* cancelIdleClose();
      if (running && state.server !== state.retired) {
        state.borrowers += 1;
        return state.server;
      }
      if (running && state.serverScope !== null && state.borrowers > 0) {
        state.replaced.set(state.server, {
          scope: state.serverScope,
          borrowers: state.borrowers,
        });
        state.server = null;
        state.serverScope = null;
      } else {
        yield* closeServer(state.server);
      }
    }

    // A child of the owner's scope, so a replaced server cannot outlive the owner.
    const serverScope = yield* Scope.fork(ownerScope);
    const started = yield* Effect.exit(
      restore(
        Effect.gen(function* () {
          const base = Effect.isEffect(input.environment)
            ? yield* input.environment
            : input.environment;
          const environment =
            input.prepareEnvironment === undefined
              ? base
              : yield* input.prepareEnvironment(base ?? process.env);
          return yield* runtime.startOpenCodeServerProcess({
            binaryPath: input.binaryPath,
            directory: input.directory,
            ...(input.serverPassword !== undefined ? { serverPassword: input.serverPassword } : {}),
            ...(environment ? { environment } : {}),
            ...(verify
              ? {
                  verify: (url: string) =>
                    verify(url).pipe(Effect.provideService(Scope.Scope, serverScope)),
                }
              : {}),
          });
        }).pipe(Effect.provideService(Scope.Scope, serverScope)),
      ),
    );
    if (Exit.isFailure(started)) {
      yield* Scope.close(serverScope, Exit.void).pipe(Effect.ignore);
      return yield* Effect.failCause(started.cause);
    }

    const server = started.value;
    state.server = server;
    state.serverScope = serverScope;
    state.borrowers = 1;
    state.environmentKey = environmentKey;
    yield* watchServerExit(server).pipe(Effect.forkIn(ownerScope));
    return server;
  });

  const releaseServer = (server: OpenCodeRuntime.OpenCodeServerProcess) =>
    mutex.withPermit(
      Effect.gen(function* () {
        const replaced = state.replaced.get(server);
        if (replaced !== undefined) {
          replaced.borrowers -= 1;
          if (replaced.borrowers === 0) {
            state.replaced.delete(server);
            yield* Scope.close(replaced.scope, Exit.void).pipe(Effect.ignore);
          }
          return;
        }
        if (state.server !== server) {
          return;
        }
        state.borrowers = Math.max(0, state.borrowers - 1);
        if (state.borrowers > 0) {
          return;
        }
        yield* cancelIdleClose();
        if (state.retired === server) {
          return yield* closeServer(server);
        }
        state.idleCloseFiber = yield* Effect.sleep(OPENCODE_SERVER_IDLE_TTL).pipe(
          Effect.andThen(
            mutex.withPermit(
              Effect.gen(function* () {
                if (state.server !== server || state.borrowers > 0) {
                  return;
                }
                state.idleCloseFiber = null;
                yield* closeServer(server);
              }),
            ),
          ),
          Effect.forkIn(ownerScope),
        );
      }),
    );

  yield* Effect.addFinalizer(() =>
    mutex.withPermit(
      Effect.gen(function* () {
        yield* cancelIdleClose();
        state.borrowers = 0;
        yield* closeServer();
      }),
    ),
  );

  const closeIdle = mutex.withPermit(
    Effect.gen(function* () {
      if (state.borrowers > 0) {
        return;
      }
      yield* cancelIdleClose();
      yield* closeServer();
    }),
  );

  return OpenCodeServerOwner.of({
    isRunning: Effect.sync(() => state.server !== null && state.server !== state.retired),
    closeIdle,
    // Skips the mutex: the next borrow may already hold it, and must not get this server.
    retire: Effect.fn("OpenCodeServerOwner.retire")((server) =>
      Effect.sync(() => {
        if (state.server === server) state.retired = server;
      }),
    ),
    withServer: Effect.fn("OpenCodeServerOwner.withServer")(function (use) {
      return Effect.uninterruptibleMask((restore) =>
        restore(mutex.take(1)).pipe(
          Effect.andThen(borrowServer(restore).pipe(Effect.ensuring(mutex.release(1)))),
          Effect.flatMap((server) =>
            restore(use(server)).pipe(Effect.ensuring(releaseServer(server))),
          ),
        ),
      );
    }),
  });
});

/** @public */
export const layer = (input: {
  readonly binaryPath: string;
  readonly directory: string;
  readonly serverPassword?: string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly verify?: (url: string) => Effect.Effect<string, OpenCodeRuntime.OpenCodeRuntimeError>;
}) => Layer.effect(OpenCodeServerOwner, make(input));
