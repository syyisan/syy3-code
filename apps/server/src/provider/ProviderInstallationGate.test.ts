import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import {
  makeManualOnlyProviderMaintenanceCapabilities,
  makeProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import { fileInstallingMarker } from "./providerMaintenanceCommandCoordinator.ts";

const INSTANCE_ID = ProviderInstanceId.make("codex");
const MISSING_CLI_ID = ProviderInstanceId.make("codexMissing");
const OTHER_BUN_ID = ProviderInstanceId.make("codexOtherBun");
const UNRELATED_ID = ProviderInstanceId.make("claudeAgent");
const INTERRUPTED_ID = ProviderInstanceId.make("codexInterrupted");
const NO_UPDATER_ID = ProviderInstanceId.make("codexNoUpdater");
const PI = ProviderDriverKind.make("pi");
const PI_PACKAGE = "@earendil-works/pi-coding-agent";

const bunInstall = (commandPath: string) => ({
  ...makeProviderMaintenanceCapabilities({
    provider: PI,
    packageName: PI_PACKAGE,
    updateExecutable: "bun",
    updateArgs: ["i", "-g", `${PI_PACKAGE}@latest`],
    updateLockKey: "bun-global",
  }),
  commandPath,
});

it.effect("queues work that starts while an update waits for in-flight work", () =>
  Effect.gen(function* () {
    const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const inFlightStarted = yield* Deferred.make<void>();
    const releaseInFlight = yield* Deferred.make<void>();
    const log: Array<string> = [];

    const inFlight = yield* gate
      .execute(
        INSTANCE_ID,
        Deferred.succeed(inFlightStarted, undefined).pipe(
          Effect.andThen(Deferred.await(releaseInFlight)),
          Effect.andThen(Effect.sync(() => log.push("in-flight work finished"))),
        ),
      )
      .pipe(Effect.forkScoped);
    yield* Deferred.await(inFlightStarted);
    // Starting immediately runs each fiber until it blocks: the update while draining in-flight
    // work, by which point it holds the turnstile, and later work at the gate.
    const update = yield* gate
      .update(
        [INSTANCE_ID],
        Effect.sync(() => log.push("update ran")),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    const later = yield* gate
      .execute(
        INSTANCE_ID,
        Effect.sync(() => log.push("later work ran")),
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* Deferred.succeed(releaseInFlight, undefined);
    yield* Fiber.join(inFlight);
    yield* Fiber.join(update);
    yield* Fiber.join(later);

    assert.deepStrictEqual(log, ["in-flight work finished", "update ran", "later work ran"]);
  }).pipe(Effect.provide(ProviderInstallationGate.layer)),
);

it.effect("releases the gate on drain timeout and never times out a started install", () =>
  Effect.gen(function* () {
    const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const releaseInFlight = yield* Deferred.make<void>();
    const inFlight = yield* gate
      .execute(INSTANCE_ID, Deferred.await(releaseInFlight))
      .pipe(Effect.forkScoped({ startImmediately: true }));
    const options = { drainTimeout: "5 seconds", onTimeout: Effect.succeed("timed-out") } as const;

    const timedOut = yield* gate
      .update([INSTANCE_ID], Effect.succeed("ran"), null, options)
      .pipe(Effect.forkScoped({ startImmediately: true }));
    const queued = yield* gate
      .execute(INSTANCE_ID, Effect.succeed("later"))
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust("5 seconds");
    assert.strictEqual(yield* Fiber.join(timedOut), "timed-out");
    assert.strictEqual(yield* Fiber.join(queued), "later");

    yield* Deferred.succeed(releaseInFlight, undefined);
    yield* Fiber.join(inFlight);
    const install = yield* gate
      .update([INSTANCE_ID], Effect.sleep("1 minute").pipe(Effect.as("installed")), null, options)
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust("1 minute");
    assert.strictEqual(yield* Fiber.join(install), "installed");
  }).pipe(Effect.provide(ProviderInstallationGate.layer)),
);

it.effect("an update outwaits a slow scan, which never overlaps the install", () =>
  Effect.gen(function* () {
    const gate = yield* ProviderInstallationGate.ProviderInstallationGate;
    const log: Array<string> = [];
    const scan = (name: string, length: Duration.Input) =>
      gate
        .scan(
          INSTANCE_ID,
          Effect.sleep(length).pipe(Effect.andThen(Effect.sync(() => log.push(name)))),
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
    const update = gate
      .update(
        [INSTANCE_ID],
        Effect.sleep("1 minute").pipe(Effect.andThen(Effect.sync(() => log.push("installed")))),
        null,
        {
          drainTimeout: "5 seconds",
          onTimeout: Effect.sync(() => log.push("timed out")),
        },
      )
      .pipe(Effect.forkScoped({ startImmediately: true }));

    yield* scan("first scan", "20 seconds");
    const updating = yield* update;
    const later = yield* scan("later scan", 0);
    yield* TestClock.adjust("90 seconds");
    yield* Fiber.join(updating);
    yield* Fiber.join(later);
    assert.deepStrictEqual(log, ["first scan", "installed", "later scan"]);

    // A scan that hangs must not hold new work for good.
    yield* scan("stuck scan", "1 hour");
    const givingUp = yield* update;
    const work = yield* gate
      .execute(INSTANCE_ID, Effect.succeed("ran"))
      .pipe(Effect.forkScoped({ startImmediately: true }));
    yield* TestClock.adjust("1 minute");
    yield* Fiber.join(givingUp);
    assert.strictEqual(log.at(-1), "timed out");
    assert.strictEqual(yield* Fiber.join(work), "ran");
  }).pipe(Effect.provide(ProviderInstallationGate.layer)),
);

it.effect.each(["execute", "scan"] as const)(
  "%s waits while another server on the machine replaces the installation it launches",
  (kind) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      // The lock files another server process would see.
      const marker = fileInstallingMarker(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-installing-" }),
      );
      const otherServer = ProviderInstallationGate.make(marker);
      const thisServer = ProviderInstallationGate.make(marker);
      const installation = ProviderInstallationGate.installingIdentity(
        bunInstall("/opt/a/.bun/bin/pi"),
      );
      const { commandPath: _, ...movedAside } = bunInstall("/opt/a/.bun/bin/pi");
      const launched = new Map([
        [
          INSTANCE_ID,
          ProviderInstallationGate.launchedInstallation(bunInstall("/opt/a/.bun/bin/pi")),
        ],
        // Its CLI moved aside mid-install, so a version probe fails and names no package.
        [
          MISSING_CLI_ID,
          ProviderInstallationGate.launchedInstallation(
            makeManualOnlyProviderMaintenanceCapabilities({ provider: PI, packageName: null }),
          ),
        ],
        [
          OTHER_BUN_ID,
          ProviderInstallationGate.launchedInstallation(bunInstall("/opt/b/.bun/bin/pi")),
        ],
        // On Windows, what npm moved aside still names the folder, but not the CLI's file.
        [
          INTERRUPTED_ID,
          ProviderInstallationGate.launchedInstallation({
            ...movedAside,
            interruptedInstall: true,
          }),
        ],
        // This server's PATH lacks bun, so it cannot update the same command itself.
        [
          NO_UPDATER_ID,
          ProviderInstallationGate.launchedInstallation({
            ...makeManualOnlyProviderMaintenanceCapabilities({
              provider: PI,
              packageName: PI_PACKAGE,
            }),
            installPath: "/opt/a/.bun/bin/pi",
            commandPath: "/opt/a/.bun/bin/pi",
          }),
        ],
      ]);
      yield* thisServer.setInstallationResolver((instanceId) =>
        Effect.succeed(launched.get(instanceId) ?? null),
      );
      const installing = yield* Deferred.make<void>();
      const finishInstall = yield* Deferred.make<void>();
      const log: Array<string> = [];

      const update = yield* otherServer
        .update(
          [INSTANCE_ID],
          Deferred.succeed(installing, undefined).pipe(
            Effect.andThen(Deferred.await(finishInstall)),
            Effect.andThen(Effect.sync(() => log.push("install finished"))),
          ),
          installation,
        )
        .pipe(Effect.forkScoped({ startImmediately: true }));
      yield* Deferred.await(installing);
      const launch = (instanceId: ProviderInstanceId) =>
        thisServer[kind](
          instanceId,
          Effect.sync(() => log.push(instanceId)),
        ).pipe(Effect.forkScoped({ startImmediately: true }));
      const held = [INSTANCE_ID, MISSING_CLI_ID, INTERRUPTED_ID, NO_UPDATER_ID];
      for (const instanceId of held) {
        assert.isTrue(yield* thisServer.isInstallingElsewhere(instanceId));
      }
      assert.isFalse(yield* thisServer.isInstallingElsewhere(OTHER_BUN_ID));
      // The server that runs the update already shows its progress.
      yield* otherServer.setInstallationResolver(() => Effect.succeed(installation));
      assert.isFalse(yield* otherServer.isInstallingElsewhere(INSTANCE_ID));
      const waiting = yield* Effect.forEach(held, launch);
      const unaffected = yield* Effect.forEach([OTHER_BUN_ID, UNRELATED_ID], launch);
      yield* Fiber.joinAll(unaffected);
      yield* TestClock.adjust("1 second");
      assert.sameMembers(log, [OTHER_BUN_ID, UNRELATED_ID]);

      yield* Deferred.succeed(finishInstall, undefined);
      yield* Fiber.join(update);
      yield* TestClock.adjust("1 second");
      yield* Fiber.joinAll(waiting);
      assert.strictEqual(log[2], "install finished");
      assert.sameMembers(log.slice(3), held);
      assert.isFalse(yield* thisServer.isInstallingElsewhere(INSTANCE_ID));
    }).pipe(Effect.provide(NodeServices.layer)),
);

it("names the folder npm replaces packages in, which several OS users can share", () => {
  const update = (lockKey: string, args: ReadonlyArray<string>) => ({
    command: "npm",
    executable: "npm",
    args,
    lockKey,
  });
  const npm = update("npm-global:/opt/node", ["install", "-g", "--prefix", "/opt/Node", "pkg"]);
  const folder = ProviderInstallationGate.sharedInstallFolder;
  assert.equal(folder(npm, "linux"), "/opt/Node/lib/node_modules");
  assert.equal(folder(npm, "darwin"), "/opt/Node/lib/node_modules");
  const windows = update("npm-global:c:/npm", ["install", "-g", "--prefix", "C:\\npm", "pkg"]);
  assert.equal(folder(windows, "win32"), "C:\\npm\\node_modules");
  assert.isUndefined(folder(update("bun-global", ["i", "-g", "pkg"]), "linux"));
  assert.isUndefined(folder(null, "linux"));
});
