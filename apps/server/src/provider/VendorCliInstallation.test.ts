import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstallState,
} from "@t3tools/contracts";
import { withVendorCliInstallPath } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { VendorCliInstallDriver } from "@t3tools/shared/vendorCliInstall";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderInstallationGate from "./ProviderInstallationGate.ts";
import { fileInstallingMarker, withMachineLock } from "./providerMaintenanceCommandCoordinator.ts";
import * as VendorCliInstallation from "./VendorCliInstallation.ts";

const testLayer = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

const instanceId = ProviderInstanceId.make("vendor-install");

const isTerminal = (state: ProviderInstallState) =>
  state.phase === "succeeded" || state.phase === "failed" || state.phase === "cancelled";

const claudeCli = `#!/bin/sh\nprintf '%s\\n' '2.1.400 (Claude Code)'\n`;

/** A temp HOME and a fake vendor script; the service runs `sh <script>` in place of the vendor's. */
const makeHarness = Effect.fn("VendorCliInstallation.test.makeHarness")(function* (
  script: string,
  options: { readonly vendorCommand?: boolean; readonly versionTimeout?: "200 millis" } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-vendor-install-" });
  const scriptPath = `${home}/install.sh`;
  yield* fs.writeFileString(scriptPath, script.replaceAll("$T3_TEST_HOME", home));
  const locks = `${home}/locks`;
  const installationGate = ProviderInstallationGate.make(fileInstallingMarker(locks));
  const service = yield* VendorCliInstallation.make({
    lockDirectory: locks,
    ...(options.versionTimeout ? { versionTimeout: options.versionTimeout } : {}),
    ...(options.vendorCommand
      ? {}
      : { scriptCommand: () => ({ command: "/bin/sh", args: [scriptPath] }) }),
  }).pipe(
    Effect.provideService(HostProcess.HomeDirectory, home),
    Effect.provideService(ProviderInstallationGate.ProviderInstallationGate, installationGate),
  );
  // Only the tools the fixtures use, so a real CLI on this machine never answers the verify.
  const tools = `${home}/tools`;
  yield* fs.makeDirectory(tools);
  for (const tool of ["bash", "cat", "chmod", "mkdir", "sh", "sleep", "touch"]) {
    const target = (yield* fs.exists(`/bin/${tool}`)) ? `/bin/${tool}` : `/usr/bin/${tool}`;
    yield* fs.symlink(target, `${tools}/${tool}`);
  }
  const env = yield* withVendorCliInstallPath({ HOME: home, PATH: tools }).pipe(
    Effect.provideService(HostProcess.HomeDirectory, home),
  );
  const finished = (driver: VendorCliInstallDriver, operationId: string | null) =>
    service.changes(driver).pipe(
      Stream.filter((state) => state.operationId === operationId && isTerminal(state)),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    );
  return { fs, home, locks, installationGate, service, env, finished };
});

// Every case runs a POSIX shell script.
describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("VendorCliInstallation", () => {
  it.live("runs the vendor script and finds the CLI it put in ~/.local/bin", () =>
    Effect.gen(function* () {
      const { home, service, env } = yield* makeHarness(
        `mkdir -p "$HOME/.local/bin"\ncat > "$HOME/.local/bin/claude" <<'EOF'\n${claudeCli}EOF\nchmod +x "$HOME/.local/bin/claude"\n`,
      );
      const phases: Array<ProviderInstallState["phase"]> = [];
      const subscribed = yield* Deferred.make<void>();
      const watching = yield* service.changes("claudeAgent").pipe(
        Stream.tap((state) =>
          Effect.sync(() => phases.push(state.phase)).pipe(
            Effect.andThen(Deferred.succeed(subscribed, undefined)),
          ),
        ),
        Stream.filter((state) => isTerminal(state)),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
        Effect.forkScoped,
      );
      yield* Deferred.await(subscribed);
      const started = yield* service.start({ instanceId, driver: "claudeAgent", env });
      const done = yield* Fiber.join(watching);
      assert.strictEqual(done.operationId, started.operationId);
      assert.deepInclude(done, {
        driver: ProviderDriverKind.make("claudeAgent"),
        phase: "succeeded",
        source: "local",
        executablePath: `${home}/.local/bin/claude`,
        installedVersion: "2.1.400",
      });
      assert.includeMembers(phases, ["downloading", "verifying", "succeeded"]);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("never reruns the script while a usable CLI is on PATH", () =>
    Effect.gen(function* () {
      const { fs, home, service, env, finished } = yield* makeHarness(
        `touch "$T3_TEST_HOME/script-ran"\n`,
      );
      yield* fs.makeDirectory(`${home}/.local/bin`, { recursive: true });
      yield* fs.writeFileString(`${home}/.local/bin/claude`, claudeCli, { mode: 0o755 });
      const started = yield* service.start({ instanceId, driver: "claudeAgent", env });
      assert.strictEqual((yield* finished("claudeAgent", started.operationId)).phase, "succeeded");
      assert.isFalse(yield* fs.exists(`${home}/script-ran`));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("fails with the exit code, and logs the output without its secrets", () => {
    const logged: Array<unknown> = [];
    const captureLogs = Logger.make<unknown, void>(({ message }) => void logged.push(message));
    return Effect.gen(function* () {
      const { service, env, finished } = yield* makeHarness(
        `echo "Downloading https://downloads.example/cli?token=hunter2"\necho "Proxy http://alice:hunter3@proxy.example:8080 refused"\necho "Unsupported platform" >&2\nexit 3\n`,
      );
      const started = yield* service.start({ instanceId, driver: "codex", env });
      const done = yield* finished("codex", started.operationId);
      assert.strictEqual(done.phase, "failed");
      // Every subscriber sees this message, so it never quotes the script.
      assert.strictEqual(
        done.message,
        "The Codex installer failed (exit code 3). The server log has its last output.",
      );
      const log = JSON.stringify(logged);
      assert.include(log, "Unsupported platform");
      assert.notMatch(log, /hunter|alice/);
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(testLayer, Logger.layer([captureLogs]))));
  });

  it.live("names a known reason", () =>
    Effect.gen(function* () {
      const { service, env, finished } = yield* makeHarness(
        `echo "curl: (6) Could not resolve host: claude.ai" >&2\nexit 6\n`,
      );
      const started = yield* service.start({ instanceId, driver: "claudeAgent", env });
      assert.match(
        (yield* finished("claudeAgent", started.operationId)).message ?? "",
        /exit code 6\)\. .*internet connection and DNS\.$/,
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  // The real vendor command, with a fake curl as the only one on PATH, so nothing is downloaded.
  it.live.each([
    ["the download breaks off", `echo 'touch "$HOME/ran"'\nexit 18`],
    ["the download fails", "exit 22"],
    ["curl is missing", null],
  ] as const)("runs nothing and fails when %s", ([, curl]) =>
    Effect.gen(function* () {
      const { fs, home, service, env, finished } = yield* makeHarness("", { vendorCommand: true });
      if (curl !== null) {
        yield* fs.writeFileString(`${home}/tools/curl`, `#!/bin/sh\n${curl}\n`, { mode: 0o755 });
      }
      for (const driver of ["claudeAgent", "codex", "antigravity"] as const) {
        const started = yield* service.start({ instanceId, driver, env });
        const done = yield* finished(driver, started.operationId);
        assert.strictEqual(done.phase, "failed");
        assert.match(done.message ?? "", /installer failed \(exit code/);
        assert.isFalse(yield* fs.exists(`${home}/ran`));
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("runs the whole script once the vendor command has downloaded it", () =>
    Effect.gen(function* () {
      const { fs, home, service, env, finished } = yield* makeHarness("", { vendorCommand: true });
      yield* fs.writeFileString(
        `${home}/tools/curl`,
        `#!/bin/sh\ncat <<'SCRIPT'\nprintf '%s\\n' "it's 100% \\n" > "$HOME/ran"\nmkdir -p "$HOME/.local/bin"\ncat > "$HOME/.local/bin/claude" <<'EOF'\n${claudeCli}EOF\nchmod +x "$HOME/.local/bin/claude"\nSCRIPT\n`,
        { mode: 0o755 },
      );
      const started = yield* service.start({ instanceId, driver: "claudeAgent", env });
      assert.strictEqual((yield* finished("claudeAgent", started.operationId)).phase, "succeeded");
      assert.strictEqual(yield* fs.readFileString(`${home}/ran`), "it's 100% \\n\n");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("cancel stops the script and the processes it started", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const { fs, home, service, env, finished } = yield* makeHarness(
        `sleep 600 &\necho $! > "$T3_TEST_HOME/ready"\nwait\n`,
      );
      // A FIFO, so the test reads the pid once the script wrote it, without polling.
      yield* spawner.exitCode(ChildProcess.make("mkfifo", [`${home}/ready`]));
      const started = yield* service.start({ instanceId, driver: "antigravity", env });
      const pid = Number((yield* fs.readFileString(`${home}/ready`)).trim());
      const cancelled = yield* service.cancel("antigravity", started.operationId!);
      assert.strictEqual(cancelled.phase, "cancelled");
      assert.strictEqual((yield* finished("antigravity", started.operationId)).phase, "cancelled");
      assert.throws(() => process.kill(pid, 0));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("hands a failed script to the fallback under the same operation", () =>
    Effect.gen(function* () {
      const { service, env, finished } = yield* makeHarness("exit 1\n");
      const fallbackState = yield* SubscriptionRef.make<ProviderInstallState>({
        driver: ProviderDriverKind.make("antigravity"),
        operationId: null,
        phase: "idle",
        downloadedBytes: 0,
        totalBytes: null,
        version: null,
        installedVersion: null,
        canRemove: false,
        message: null,
      });
      const fallback: VendorCliInstallation.VendorCliFallback = {
        start: SubscriptionRef.updateAndGet(fallbackState, (state) => ({
          ...state,
          operationId: "managed-1",
          phase: "downloading" as const,
        })).pipe(
          Effect.tap(() =>
            SubscriptionRef.update(fallbackState, (state) => ({
              ...state,
              phase: "succeeded" as const,
              source: "managed" as const,
              installedVersion: "1.5.8",
              executablePath: "/managed/agy",
              canRemove: true,
            })).pipe(Effect.forkDetach),
          ),
        ),
        state: SubscriptionRef.get(fallbackState),
        changes: SubscriptionRef.changes(fallbackState),
        cancel: () => Effect.void,
      };
      const started = yield* service.start({
        instanceId,
        driver: "antigravity",
        env,
        verify: Effect.fail(
          new VendorCliInstallation.VendorCliInstallationError({
            driver: "antigravity",
            operation: "verify",
            detail: "No compatible CLI.",
          }),
        ),
        fallback,
      });
      const done = yield* finished("antigravity", started.operationId);
      assert.deepInclude(done, {
        phase: "succeeded",
        source: "managed",
        installedVersion: "1.5.8",
        executablePath: "/managed/agy",
        canRemove: true,
      });
      const supersededBy = Effect.fnUntraced(function* (
        operationId: string | null,
        change: (state: ProviderInstallState) => ProviderInstallState,
      ) {
        yield* finished("antigravity", operationId);
        const idle = yield* service.changes("antigravity").pipe(
          Stream.filter((state) => state.phase === "idle"),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        );
        yield* SubscriptionRef.update(fallbackState, change);
        yield* Fiber.join(idle);
      });
      // A later managed remove supersedes the result, so Settings stops offering Remove.
      yield* supersededBy(started.operationId, (state) => ({
        ...state,
        operationId: null,
        phase: "idle" as const,
        canRemove: false,
      }));
      // The same holds for a script install next to an older managed runtime, whose remove and
      // update checks leave its operation id unchanged.
      yield* SubscriptionRef.update(fallbackState, (state) => ({
        ...state,
        canRemove: true,
        installedVersion: "1.5.7",
      }));
      const verify = Effect.succeed({ executablePath: "/usr/local/bin/agy", version: "1.6.0" });
      const local = yield* service.start({
        instanceId,
        driver: "antigravity",
        env: { ...env, RUN: "local" },
        verify,
        fallback,
      });
      yield* supersededBy(local.operationId, (state) => ({
        ...state,
        canRemove: false,
        installedVersion: null,
      }));
      const checked = yield* service.start({
        instanceId,
        driver: "antigravity",
        env: { ...env, RUN: "checked" },
        verify,
        fallback,
      });
      yield* supersededBy(checked.operationId, (state) => ({ ...state, version: "1.6.1" }));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("joins a running install and refuses one with another environment", () =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const { fs, home, service, env, finished } = yield* makeHarness(
        `[ -e "$T3_TEST_HOME/ran" ] && exit 0\ntouch "$T3_TEST_HOME/ran"\necho ready > "$T3_TEST_HOME/ready"\nread _ < "$T3_TEST_HOME/gate"\nmkdir -p "$HOME/.local/bin"\ncat > "$HOME/.local/bin/claude" <<'EOF'\n${claudeCli}EOF\nchmod +x "$HOME/.local/bin/claude"\n`,
      );
      yield* spawner.exitCode(ChildProcess.make("mkfifo", [`${home}/gate`, `${home}/ready`]));
      const first = yield* service.start({ instanceId, driver: "claudeAgent", env });
      yield* fs.readFileString(`${home}/ready`);
      const joined = yield* service.start({ instanceId, driver: "claudeAgent", env });
      assert.strictEqual(joined.operationId, first.operationId);
      assert.deepEqual([first.newlyStarted, joined.newlyStarted], [true, undefined]);
      assert.isUndefined((yield* service.state("claudeAgent")).newlyStarted);
      // Without the vendor folder on PATH, the CLI the script installs stays out of reach.
      const other = { HOME: home, PATH: `${home}/empty` };
      const refused = yield* Effect.flip(
        service.start({ instanceId, driver: "claudeAgent", env: other }),
      );
      assert.strictEqual(
        refused.message,
        "Another Claude Code install is running on this computer. Try again when it finishes.",
      );
      yield* Effect.flip(service.cancel("codex", first.operationId!));
      const firstDone = yield* finished("claudeAgent", first.operationId).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* fs.writeFileString(`${home}/gate`, "go\n");
      assert.strictEqual((yield* Fiber.join(firstDone)).phase, "succeeded");
      // Afterwards it verifies on its own PATH; the first install's success never covers it.
      const later = yield* service.start({ instanceId, driver: "claudeAgent", env: other });
      assert.strictEqual((yield* finished("claudeAgent", later.operationId)).phase, "failed");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  const installClaude = `touch "$T3_TEST_HOME/script-ran"\nmkdir -p "$HOME/.local/bin"\ncat > "$HOME/.local/bin/claude" <<'EOF'\n${claudeCli}EOF\nchmod +x "$HOME/.local/bin/claude"\n`;

  it.live("waits for an update of the instance's CLI, then keeps what the update left", () =>
    Effect.gen(function* () {
      const { fs, home, installationGate, service, env, finished } =
        yield* makeHarness(installClaude);
      const updating = yield* Deferred.make<void>();
      const replaced = yield* Deferred.make<void>();
      const update = yield* installationGate
        .update(
          [instanceId],
          Deferred.succeed(updating, undefined).pipe(Effect.andThen(Deferred.await(replaced))),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(updating);
      // The update has the CLI removed at this moment, so it looks missing.
      const started = yield* service.start({ instanceId, driver: "claudeAgent", env });
      const early = yield* finished("claudeAgent", started.operationId).pipe(
        Effect.timeoutOption("300 millis"),
      );
      assert.isTrue(Option.isNone(early));
      yield* fs.makeDirectory(`${home}/.local/bin`, { recursive: true });
      yield* fs.writeFileString(`${home}/.local/bin/claude`, claudeCli, { mode: 0o755 });
      yield* Deferred.succeed(replaced, undefined);
      yield* Fiber.join(update);
      assert.strictEqual((yield* finished("claudeAgent", started.operationId)).phase, "succeeded");
      assert.isFalse(yield* fs.exists(`${home}/script-ran`));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("waits for another server's native update, and can be cancelled meanwhile", () =>
    Effect.gen(function* () {
      const { fs, home, locks, service, env } = yield* makeHarness(installClaude);
      const checked = yield* Deferred.make<void>();
      const verify = Deferred.succeed(checked, undefined).pipe(
        Effect.andThen(
          Effect.fail(
            new VendorCliInstallation.VendorCliInstallationError({
              driver: "claudeAgent",
              operation: "verify",
              detail: "No CLI.",
            }),
          ),
        ),
      );
      yield* withMachineLock(
        "claudeAgent-native",
        Effect.gen(function* () {
          const started = yield* service.start({ instanceId, driver: "claudeAgent", env, verify });
          yield* Deferred.await(checked);
          const cancelled = yield* service.cancel("claudeAgent", started.operationId!);
          assert.strictEqual(cancelled.phase, "cancelled");
        }),
        locks,
      );
      assert.isFalse(yield* fs.exists(`${home}/script-ran`));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("installs while work that cannot be using the missing CLI keeps running", () =>
    Effect.gen(function* () {
      const { installationGate, service, env, finished } = yield* makeHarness(installClaude);
      const working = yield* Deferred.make<void>();
      yield* installationGate
        .execute(
          instanceId,
          Deferred.succeed(working, undefined).pipe(Effect.andThen(Effect.never)),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(working);
      const started = yield* service.start({ instanceId, driver: "claudeAgent", env });
      assert.strictEqual((yield* finished("claudeAgent", started.operationId)).phase, "succeeded");
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("does not reinstall a CLI that is there but does not answer", () =>
    Effect.gen(function* () {
      const { fs, home, service, env, finished } = yield* makeHarness(installClaude, {
        versionTimeout: "200 millis",
      });
      yield* fs.makeDirectory(`${home}/.local/bin`, { recursive: true });
      yield* fs.writeFileString(`${home}/.local/bin/claude`, "#!/bin/sh\nsleep 600\n", {
        mode: 0o755,
      });
      const started = yield* service.start({ instanceId, driver: "claudeAgent", env });
      const done = yield* finished("claudeAgent", started.operationId);
      assert.strictEqual(done.phase, "failed");
      assert.match(done.message ?? "", /is installed but did not respond/);
      assert.isFalse(yield* fs.exists(`${home}/script-ran`));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.live("replaces a CLI that cannot start", () =>
    Effect.gen(function* () {
      const { fs, home, service, env, finished } = yield* makeHarness(installClaude);
      yield* fs.makeDirectory(`${home}/.local/bin`, { recursive: true });
      yield* fs.writeFileString(`${home}/.local/bin/claude`, "#!/bin/sh\nexit 1\n", {
        mode: 0o755,
      });
      const started = yield* service.start({ instanceId, driver: "claudeAgent", env });
      assert.strictEqual((yield* finished("claudeAgent", started.operationId)).phase, "succeeded");
      assert.isTrue(yield* fs.exists(`${home}/script-ran`));
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
