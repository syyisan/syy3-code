import { DESKTOP_UPDATE_RESTART_MARKER_FILE } from "@t3tools/contracts";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- Cross-process launcher contention uses real filesystem leases and IPC barriers.
import * as NodeChildProcess from "node:child_process";
import * as NodeSqlite from "node:sqlite";
import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";
import { CliError } from "effect/cli";
import { HttpClient } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { vi } from "vite-plus/test";

import * as ProcessRunner from "../processRunner.ts";
import { restoreMarkerPath, serviceLauncherLockPath } from "../serviceLauncher.ts";
import * as BootService from "./bootService.ts";
import { pinnedRuntimePaths } from "./pinnedRuntime.ts";
import { RESTORE_OOMD_WATCH_SCRIPT } from "./userManagerOom.ts";
import {
  decodeServiceUnit,
  disabledServiceTask,
  parseServiceState,
  serviceTaskIsDisabled,
  SERVICE_ENV_FILE,
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_RESTART_PENDING_FILE,
  serviceStateHasPendingUpdate,
  serviceUnitLogPathOf,
} from "./serviceProtocol.ts";

const leaseObserver = vi.hoisted(() => ({ contended: (_destination: string) => {} }));
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    renameSync: (...args: Parameters<typeof actual.renameSync>) => {
      try {
        return actual.renameSync(...args);
      } catch (error) {
        if (["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) {
          leaseObserver.contended(String(args[1]));
        }
        throw error;
      }
    },
  };
});

const WHOAMI = "D:\\WinNT\\System32\\whoami.exe";
const SCHTASKS = "D:\\WinNT\\System32\\schtasks.exe";
const ELEVATED_TASK_HINT =
  "If it was registered from an administrator session, which includes SSH as an administrator, manage the service from an administrator terminal or over SSH.";
const TASKKILL = "D:\\WinNT\\System32\\taskkill.exe";
const POWERSHELL = "D:\\WinNT\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

const windowsTaskOptions = {
  userId: "PC\\theo",
  homeDir: "C:\\Users\\theo",
  conhostPath: "C:\\Windows\\System32\\conhost.exe",
};

it("reads the served T3 home and log back out of a rendered unit, plist, or task", () => {
  const plan = (baseDir: string) => ({
    program: [`${baseDir}/runtime/versions/1.2.3/t3`, "__service-launcher"],
    baseDir,
    logPath: `${baseDir}/userdata/logs/boot-service.log`,
    unitPath: "/home/theo/.config/systemd/user/syy3code.service",
  });

  expect(
    BootService.bootServiceBaseDirOf(BootService.renderBootServiceUnit(plan("/home/theo/.t3"))),
  ).toBe("/home/theo/.t3");
  expect(
    BootService.bootServiceBaseDirOf(
      BootService.renderBootServiceUnit(plan("/home/theo/T3 Data/100%")),
    ),
  ).toBe("/home/theo/T3 Data/100%");
  expect(
    serviceUnitLogPathOf(BootService.renderBootServiceUnit(plan("/home/theo/T3 Data/100%"))),
  ).toBe("/home/theo/T3 Data/100%/userdata/logs/boot-service.log");
  expect(
    serviceUnitLogPathOf(
      BootService.renderBootServicePlist(plan("/Users/theo/a&b"), {
        homeDir: "/Users/theo",
        environmentPath: "/usr/bin",
      }),
    ),
  ).toBe("/Users/theo/a&b/userdata/logs/boot-service.log");
  expect(
    BootService.bootServiceBaseDirOf(
      BootService.renderBootServicePlist(plan("/Users/theo/a&b"), {
        homeDir: "/Users/theo",
        environmentPath: "/usr/bin",
      }),
    ),
  ).toBe("/Users/theo/a&b");
  expect(
    BootService.bootServiceBaseDirOf(
      BootService.renderBootServiceTask(plan("C:\\Users\\theo\\T3 a&b\\"), windowsTaskOptions),
    ),
  ).toBe("C:\\Users\\theo\\T3 a&b\\");
  expect(BootService.bootServiceBaseDirOf("[Service]\nExecStart=/x\n")).toBeUndefined();
});

it("protects the server unit from agents under CPU and memory pressure", () => {
  const unit = BootService.renderBootServiceUnit({
    program: ["/home/theo/.t3/runtime/versions/1.2.3/t3", "__service-launcher"],
    baseDir: "/home/theo/.t3",
    logPath: "/home/theo/.t3/userdata/logs/boot-service.log",
    unitPath: "/home/theo/.config/systemd/user/syy3code.service",
  });
  const service = unit.slice(unit.indexOf("[Service]"), unit.indexOf("[Install]"));
  for (const line of [
    "CPUWeight=1000",
    "IOWeight=1000",
    "MemoryLow=1536M",
    "OOMScoreAdjust=100",
    "OOMPolicy=continue",
  ]) {
    expect(service.split("\n")).toContain(line);
  }
});

it.each([
  ["a unit", "/home/theo/T3 Data/100%$x", BootService.renderBootServiceUnit],
  [
    "a plist",
    "/Users/theo/a&b <c>",
    (plan: BootService.BootServicePlan) =>
      BootService.renderBootServicePlist(plan, { homeDir: "/Users/theo", environmentPath: "" }),
  ],
  [
    "a task",
    "C:\\Users\\theo\\T3 a&b <c>",
    (plan: BootService.BootServicePlan) =>
      BootService.renderBootServiceTask(plan, windowsTaskOptions),
  ],
] as const)("reads the launcher back out of %s", (_, baseDir, render) => {
  const program = `${baseDir}/runtime/versions/1.2.3/t3`;
  expect(
    BootService.bootServiceProgramOf(
      render({ program: [program, "__service-launcher"], baseDir, logPath: "/log", unitPath: "" }),
    ),
  ).toBe(program);
});

// systemd rejects a unit whose executable has a control character, quote or backslash, even quoted.
it.each([
  ["a double quote", '/home/theo/T3 "Data"'],
  ["a single quote", "/home/theo/Theo's T3"],
  ["a backslash", "/home/theo/T3\\Data"],
  ["a newline", "/home/theo/T3\nData"],
])("renders a loadable unit, or refuses, for a T3 home with %s", (_, baseDir) => {
  let unit: string;
  try {
    unit = BootService.renderBootServiceUnit({
      program: [`${baseDir}/runtime/versions/1.2.3/t3`, "__service-launcher"],
      baseDir,
      logPath: `${baseDir}/userdata/logs/boot-service.log`,
      unitPath: "/home/theo/.config/systemd/user/syy3code.service",
    });
  } catch {
    return;
  }
  for (const line of unit.split("\n")) {
    expect(line === "" || line.startsWith("[") || line.includes("=")).toBe(true);
  }
  const execStart = unit.split("\n").find((line) => line.startsWith("ExecStart="));
  const executable = execStart
    ?.slice("ExecStart=".length)
    .match(/^"((?:\\.|[^"\\])*)"|^(\S+)/)
    ?.slice(1)
    .find((group) => group !== undefined)
    ?.replace(/\\(.)/g, "$1");
  expect(executable).toBeDefined();
  const unsafe = [...(executable ?? "")].filter(
    (char) => char.charCodeAt(0) < 0x20 || `"'\\`.includes(char),
  );
  expect(unsafe).toEqual([]);
});

// Systemd units and these plist assertions need POSIX paths, which a Windows host cannot provide.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";
const installPlatforms = windowsHost ? (["darwin"] as const) : (["linux", "darwin"] as const);
const onPosixHost = <const T>(cases: ReadonlyArray<T>) => (windowsHost ? [] : cases);

const macInstallerPath =
  "/opt/homebrew/bin:/Users/theo/.npm-global/bin:/Users/theo/.nvm/versions/node/v22.16.0/bin:/usr/bin:/bin";

const makeHarness = Effect.fn("test.make_boot_service_harness")(function* (
  platform: NodeJS.Platform = "linux",
  installerPath = macInstallerPath,
  xdgConfigHome?: string,
  managerXdgConfigHome = xdgConfigHome,
  installBinDir?: string,
  installerPwd?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = (yield* fs.makeTempDirectoryScoped({ prefix: "t3-boot-service-test-" })).replaceAll(
    "\\",
    path.sep,
  );
  const managerUnitDir = path.join(
    managerXdgConfigHome !== undefined && path.isAbsolute(managerXdgConfigHome)
      ? managerXdgConfigHome
      : path.join(home, ".config"),
    "systemd",
    "user",
  );
  const baseDir = path.join(home, ".t3");
  const statePath = path.join(baseDir, "runtime", "service-state.json");
  const runtime = pinnedRuntimePaths(path, baseDir, "1.2.3", platform);
  yield* fs.makeDirectory(path.dirname(runtime.entryPath), { recursive: true });
  yield* fs.writeFileString(runtime.entryPath, "#!/bin/sh\n", { mode: 0o755 });
  yield* fs.writeFileString(runtime.sentinelPath, "1.2.3\n");

  const markersAtStop: boolean[] = [];
  const markersAtPreparation: boolean[] = [];
  const commands: string[] = [];
  const invocations: ProcessRunner.ProcessRunInput[] = [];
  const timeouts = new Map<string, unknown>();
  const control: {
    failCommand: string | undefined;
    interruptCommand?: string;
    stateAfterStop?: string;
    /** `undefined` makes `loginctl show-user` fail, as when logind does not know the user. */
    linger: string | undefined;
    managerReachable: boolean;
    /** The user bus is found only through `XDG_RUNTIME_DIR`, as without a login session. */
    busNeedsRuntimeDir: boolean;
    lingerStartsManager: boolean;
    enabled: boolean;
    active: boolean;
    /** systemd refuses starts until `reset-failed`, as after `StartLimitBurst` trips. */
    startLimitHit: boolean;
    /** A Windows launcher: it holds its lock until its task ends. */
    launcher?: { readonly close: () => void };
    /** Task Scheduler's own copy of the task. */
    task?: { xml: string; enabled: boolean };
    taskUnloadable?: boolean;
    /** What Win32_Process lists for the launcher query. */
    processes?: ReadonlyArray<object>;
    /** The staged runtime reports that it cannot run on the database. */
    preflightBlocked?: boolean;
    /** What `ps` lists; `null` makes it fail. */
    posixProcesses?: string | null;
    whoami?: string;
    onPreflight?: Effect.Effect<void>;
  } = {
    failCommand: undefined,
    linger: "yes",
    managerReachable: true,
    busNeedsRuntimeDir: false,
    lingerStartsManager: true,
    enabled: true,
    active: true,
    startLimitHit: false,
  };
  const runner = ProcessRunner.ProcessRunner.of({
    run: Effect.fn("test.run_boot_service_command")(function* (
      input: ProcessRunner.ProcessRunInput,
    ) {
      const command = `${input.command} ${input.args.join(" ")}`;
      commands.push(command);
      const marker = path.join(baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
      if (
        command === "systemctl --user stop syy3code.service" ||
        command === "systemctl --user disable --now syy3code.service" ||
        command === "systemctl --user restart --no-block syy3code.service" ||
        command.startsWith("launchctl bootout --wait ") ||
        (input.command === SCHTASKS && input.args[0] === "/End")
      ) {
        markersAtStop.push(yield* fs.exists(marker));
      }
      if (
        command === "systemctl --user daemon-reload" ||
        (input.command === SCHTASKS && input.args[0] === "/Create")
      ) {
        markersAtPreparation.push(yield* fs.exists(marker));
      }
      if (command === control.interruptCommand) return yield* Effect.interrupt;
      invocations.push(input);
      timeouts.set(command, input.timeout);
      if (command === "systemctl --user reset-failed syy3code.service")
        control.startLimitHit = false;
      const refusedStart = control.startLimitHit && command.startsWith("systemctl --user restart ");
      // `--no-block` only queues the job, so systemd reports success even when it refuses it.
      const failed =
        command === control.failCommand ||
        (control.taskUnloadable === true &&
          input.command === SCHTASKS &&
          input.args[0] === "/Create") ||
        (refusedStart && command === "systemctl --user restart syy3code.service");
      if (!failed && command.startsWith("loginctl enable-linger --no-ask-password ")) {
        control.linger = "yes";
        control.managerReachable ||= control.lingerStartsManager;
      }
      if (
        !failed &&
        (command === "systemctl --user enable syy3code.service" ||
          command.startsWith("launchctl enable "))
      ) {
        control.enabled = true;
      }
      const taskMissing =
        input.command === SCHTASKS &&
        input.args[0] !== "/Create" &&
        control.task === undefined &&
        !(input.args[0] === "/Delete" && control.taskUnloadable === true);
      if (input.command === SCHTASKS && !failed) {
        if (input.args[0] === "/Create") {
          const xml = decodeServiceUnit(yield* fs.readFile(input.args[2] ?? ""));
          control.task = { xml, enabled: !serviceTaskIsDisabled(xml) };
        }
        if (control.task !== undefined && input.args[0] === "/Change") {
          control.task.enabled = input.args.includes("/ENABLE");
        }
        if (input.args[0] === "/Delete" && !taskMissing) {
          delete control.task;
          control.taskUnloadable = false;
        }
        // Ending a task that is not registered does not reach a launcher it started.
        if (input.args[0] === "/End" && !taskMissing) control.launcher?.close();
      }
      if (command === `${TASKKILL} /PID 4242 /F`) control.launcher?.close();
      if (
        !refusedStart &&
        !failed &&
        (command.startsWith("systemctl --user restart ") ||
          command.startsWith("launchctl bootstrap "))
      ) {
        control.active = true;
      }
      // The manager loads units only from its own unit directory.
      const unitOutsideManager =
        command === "systemctl --user enable syy3code.service" &&
        !(yield* fs.exists(path.join(managerUnitDir, "syy3code.service")));
      // A timed-out stop may still stop the service.
      if (
        command === "systemctl --user stop syy3code.service" ||
        command.startsWith("launchctl bootout --wait ")
      ) {
        control.active = false;
      }
      if (
        control.stateAfterStop !== undefined &&
        (command === "systemctl --user stop syy3code.service" ||
          command.startsWith("launchctl bootout --wait "))
      ) {
        yield* fs.writeFileString(statePath, control.stateAfterStop);
      }
      if (input.args[0] === "__service-preflight" && control.onPreflight !== undefined) {
        yield* control.onPreflight;
      }
      return {
        stdout:
          input.command === "ps"
            ? (control.posixProcesses ?? "")
            : input.command === WHOAMI
              ? (control.whoami ?? "")
              : input.command === POWERSHELL
                ? JSON.stringify(control.processes ?? [])
                : input.command === "busctl"
                  ? JSON.stringify({
                      type: "as",
                      data: [
                        "/usr/lib/systemd/user",
                        `${managerUnitDir}.control`,
                        "/run/user/501/systemd/transient",
                        managerUnitDir,
                        "/etc/systemd/user",
                      ],
                    })
                  : input.args[0] === "__service-preflight"
                    ? JSON.stringify({
                        version: "1.2.3",
                        ...(control.preflightBlocked
                          ? { status: "blocked", reason: "newer migrations" }
                          : { status: "ready", launcherProtocol: SERVICE_LAUNCHER_PROTOCOL }),
                      })
                    : input.args[0] === "--version"
                      ? `t3 v${/versions[\\/]([^\\/]+)[\\/]/.exec(input.command)?.[1] ?? "1.2.3"}\n`
                      : input.command === SCHTASKS && input.args.includes("/XML")
                        ? control.task?.enabled === false
                          ? disabledServiceTask(control.task.xml)
                          : (control.task?.xml ?? "")
                        : input.command === "loginctl" && input.args[0] === "show-user"
                          ? `${control.linger ?? ""}\n`
                          : input.command === "launchctl" && input.args[0] === "print-disabled"
                            ? `disabled services = {\n\t"${BootService.BOOT_SERVICE_LAUNCHD_LABEL}" => ${control.enabled ? "enabled" : "disabled"}\n}\n`
                            : input.args[1] === "is-enabled"
                              ? control.enabled
                                ? "enabled\n"
                                : "disabled\n"
                              : "",
        stderr: failed ? "ERROR: refused\r\n" : "",
        code: ChildProcessSpawner.ExitCode(
          taskMissing && input.args.includes("/HRESULT")
            ? 0x80070002
            : failed ||
                (input.command === "ps" && control.posixProcesses === null) ||
                taskMissing ||
                unitOutsideManager ||
                ((command === "systemctl --user show-environment" || input.command === "busctl") &&
                  (!control.managerReachable ||
                    (control.busNeedsRuntimeDir && input.env?.XDG_RUNTIME_DIR === undefined))) ||
                (input.command === "loginctl" &&
                  input.args[0] === "show-user" &&
                  control.linger === undefined) ||
                (input.args[1] === "is-active" && !control.active) ||
                (input.command === "launchctl" && input.args[0] === "print" && !control.active) ||
                (input.args[1] === "is-enabled" && !control.enabled)
              ? 1
              : 0,
        ),
        timedOut: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        stdoutInvalidUtf8: false,
        stderrInvalidUtf8: false,
      };
    }, Effect.orDie),
  });
  const makeService = (
    environmentPath: string | undefined = installerPath,
    cliVersion = "1.2.3",
    serviceBaseDir = baseDir,
    insideService = false,
    hostExecPath = "/usr/bin/t3",
    underSudo = false,
    serviceInstallBinDir: string | null | undefined = installBinDir,
    userDomain = "PC",
  ) =>
    Effect.gen(function* () {
      const paths = pinnedRuntimePaths(path, serviceBaseDir, cliVersion, platform);
      yield* fs.makeDirectory(path.dirname(paths.entryPath), { recursive: true });
      yield* fs.writeFileString(paths.entryPath, "#!/bin/sh\n", { mode: 0o755 });
      yield* fs.writeFileString(paths.sentinelPath, `${cliVersion}\n`);
      return yield* BootService.make({
        baseDir: serviceBaseDir,
        logsDir: path.join(serviceBaseDir, "userdata", "logs"),
        cliVersion,
        host: { execPath: hostExecPath },
      });
    }).pipe(
      Effect.provideService(ProcessRunner.ProcessRunner, runner),
      Effect.provide(
        Layer.mergeAll(
          Layer.succeed(HostProcess.Platform, platform),
          Layer.succeed(HostProcess.UserId, underSudo ? 0 : 501),
          Layer.succeed(HostProcess.ExecutablePath, hostExecPath),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make(() => Effect.die("no release download expected")),
          ),
          ConfigProvider.layer(
            ConfigProvider.fromEnv({
              env: {
                HOME: home,
                ...(serviceInstallBinDir === undefined || serviceInstallBinDir === null
                  ? {}
                  : { T3CODE_INSTALL_BIN_DIR: serviceInstallBinDir }),
                ...(xdgConfigHome === undefined ? {} : { XDG_CONFIG_HOME: xdgConfigHome }),
                USERPROFILE: home,
                LOCALAPPDATA: path.join(home, "AppData", "Local"),
                USERDOMAIN: userDomain,
                COMPUTERNAME: "PC",
                windir: "D:\\WinNT",
                USERNAME: "theo",
                ...(installerPwd === undefined ? {} : { PWD: installerPwd }),
                ...(environmentPath === undefined || environmentPath === ""
                  ? {}
                  : { PATH: environmentPath }),
                ...(insideService
                  ? {
                      T3_BOOT_SERVICE_UNIT:
                        platform === "win32" ? "syy3code-task.xml" : "syy3code.service",
                    }
                  : {}),
                ...(underSudo ? { SUDO_USER: "julius" } : {}),
              },
            }),
          ),
        ),
      ),
    );
  const service = yield* makeService();
  return {
    service,
    makeService,
    fs,
    home,
    baseDir,
    statePath,
    commands,
    invocations,
    timeouts,
    markersAtStop,
    markersAtPreparation,
    control,
    runtime,
  };
});

it.layer(NodeServices.layer)("boot service install", (it) => {
  const posixOnly = it.effect.skipIf(windowsHost);

  posixOnly(
    "marks immediate and deferred service restarts without blocking on a marker error",
    () =>
      Effect.gen(function* () {
        const { service, fs, baseDir, control, markersAtStop, makeService } = yield* makeHarness();
        const path = yield* Path.Path;
        const marker = path.join(baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
        yield* service.install();
        expect(markersAtStop).toEqual([]);
        expect(yield* fs.exists(marker)).toBe(false);

        const newer = yield* makeService(undefined, "1.2.4");
        yield* newer.install();
        expect(markersAtStop).toEqual([true]);
        expect(yield* fs.exists(marker)).toBe(false);

        const next = yield* makeService(undefined, "1.2.5");
        yield* next.install({ start: false });
        expect(markersAtStop).toEqual([true]);
        expect(yield* fs.exists(marker)).toBe(false);
        yield* next.restart;
        expect(markersAtStop).toEqual([true, true]);
        expect(yield* fs.exists(marker)).toBe(false);

        control.failCommand = "systemctl --user stop syy3code.service";
        const error = yield* next.restart.pipe(Effect.flip);
        expect(error._tag).toBe("BootServiceCommandError");
        expect(markersAtStop).toEqual([true, true, true]);
        expect(yield* fs.exists(marker)).toBe(false);

        control.failCommand = undefined;
        yield* fs.makeDirectory(marker);
        expect(yield* next.restart).toBe("restarted");
        expect((yield* fs.stat(marker)).type).toBe("Directory");
      }),
  );

  posixOnly(
    "fails before installing files or validating a runtime when lingering needs an administrator",
    () =>
      Effect.gen(function* () {
        const { service, fs, statePath, commands, control, runtime } = yield* makeHarness();
        const before = yield* service.status;
        control.linger = "no";
        control.failCommand = "loginctl enable-linger --no-ask-password 501";
        yield* fs.remove(runtime.sentinelPath);

        const error = yield* service.install().pipe(Effect.flip);

        expect(error).toMatchObject({
          _tag: "BootServicePrerequisiteError",
          problem: "linger-disabled",
        });
        expect(error.message).toContain('sudo loginctl enable-linger "$(id -un)"');
        expect(error.message).toContain("last login session ends");
        expect(CliError.getUserMessage(error)).toBe(error.message);
        expect(yield* fs.exists(before.unitPath)).toBe(false);
        expect(yield* fs.exists(statePath)).toBe(false);
        expect(commands.some((command) => command.includes("--version"))).toBe(false);
        expect(
          commands.some(
            (command) => command.includes("daemon-reload") || command.includes("restart"),
          ),
        ).toBe(false);
        expect(yield* fs.readFileString(before.logPath)).toContain("[linger-disabled]");
      }),
  );

  posixOnly(
    "detects a partial install and preserves the running service when repair lacks permission",
    () =>
      Effect.gen(function* () {
        const { service, fs, statePath, commands, control } = yield* makeHarness();
        const plan = yield* service.install();
        const before = yield* fs.readFileString(statePath);
        const unit = yield* fs.readFileString(plan.unitPath);
        control.linger = "no";
        control.failCommand = "loginctl enable-linger --no-ask-password 501";

        expect(yield* service.status).toMatchObject({
          current: false,
          problems: ["linger-disabled"],
        });
        commands.length = 0;
        expect((yield* service.install().pipe(Effect.flip))._tag).toBe(
          "BootServicePrerequisiteError",
        );
        expect(yield* fs.readFileString(statePath)).toBe(before);
        expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
        expect(commands).not.toContain("systemctl --user stop syy3code.service");
      }),
  );

  posixOnly("enables lingering before installing and repairs stopped or disabled services", () =>
    Effect.gen(function* () {
      const { service, commands, control } = yield* makeHarness();
      control.linger = "no";
      yield* service.install();
      expect(control.linger).toBe("yes");
      expect(commands.indexOf("loginctl enable-linger --no-ask-password 501")).toBeLessThan(
        commands.indexOf("systemctl --user daemon-reload"),
      );

      control.enabled = false;
      control.active = false;
      expect(yield* service.status).toMatchObject({
        current: false,
        problems: ["service-disabled", "service-stopped"],
      });
      yield* service.install();
      expect((yield* service.status).current).toBe(true);
    }),
  );

  posixOnly("reports pinned runtime install progress to the caller", () =>
    Effect.gen(function* () {
      const { service } = yield* makeHarness();
      const stages: Array<string> = [];
      yield* service.install({ onProgress: (progress) => stages.push(progress.stage) });
      expect(stages).toEqual(["cached"]);
    }),
  );

  // regression: #29881
  it.effect.each(
    onPosixHost([
      { logind: "has lingering disabled", linger: "no" },
      { logind: "does not know the user", linger: undefined },
    ]),
  )("enables lingering to bring up an unreachable user manager when logind $logind", ({ linger }) =>
    Effect.gen(function* () {
      const { service, commands, control } = yield* makeHarness();
      control.linger = linger;
      control.managerReachable = false;

      yield* service.install();

      expect(commands).toContain("loginctl enable-linger --no-ask-password 501");
      expect((yield* service.status).current).toBe(true);
    }),
  );

  posixOnly("does not reach a running root user manager under sudo", () =>
    Effect.gen(function* () {
      const { makeService, commands, control } = yield* makeHarness();
      control.busNeedsRuntimeDir = true;
      const service = yield* makeService(undefined, "1.2.3", undefined, false, undefined, true);

      expect(yield* service.install().pipe(Effect.flip)).toMatchObject({
        _tag: "BootServicePrerequisiteError",
        problem: "user-manager-unavailable",
      });
      expect(commands).not.toContain("systemctl --user enable syy3code.service");
    }),
  );

  posixOnly("does not enable lingering for root under sudo", () =>
    Effect.gen(function* () {
      const { makeService, commands, control } = yield* makeHarness();
      control.linger = undefined;
      control.managerReachable = false;
      const service = yield* makeService(undefined, "1.2.3", undefined, false, undefined, true);

      expect(yield* service.install().pipe(Effect.flip)).toMatchObject({
        _tag: "BootServicePrerequisiteError",
        problem: "user-manager-unavailable",
      });
      expect(commands.filter((command) => command.includes("enable-linger"))).toEqual([]);
    }),
  );

  // regression: #29881
  posixOnly("installs into the unit directory of the user manager that lingering starts", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const shellConfigHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-xdg-config-" });
      const { makeService, home, control } = yield* makeHarness(
        "linux",
        undefined,
        shellConfigHome,
        "",
      );
      control.linger = "no";
      control.managerReachable = false;
      const service = yield* makeService();

      const plan = yield* service.install();

      const unitPath = path.join(home, ".config", "systemd", "user", "syy3code.service");
      expect(plan.unitPath).toBe(unitPath);
      expect(yield* service.status).toMatchObject({ current: true, unitPath });
    }),
  );

  // regression: #29881
  it.effect.each(
    onPosixHost([
      { manager: "starts after three probes", upAfterPauses: 3, pauses: 3 },
      { manager: "never starts", upAfterPauses: undefined, pauses: 10 },
    ]),
  )(
    "waits a bounded time for the user manager lingering starts when it $manager",
    ({ upAfterPauses, pauses }) =>
      Effect.gen(function* () {
        const { service, fs, control } = yield* makeHarness();
        const { unitPath } = yield* service.status;
        control.linger = "no";
        control.managerReachable = false;
        control.lingerStartsManager = false;
        const clock = yield* Clock.Clock;
        const waited: number[] = [];

        const result = yield* service.install().pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            sleep: (duration) =>
              Effect.sync(() => {
                if (waited.push(Duration.toMillis(duration)) === upAfterPauses) {
                  control.managerReachable = true;
                }
              }),
          }),
          Effect.result,
        );

        expect(waited).toEqual(Array.from({ length: pauses }, () => 500));
        if (upAfterPauses === undefined) {
          expect(result).toMatchObject({
            failure: { _tag: "BootServicePrerequisiteError", problem: "user-manager-unavailable" },
          });
          expect(yield* fs.exists(unitPath)).toBe(false);
        } else {
          expect(result._tag).toBe("Success");
          expect((yield* service.status).current).toBe(true);
        }
      }),
  );

  // regression: #29881
  posixOnly("points systemd user commands at the user's runtime directory when none is set", () =>
    Effect.gen(function* () {
      const { service, invocations, makeService } = yield* makeHarness();
      yield* service.install();
      const inside = yield* makeService(undefined, "1.2.4", undefined, true);
      yield* inside.install({ allowDowngrade: true });

      const systemdCalls = invocations.filter(({ command }) =>
        ["systemctl", "busctl", "systemd-run", "loginctl"].includes(command),
      );
      expect(new Set(systemdCalls.map(({ command }) => command)).size).toBe(4);
      expect(
        systemdCalls
          .filter(({ env }) => env?.XDG_RUNTIME_DIR !== "/run/user/501")
          .map(({ command, args }) => `${command} ${args.join(" ")}`),
      ).toEqual([]);
    }),
  );

  it.effect.each(
    onPosixHost([
      { command: "systemctl --user show-environment", problem: "user-manager-unavailable" },
      {
        command: "loginctl show-user 501 --property=Linger --value",
        problem: "linger-unavailable",
      },
    ]),
  )("reports failed prerequisite probes without installing: $command", ({ command, problem }) =>
    Effect.gen(function* () {
      const { service, fs, statePath, control } = yield* makeHarness();
      control.failCommand = command;
      expect(yield* service.install().pipe(Effect.flip)).toMatchObject({
        _tag: "BootServicePrerequisiteError",
        problem,
      });
      expect(yield* fs.exists(statePath)).toBe(false);
    }),
  );

  it.effect.each(installPlatforms)(
    "preserves the custom install bin directory in the installed service on %s",
    (platform) =>
      Effect.gen(function* () {
        const installBinDir = '/custom/T3\t& <100%>/"quoted"\\bin';
        const { service, makeService, fs } = yield* makeHarness(
          platform,
          "",
          undefined,
          undefined,
          installBinDir,
        );
        const plan = yield* service.install();
        const unit = yield* fs.readFileString(plan.unitPath);
        expect(unit).toContain(
          platform === "linux"
            ? 'Environment=T3CODE_INSTALL_BIN_DIR="/custom/T3\t& <100%%>/\\"quoted\\"\\\\bin"'
            : '<key>T3CODE_INSTALL_BIN_DIR</key>\n    <string>/custom/T3\t&amp; &lt;100%&gt;/"quoted"\\bin</string>',
        );
        expect((yield* service.status).current).toBe(true);

        const ordinaryCli = yield* makeService(
          "",
          "1.2.3",
          undefined,
          false,
          undefined,
          false,
          null,
        );
        expect((yield* ordinaryCli.status).current).toBe(true);
        expect((yield* ordinaryCli.install()).installBinDir).toBe(installBinDir);
        expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);

        const updatedCli = yield* makeService(
          "",
          "1.2.4",
          undefined,
          false,
          undefined,
          false,
          null,
        );
        expect((yield* updatedCli.install({ start: false })).installBinDir).toBe(installBinDir);
        expect(yield* fs.readFileString(plan.unitPath)).toBe(unit.replaceAll("1.2.3", "1.2.4"));

        const replacementCli = yield* makeService(
          "",
          "1.2.4",
          undefined,
          false,
          undefined,
          false,
          "/replacement/bin",
        );
        expect((yield* replacementCli.status).current).toBe(false);
        expect((yield* replacementCli.install()).installBinDir).toBe("/replacement/bin");
        const laterCli = yield* makeService("", "1.2.4", undefined, false, undefined, false, "");
        expect((yield* laterCli.status).current).toBe(true);
        expect((yield* laterCli.install()).installBinDir).toBe("/replacement/bin");
      }),
  );

  it.effect.each(
    onPosixHost([
      "unset",
      "empty",
      "relative",
      "relocated",
      "shell-only",
      "manager-only",
      "manager-unavailable",
    ] as const),
  )("installs, discovers, restarts, and uninstalls with $XDG_CONFIG_HOME %s", (setting) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const configRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-xdg-config-" });
      const xdgConfigHome = {
        unset: undefined,
        empty: "",
        relative: "relative-config",
        relocated: path.join(configRoot, "config root"),
        "shell-only": path.join(configRoot, "config root"),
        "manager-only": undefined,
        "manager-unavailable": path.join(configRoot, "config root"),
      }[setting];
      const managerXdgConfigHome =
        setting === "shell-only"
          ? ""
          : setting === "manager-only"
            ? path.join(configRoot, "config root")
            : undefined;
      const { service, makeService, home, statePath, timeouts, runtime, control } =
        yield* makeHarness("linux", undefined, xdgConfigHome, managerXdgConfigHome);
      const unitPath = path.join(
        setting === "relocated" || setting === "manager-only" || setting === "manager-unavailable"
          ? path.join(configRoot, "config root")
          : path.join(home, ".config"),
        "systemd",
        "user",
        "syy3code.service",
      );
      expect(yield* service.status).toMatchObject({ installed: false, unitPath });
      const plan = yield* service.install();
      expect(plan.unitPath).toBe(unitPath);
      if (setting === "manager-unavailable") {
        control.failCommand =
          "busctl --user --json=short get-property org.freedesktop.systemd1 /org/freedesktop/systemd1 org.freedesktop.systemd1.Manager UnitPath";
      }
      const discoveredService = yield* makeService();

      expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
      });
      expect(plan.program).toEqual([runtime.entryPath, "__service-launcher"]);
      const unit = yield* fs.readFileString(plan.unitPath);
      expect(unit).not.toContain("T3CODE_INSTALL_BIN_DIR");
      expect(unit).toContain(`ExecStart=${runtime.entryPath} __service-launcher`);
      expect(unit).not.toContain("ManagedOOMPreference=");
      expect(yield* service.status).toMatchObject({
        current: true,
        installedVersion: "1.2.3",
      });
      expect(yield* discoveredService.status).toMatchObject({
        installed: true,
        current: true,
        unitPath,
      });
      expect(yield* discoveredService.restart).toBe("restarted");
      const pendingState = JSON.stringify({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
        update: {
          id: "u",
          fromVersion: "1.2.3",
          targetVersion: "1.2.4",
          dbPath: "/tmp/state.sqlite",
          status: "pending",
        },
      });
      yield* fs.writeFileString(statePath, pendingState);
      expect((yield* service.status).current).toBe(false);
      expect(yield* discoveredService.uninstall).toBe(true);
      expect(yield* fs.exists(unitPath)).toBe(false);
      expect((yield* discoveredService.status).installed).toBe(false);
      // systemd can take 90s to stop, exceeding the runner's 60s default.
      expect(timeouts.get("systemctl --user disable --now syy3code.service")).toEqual(
        Duration.seconds(120),
      );
    }),
  );

  it.effect.each(installPlatforms)(
    "reports the installed version across launcher protocols on %s",
    (platform) =>
      Effect.gen(function* () {
        const { service, fs, statePath } = yield* makeHarness(platform);
        yield* service.install();

        for (const protocol of [SERVICE_LAUNCHER_PROTOCOL - 1, SERVICE_LAUNCHER_PROTOCOL + 1]) {
          yield* fs.writeFileString(
            statePath,
            `{"protocol":${protocol},"activeVersion":"1.2.4-nightly.1","update":{"status":"unknown"}}`,
          );
          expect(yield* service.status).toMatchObject({
            current: false,
            installedVersion: "1.2.4-nightly.1",
          });
          yield* service.install({ allowDowngrade: true });
          expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.2.3",
          });
        }
      }),
  );

  // regression: #5302 prevent accidental service downgrades
  posixOnly("reports an unknown version for invalid service state", () =>
    Effect.gen(function* () {
      const { service, fs, statePath } = yield* makeHarness();
      yield* service.install();

      for (const stateText of [
        "{",
        '{"activeVersion":"latest"}',
        '{"activeVersion":"1.2"}',
        '{"activeVersion":123}',
      ]) {
        yield* fs.writeFileString(statePath, stateText);
        const status = yield* service.status;
        expect(status.current).toBe(false);
        expect(status.installedVersion).toBeUndefined();
      }
    }),
  );

  it.effect.each(["linux", "darwin"] as const)(
    "installs an older CLI after the newer service was uninstalled on %s",
    (platform) =>
      Effect.gen(function* () {
        const { service, fs, statePath } = yield* makeHarness(platform);
        yield* service.install();
        yield* fs.writeFileString(
          statePath,
          `{"protocol":${SERVICE_LAUNCHER_PROTOCOL},"activeVersion":"1.2.4"}`,
        );
        expect(yield* service.uninstall).toBe(true);
        expect((yield* service.status).installed).toBe(false);

        yield* service.install();

        expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.2.3",
        });
      }).pipe(Effect.provide(NodePath.layerPosix)),
  );

  it.effect.each(installPlatforms)(
    "preserves a newer version that finishes updating during stop on %s",
    (platform) =>
      Effect.gen(function* () {
        const { service, fs, statePath, commands, control } = yield* makeHarness(platform);
        const plan = yield* service.install();
        const unit = yield* fs.readFileString(plan.unitPath);
        control.stateAfterStop = `{"protocol":${SERVICE_LAUNCHER_PROTOCOL + 1},"activeVersion":"1.2.4"}`;
        commands.length = 0;

        const error = yield* service.install().pipe(Effect.flip);

        expect(error).toMatchObject({
          _tag: "BootServiceDowngradeRefusedError",
          installedVersion: "1.2.4",
          targetVersion: "1.2.3",
        });
        expect(CliError.getUserMessage(error)).toBe(error.message);
        expect(yield* fs.readFileString(statePath)).toBe(control.stateAfterStop);
        expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
        expect(
          commands.filter(
            (command) =>
              command.startsWith(platform === "linux" ? "systemctl " : "launchctl ") &&
              !command.includes("show-environment"),
          ),
        ).toEqual(
          platform === "linux"
            ? [
                "systemctl --user stop syy3code.service",
                "systemctl --user reset-failed syy3code.service",
                "systemctl --user restart syy3code.service",
              ]
            : [
                "launchctl bootout --wait gui/501/com.syyisan.syy3code.service",
                `launchctl bootstrap gui/501 ${plan.unitPath}`,
              ],
        );
      }),
  );

  it.effect.each([...onPosixHost(["linux"] as const), "darwin" as const])(
    "installs again after the service was uninstalled during a pending update on %s",
    (platform) =>
      Effect.gen(function* () {
        const { service, fs, statePath, baseDir } = yield* makeHarness(platform);
        const backups = `${baseDir}/runtime/db-backup`;
        yield* service.install();
        for (const copy of ["interrupted-update", "interrupted-update.staging", "another-update"]) {
          yield* fs.makeDirectory(`${backups}/${copy}`, { recursive: true });
          yield* fs.writeFileString(`${backups}/${copy}/database`, copy);
        }
        yield* fs.writeFileString(
          statePath,
          JSON.stringify({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.2.3",
            update: {
              id: "interrupted-update",
              fromVersion: "1.2.3",
              targetVersion: "1.2.4",
              dbPath: "/state.sqlite",
              status: "pending",
            },
          }),
        );
        expect(yield* service.uninstall).toBe(true);

        yield* service.install();

        expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.2.3",
        });
        expect((yield* service.status).installed).toBe(true);
        // Nothing is deleted before the installed version has started.
        expect((yield* fs.readDirectory(backups)).toSorted()).toEqual([
          "another-update",
          "interrupted-update.staging.superseded",
          "interrupted-update.superseded",
        ]);
        expect(yield* fs.readFileString(`${backups}/interrupted-update.superseded/database`)).toBe(
          "interrupted-update",
        );
      }),
  );

  const launcherLine = (baseDir: string) =>
    `/sbin/init\n${baseDir}/runtime/versions/1.2.3/t3 __service-launcher\n`;
  type PendingHarness = Effect.Success<ReturnType<typeof makeHarness>>;
  const holdLock = Effect.fn("test.hold_lock")(function* (
    { fs, baseDir }: PendingHarness,
    ...segments: ReadonlyArray<string>
  ) {
    const path = yield* Path.Path;
    const lockPath = path.join(baseDir, ...segments);
    yield* fs.makeDirectory(path.dirname(lockPath), { recursive: true });
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const db = new NodeSqlite.DatabaseSync(lockPath);
        db.exec("BEGIN EXCLUSIVE");
        return db;
      }),
      (db) => Effect.sync(() => db.close()),
    );
  });
  const occupied: ReadonlyArray<{
    readonly name: string;
    /** Windows launchers hold a lock for their whole life, so only POSIX lists processes. */
    readonly posixOnly?: boolean;
    readonly occupy: (
      harness: PendingHarness,
    ) => Effect.Effect<
      void,
      PlatformError.PlatformError,
      Path.Path | Scope.Scope | FileSystem.FileSystem
    >;
  }> = [
    {
      name: "a launcher runs a trial or restores the database",
      occupy: (harness) => holdLock(harness, "runtime", "service-serving.lock"),
    },
    {
      name: "a server outlived its launcher",
      occupy: (harness) => holdLock(harness, "userdata", "server-owner.sqlite"),
    },
    {
      name: "a lock cannot be read",
      occupy: ({ fs, baseDir }) =>
        fs.makeDirectory(`${baseDir}/runtime/service-serving.lock`, { recursive: true }),
    },
    {
      name: "a launcher waits without any lock",
      posixOnly: true,
      occupy: ({ control, baseDir }) =>
        Effect.sync(() => {
          control.posixProcesses = launcherLine(baseDir);
        }),
    },
    {
      name: "a macOS launcher copy waits without any lock",
      posixOnly: true,
      occupy: ({ control, baseDir }) =>
        Effect.sync(() => {
          control.posixProcesses = `${baseDir}/runtime/launcher/t3 __service-launcher\n`;
        }),
    },
    {
      name: "processes cannot be listed",
      posixOnly: true,
      occupy: ({ control }) =>
        Effect.sync(() => {
          control.posixProcesses = null;
        }),
    },
    {
      name: "a launcher starts while the install checks the database",
      posixOnly: true,
      occupy: ({ control, baseDir }) =>
        Effect.sync(() => {
          control.onPreflight = Effect.sync(() => {
            control.posixProcesses = launcherLine(baseDir);
          });
        }),
    },
    {
      name: "a launcher that started during the install was killed mid-restore",
      occupy: ({ control, baseDir, fs }) =>
        Effect.sync(() => {
          const marker = restoreMarkerPath(baseDir, "interrupted-update");
          control.onPreflight = fs
            .makeDirectory(marker.slice(0, -"/.restore-pending".length), { recursive: true })
            .pipe(Effect.andThen(fs.writeFileString(marker, "")), Effect.orDie);
        }),
    },
  ];
  it.effect.each([
    ...onPosixHost(occupied.map((state) => ({ ...state, platform: "linux" as const }))),
    ...occupied
      .filter((state) => state.posixOnly !== true)
      .map((state) => ({ ...state, platform: "win32" as const })),
  ])("keeps the pending update after uninstall on $platform while $name", ({ occupy, platform }) =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(platform);
      const { service, fs, statePath, commands, baseDir } = harness;
      yield* service.install();
      const pendingState = JSON.stringify({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
        update: {
          id: "interrupted-update",
          fromVersion: "1.2.3",
          targetVersion: "1.2.4",
          dbPath: "/state.sqlite",
          status: "pending",
        },
      });
      yield* fs.writeFileString(statePath, pendingState);
      const backup = `${baseDir}/runtime/db-backup/interrupted-update/database`;
      yield* fs.makeDirectory(backup.slice(0, -"/database".length), { recursive: true });
      yield* fs.writeFileString(backup, "copy");
      expect(yield* service.uninstall).toBe(true);
      yield* occupy(harness);
      commands.length = 0;

      const error = yield* service.install().pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "BootServiceUpdatePendingError",
        recoveryCommand: expect.stringContaining("__service-launcher"),
      });
      expect(yield* fs.readFileString(statePath)).toBe(pendingState);
      expect(yield* fs.readFileString(backup)).toBe("copy");
      expect(yield* fs.exists(`${baseDir}/runtime/.restart-pending`)).toBe(false);
      expect((yield* service.status).installed).toBe(false);
      expect(
        commands.filter((command) => /\b(?:restart|enable) |\/(?:Run|ENABLE)\b/.test(command)),
      ).toEqual([]);
    }).pipe(Effect.scoped),
  );

  posixOnly("installs over a pending update while another home's launcher runs", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, control } = yield* makeHarness();
      yield* service.install();
      yield* fs.writeFileString(
        statePath,
        JSON.stringify({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.2.3",
          update: {
            id: "interrupted-update",
            fromVersion: "1.2.3",
            targetVersion: "1.2.4",
            dbPath: "/state.sqlite",
            status: "pending",
          },
        }),
      );
      yield* service.uninstall;
      control.posixProcesses = launcherLine("/home/other/.t3");

      yield* service.install();

      expect(parseServiceState(yield* fs.readFileString(statePath))?.update).toBeUndefined();
    }),
  );

  posixOnly("keeps an interrupted rollback for the old launcher after uninstall on linux", () =>
    Effect.gen(function* () {
      const { service, fs, baseDir, statePath } = yield* makeHarness();
      const path = yield* Path.Path;
      yield* service.install();
      const pendingState = JSON.stringify({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
        update: {
          id: "interrupted-rollback",
          fromVersion: "1.2.3",
          targetVersion: "1.2.4",
          dbPath: "/state.sqlite",
          status: "pending",
        },
      });
      yield* fs.writeFileString(statePath, pendingState);
      const marker = restoreMarkerPath(baseDir, "interrupted-rollback");
      yield* fs.makeDirectory(path.dirname(marker), { recursive: true });
      yield* fs.writeFileString(marker, "");
      expect(yield* service.uninstall).toBe(true);

      const error = yield* service.install().pipe(Effect.flip);

      expect(error).toMatchObject({
        _tag: "BootServiceUpdatePendingError",
        recoveryCommand: expect.stringContaining("/runtime/versions/1.2.3/t3' __service-launcher"),
      });
      expect(CliError.getUserMessage(error)).toBe(error.message);
      expect(yield* fs.readFileString(statePath)).toBe(pendingState);
    }),
  );

  posixOnly("leaves the installed service running when selection is already pending", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, commands } = yield* makeHarness();
      yield* service.install();
      yield* fs.writeFileString(
        statePath,
        JSON.stringify({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.2.3",
          update: {
            id: "late-update",
            fromVersion: "1.2.3",
            targetVersion: "1.2.4",
            dbPath: "/tmp/state.sqlite",
            status: "pending",
          },
        }),
      );
      commands.length = 0;

      expect(yield* service.install().pipe(Effect.flip)).toMatchObject({
        _tag: "BootServiceUpdatePendingError",
      });
      expect(commands).not.toContain("systemctl --user stop syy3code.service");
      expect(commands).not.toContain("systemctl --user restart syy3code.service");
    }),
  );

  posixOnly("recovers the running service if stopping it reports a failure", () =>
    Effect.gen(function* () {
      const { service, control } = yield* makeHarness();
      yield* service.install();
      control.failCommand = "systemctl --user stop syy3code.service";

      expect(yield* service.install().pipe(Effect.flip)).toMatchObject({
        _tag: "BootServiceCommandError",
        step: "stopping the installed service",
      });
      expect(control.active).toBe(true);
    }),
  );

  // regression: #5302 prevent accidental service downgrades
  posixOnly("allows an explicit downgrade", () =>
    Effect.gen(function* () {
      const { service, fs, statePath } = yield* makeHarness();
      yield* service.install();
      yield* fs.writeFileString(
        statePath,
        `{"protocol":${SERVICE_LAUNCHER_PROTOCOL},"activeVersion":"1.2.4"}`,
      );

      yield* service.install({ allowDowngrade: true });

      expect(parseServiceState(yield* fs.readFileString(statePath))?.activeVersion).toBe("1.2.3");
      expect((yield* service.status).current).toBe(true);
    }),
  );

  posixOnly("repairs versions with equal SemVer precedence without an override", () =>
    Effect.gen(function* () {
      const { service, fs, statePath } = yield* makeHarness();
      yield* service.install();
      yield* fs.writeFileString(
        statePath,
        `{"protocol":${SERVICE_LAUNCHER_PROTOCOL},"activeVersion":"1.2.3+previous-build"}`,
      );

      yield* service.install();

      expect((yield* service.status).current).toBe(true);
    }),
  );

  it.effect.each(onPosixHost(["linux", "darwin"] as const))(
    "install with start=false rewrites files, preserves service.env, and marks a restart pending on %s",
    (platform) =>
      Effect.gen(function* () {
        const { service, fs, baseDir, statePath, commands, makeService } =
          yield* makeHarness(platform);
        const path = yield* Path.Path;
        const envPath = path.join(baseDir, SERVICE_ENV_FILE);
        const envBytes = new TextEncoder().encode(
          '# user configuration\r\nT3CODE_TOKEN="literal $HOME # token"',
        );
        yield* fs.writeFile(envPath, envBytes);
        yield* service.install();
        expect(new Uint8Array(yield* fs.readFile(envPath))).toEqual(envBytes);
        yield* service.install();
        expect(new Uint8Array(yield* fs.readFile(envPath))).toEqual(envBytes);
        commands.length = 0;

        const newer = yield* makeService(undefined, "1.2.4");
        const plan = yield* newer.install({ start: false });
        expect(new Uint8Array(yield* fs.readFile(envPath))).toEqual(envBytes);

        expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.2.4",
        });
        expect(yield* fs.readFileString(plan.unitPath)).toContain(
          platform === "darwin" ? "runtime/launcher/t3" : "versions/1.2.4/t3",
        );
        expect(
          commands.filter(
            (command) =>
              /^(systemctl|launchctl) /.test(command) && !command.includes("show-environment"),
          ),
        ).toEqual([]);
        const status = yield* newer.status;
        expect(status.current).toBe(false);
        expect(status.problems).toContain("restart-pending");

        commands.length = 0;
        expect(yield* newer.restart).toBe("restarted");
        expect((yield* newer.status).problems).not.toContain("restart-pending");
        expect((yield* newer.status).current).toBe(true);

        const latest = yield* makeService(undefined, "1.2.5");
        yield* latest.install({ start: true });
        expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.2.5",
        });
        expect(yield* fs.readFileString(plan.unitPath)).toContain(
          platform === "darwin" ? "runtime/launcher/t3" : "versions/1.2.5/t3",
        );
        expect((yield* latest.status).current).toBe(true);
        expect(
          yield* fs.exists(path.join(path.dirname(statePath), SERVICE_RESTART_PENDING_FILE)),
        ).toBe(false);
      }),
  );

  posixOnly(
    "serializes a local install with another process reconciling an older unit snapshot",
    () =>
      Effect.gen(function* () {
        const { service, fs, statePath, makeService, runtime } = yield* makeHarness();
        const path = yield* Path.Path;
        const plan = yield* service.install();
        const unit = yield* fs.readFileString(plan.unitPath);
        yield* fs.writeFileString(
          plan.unitPath,
          unit.replace("versions/1.2.3/t3", "versions/1.2.2/t3"),
        );
        yield* fs.writeFileString(
          statePath,
          JSON.stringify({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "1.2.3",
            update: {
              id: "committed",
              fromVersion: "1.2.2",
              targetVersion: "1.2.3",
              status: "committed",
            },
          }),
        );
        const rejection = path.join(plan.baseDir, "rejected-update");
        const databasePath = path.join(plan.baseDir, "state.sqlite");
        yield* fs.writeFileString(databasePath, "database");
        yield* fs.writeFileString(
          runtime.entryPath,
          `#!${process.execPath}
import { writeFileSync } from "node:fs";
process.on("message", message => {
  if (message === "request-update") process.send({ type: "request-update", targetVersion: "1.2.5", dbPath: ${JSON.stringify(databasePath)} });
  if (message.type === "update-rejected") {
    writeFileSync(${JSON.stringify(rejection)}, message.reason);
    process.exit(0);
  }
});
`,
        );
        yield* fs.chmod(runtime.entryPath, 0o755);
        const newer = yield* makeService(undefined, "1.2.4");
        yield* makeService(undefined, "1.2.5");
        const snapshot = Promise.withResolvers<void>();
        const milestone = Promise.withResolvers<void>();
        const script = path.join(plan.baseDir, "launcher-contention.mjs");
        yield* fs.writeFileString(
          script,
          `
import fs from "node:fs/promises";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
const server = Promise.withResolvers();
const originalSpawn = cp.spawn;
cp.spawn = (...args) => { const child = originalSpawn(...args); server.resolve(child); return child; };
process.on("message", async message => {
  if (message === "installed") (await server.promise).send("request-update");
});
const originalRead = fs.readFile;
fs.readFile = async (...args) => {
  const contents = await originalRead(...args);
  if (args[0] === ${JSON.stringify(plan.unitPath)}) {
    fs.readFile = originalRead;
    syncBuiltinESMExports();
    const resume = new Promise(resolve => process.once("message", resolve));
    process.send("snapshot");
    await resume;
  }
  return contents;
};
syncBuiltinESMExports();
const { Launcher, readServiceState } = await import(${JSON.stringify(import.meta.resolve("../serviceLauncher.ts"))});
const launcher = new Launcher(${JSON.stringify(plan.baseDir)}, await readServiceState(${JSON.stringify(statePath)}), {
  serviceUnit: { path: ${JSON.stringify(plan.unitPath)}, reload: async () => {} },
});
try { await launcher.run(); throw Error("unexpected completion"); }
catch (error) {
  if (!error.message.includes("Active child exited unexpectedly (0)")) throw error;
}
const { acquireServiceSelectionLock } = await import(${JSON.stringify(import.meta.resolve("./serviceSelectionLock.ts"))});
// Exit owning the real lease, as a crashed process would.
await acquireServiceSelectionLock(${JSON.stringify(plan.unitPath)});
process.disconnect();
`,
        );
        const child = yield* Effect.acquireRelease(
          Effect.sync(() =>
            NodeChildProcess.fork(script, [], {
              execArgv: [],
              stdio: ["ignore", "inherit", "inherit", "ipc"],
            }),
          ),
          (child) =>
            Effect.sync(() => {
              if (child.exitCode === null && child.signalCode === null) child.kill();
            }),
        );
        const exited = new Promise<void>((resolve, reject) => {
          child.once("error", reject);
          child.once("exit", (code) =>
            code === 0 ? resolve() : reject(new Error(`launcher exited ${code}`)),
          );
        });
        child.on("message", (message) => {
          if (message === "snapshot") snapshot.resolve();
        });
        yield* Effect.promise(() =>
          Promise.race([
            snapshot.promise,
            exited.then(() => {
              throw new Error("launcher exited before snapshot");
            }),
          ]),
        );
        leaseObserver.contended = (destination) => {
          if (destination === plan.unitPath + ".selection-lock") milestone.resolve();
        };
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            leaseObserver.contended = () => {};
          }),
        );
        const installing = yield* newer
          .install({ start: false })
          .pipe(Effect.ensuring(Effect.sync(() => milestone.resolve())), Effect.forkChild);
        // Resume the launcher once the installer contends for the unit lease, or once an
        // uncoordinated installer has finished, which makes the stale snapshot win.
        yield* Effect.promise(() => milestone.promise);
        child.send("resume");
        yield* Fiber.join(installing);
        child.send("installed");
        yield* Effect.promise(() => exited);
        expect(yield* fs.readFileString(rejection)).toContain("Service selection changed");
        expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
          protocol: SERVICE_LAUNCHER_PROTOCOL,
          activeVersion: "1.2.4",
        });
        expect(yield* fs.readFileString(plan.unitPath)).toContain("versions/1.2.4/t3");
        expect(
          yield* fs.readFileString(
            path.join(path.dirname(statePath), SERVICE_RESTART_PENDING_FILE),
          ),
        ).toBe("1.2.4\n");
        // The next installer reclaims the dead owner and releases its own lease.
        yield* newer.install({ start: false });
        expect(yield* fs.exists(plan.unitPath + ".selection-lock")).toBe(false);
      }),
  );

  posixOnly("install with start=false keeps the marker when a later write fails", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, makeService } = yield* makeHarness();
      const path = yield* Path.Path;
      yield* service.install();
      const newer = yield* makeService(undefined, "1.2.4");
      const unitPath = (yield* service.status).unitPath;
      yield* fs.remove(unitPath);
      yield* fs.makeDirectory(unitPath);
      yield* fs.writeFileString(path.join(unitPath, "occupied"), "");

      const error = yield* newer.install({ start: false }).pipe(Effect.flip);
      expect(error._tag).toBe("BootServiceInstallError");
      expect(
        yield* fs.exists(path.join(path.dirname(statePath), SERVICE_RESTART_PENDING_FILE)),
      ).toBe(true);
    }),
  );

  posixOnly("install with start=false refuses while a remote update is pending", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, control } = yield* makeHarness();
      yield* service.install();
      const pendingState = JSON.stringify({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
        update: {
          id: "u",
          fromVersion: "1.2.3",
          targetVersion: "1.2.4",
          dbPath: "/tmp/state.sqlite",
          status: "pending",
        },
      });
      yield* fs.writeFileString(statePath, pendingState);

      const error = yield* service.install({ start: false }).pipe(Effect.flip);
      expect(error._tag).toBe("BootServiceUpdatePendingError");
      expect(yield* fs.readFileString(statePath)).toBe(pendingState);
      yield* fs.remove((yield* service.status).unitPath);
      // The stopped trial already migrated the database past what this version knows.
      control.preflightBlocked = true;
      expect((yield* service.install({ start: false }).pipe(Effect.flip))._tag).toBe(
        "BootServiceUpdatePendingError",
      );
      expect(yield* fs.readFileString(statePath)).toBe(pendingState);
    }),
  );

  posixOnly("pauses only this home's running service for maintenance, even when it fails", () =>
    Effect.gen(function* () {
      const { service, commands, control, makeService, markersAtStop } = yield* makeHarness();
      yield* service.install();
      const failure = yield* service
        .withStopped(Effect.failSync(() => (control.active ? "running" : "repair failed")))
        .pipe(Effect.flip);
      expect(failure).toBe("repair failed");
      expect(markersAtStop).toEqual([false]);
      expect(control.active).toBe(true);

      control.failCommand = "systemctl --user stop syy3code.service";
      let ran = false;
      const stopFailure = yield* service
        .withStopped(
          Effect.sync(() => {
            ran = true;
          }),
        )
        .pipe(Effect.flip);
      expect(stopFailure).toMatchObject({
        _tag: "BootServiceCommandError",
        step: "stopping the installed service",
      });
      expect(ran).toBe(false);
      expect(control.active).toBe(true);
      control.failCommand = undefined;

      control.active = false;
      commands.length = 0;
      yield* service.withStopped(Effect.sync(() => commands.push("repair")));
      expect(commands).toEqual([
        "systemctl --user is-enabled syy3code.service",
        "systemctl --user is-active syy3code.service",
        "systemctl --user stop syy3code.service",
        "repair",
        "systemctl --user reset-failed syy3code.service",
        "systemctl --user restart syy3code.service",
      ]);
      expect(control.active).toBe(true);
      control.enabled = false;
      yield* service.withStopped(Effect.void);
      expect(control).toMatchObject({ active: true, enabled: false });
      control.active = false;
      control.enabled = false;
      commands.length = 0;
      yield* service.withStopped(Effect.sync(() => commands.push("repair")));
      expect(commands).toContain("systemctl --user stop syy3code.service");
      expect(commands).not.toContain("systemctl --user restart syy3code.service");
      expect(control.active).toBe(false);
      control.enabled = true;
      control.active = true;

      const fs = yield* FileSystem.FileSystem;
      const otherHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-doctor-other-" });
      const other = yield* makeService(undefined, "1.2.3", otherHome);
      commands.length = 0;
      expect(yield* other.withStopped(Effect.sync(() => control.active))).toBe(true);
      expect(commands).toEqual([]);
    }),
  );

  posixOnly("restart and install leave a service that serves another T3 home alone", () =>
    Effect.gen(function* () {
      const { service, fs, baseDir, commands, makeService } = yield* makeHarness();
      const plan = yield* service.install();
      const unit = yield* fs.readFileString(plan.unitPath);
      const path = yield* Path.Path;
      const otherHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-other-home-" });

      const other = yield* makeService(undefined, "1.2.3", path.join(otherHome, ".t3"));
      commands.length = 0;
      expect(yield* other.restart).toBe("skipped");
      const refused = yield* other.install().pipe(Effect.flip);
      expect(refused._tag).toBe("BootServiceOtherBaseDirError");
      // The CLI prints a user message without a stack trace.
      expect(CliError.getUserMessage(refused)).toBe(refused.message);
      expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
      expect(commands).toEqual([]);
      expect((yield* other.status).otherBaseDir).toBe(baseDir);

      const quoted = yield* makeService(undefined, "1.2.3", path.join(otherHome, 'T3 "Data"'));
      commands.length = 0;
      const unloadable = yield* quoted.install().pipe(Effect.flip);
      expect(unloadable._tag).toBe("BootServiceBaseDirUnsupportedError");
      expect(CliError.getUserMessage(unloadable)).toBe(unloadable.message);
      expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
      expect(commands).toEqual([]);
    }),
  );

  posixOnly("treats a symlinked T3 home path as the same home", () =>
    Effect.gen(function* () {
      const { service, fs, baseDir, commands, makeService } = yield* makeHarness();
      yield* service.install();
      const path = yield* Path.Path;
      const linkDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-symlink-home-" });
      const aliasDir = path.join(linkDir, "a$$b");
      yield* fs.symlink(baseDir, aliasDir);

      const alias = yield* makeService(undefined, "1.2.3", aliasDir);
      expect(yield* alias.status).toMatchObject({ current: true });
      expect((yield* alias.status).otherBaseDir).toBeUndefined();
      expect(yield* alias.restart).toBe("restarted");
      commands.length = 0;
      yield* alias.withStopped(Effect.void);
      expect(commands).toContain("systemctl --user stop syy3code.service");
      expect((yield* alias.install()).baseDir).toBe(aliasDir);
      expect(yield* service.status).toMatchObject({ current: true });
      expect((yield* service.status).otherBaseDir).toBeUndefined();
    }),
  );

  posixOnly("hands the whole install to systemd without changing the running service", () =>
    Effect.gen(function* () {
      const { fs, commands, invocations, control, makeService } = yield* makeHarness();
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-handoff-" });
      const baseDir = path.join(home, "T3 Data 100%", "${UNSET}", "$literal");
      const outside = yield* makeService(undefined, "1.2.3", baseDir);
      const plan = yield* outside.install();
      const statePath = path.join(baseDir, "runtime", "service-state.json");
      const state = yield* fs.readFileString(statePath);
      const unit = yield* fs.readFileString(plan.unitPath);
      const inside = yield* makeService(undefined, "1.2.4", baseDir, true);
      commands.length = 0;
      invocations.length = 0;

      const result = yield* inside.install({ allowDowngrade: true });

      expect(yield* fs.readFileString(statePath)).toBe(state);
      expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
      expect(commands).not.toContain("systemctl --user stop syy3code.service");
      expect(result).toMatchObject({ handedOff: true, logPath: plan.logPath });
      const handoffs = invocations.filter(({ command }) => command === "systemd-run");
      expect(handoffs).toHaveLength(1);
      expect(handoffs[0]?.args).toEqual([
        "--user",
        "--collect",
        "--quiet",
        `--property=StandardOutput=append:${plan.logPath}`,
        `--property=StandardError=append:${plan.logPath}`,
        "--setenv=T3_BOOT_SERVICE_UNIT=",
        pinnedRuntimePaths(path, baseDir, "1.2.4", "linux").entryPath,
        "service",
        "install",
        "--base-dir",
        path.join(home, "T3 Data 100%", "$${UNSET}", "$$literal"),
        "--allow-downgrade",
      ]);

      const handoff = handoffs[0]!;
      control.failCommand = `${handoff.command} ${handoff.args.join(" ")}`;
      const error = yield* inside.install({ allowDowngrade: true }).pipe(Effect.flip);
      expect(error).toMatchObject({ _tag: "BootServiceCommandError", exitCode: 1 });
      expect(yield* fs.readFileString(statePath)).toBe(state);
      expect(yield* fs.readFileString(plan.unitPath)).toBe(unit);
      expect(control.active).toBe(true);
      expect(commands).not.toContain("systemctl --user stop syy3code.service");
    }),
  );

  posixOnly(
    "queues an in-service restart without stopping the caller, even on handoff failure",
    () =>
      Effect.gen(function* () {
        const {
          service,
          fs,
          statePath,
          commands,
          control,
          makeService,
          markersAtStop,
          markersAtPreparation,
        } = yield* makeHarness();
        const plan = yield* service.install();
        const state = yield* fs.readFileString(statePath);
        const relayMarker = `${plan.baseDir}/runtime/${DESKTOP_UPDATE_RESTART_MARKER_FILE}`;
        const marker = `${plan.baseDir}/runtime/${SERVICE_RESTART_PENDING_FILE}`;
        yield* fs.writeFileString(marker, "1.2.3\n");
        const inside = yield* makeService(undefined, "1.2.3", undefined, true);
        commands.length = 0;
        control.failCommand = "systemctl --user daemon-reload";

        const error = yield* inside.restart.pipe(Effect.flip);
        expect(error).toMatchObject({ _tag: "BootServiceCommandError", exitCode: 1 });
        expect(commands).toEqual(["systemctl --user daemon-reload"]);
        expect(control.active).toBe(true);
        expect(yield* fs.exists(relayMarker)).toBe(false);
        expect(markersAtPreparation.at(-1)).toBe(false);
        expect(markersAtStop).toEqual([]);

        const queueCommand = "systemctl --user restart --no-block syy3code.service";
        control.failCommand = queueCommand;
        expect((yield* inside.restart.pipe(Effect.flip))._tag).toBe("BootServiceCommandError");
        expect(markersAtStop).toEqual([true]);
        expect(yield* fs.exists(relayMarker)).toBe(false);

        control.failCommand = undefined;
        control.interruptCommand = queueCommand;
        const interrupted = yield* inside.restart.pipe(Effect.forkScoped);
        expect((yield* Fiber.await(interrupted))._tag).toBe("Failure");
        expect(markersAtStop).toEqual([true, true]);
        expect(yield* fs.exists(relayMarker)).toBe(false);
        delete control.interruptCommand;

        control.failCommand = undefined;
        commands.length = 0;
        const outcome = yield* inside.restart;
        expect(commands).toEqual([
          "systemctl --user daemon-reload",
          `/bin/sh -c ${RESTORE_OOMD_WATCH_SCRIPT}`,
          "systemctl --user enable syy3code.service",
          "systemctl --user reset-failed syy3code.service",
          "systemctl --user restart --no-block syy3code.service",
        ]);
        expect(outcome).toBe("queued");
        expect(markersAtStop).toEqual([true, true, true]);
        expect(markersAtPreparation).not.toContain(true);
        expect(yield* fs.exists(relayMarker)).toBe(true);
        expect(yield* fs.readFileString(statePath)).toBe(state);
        expect(yield* fs.readFileString(marker)).toBe("1.2.3\n");
      }),
  );

  // regression: #36319
  posixOnly("starts a service whose systemd start limit tripped after repairing it", () =>
    Effect.gen(function* () {
      const { service, control, makeService } = yield* makeHarness();
      yield* service.install();
      control.active = false;
      control.startLimitHit = true;

      yield* service.install();
      expect(control.active).toBe(true);

      control.active = false;
      control.startLimitHit = true;
      const inside = yield* makeService(undefined, "1.2.3", undefined, true);
      expect(yield* inside.restart).toBe("queued");
      expect(control.active).toBe(true);
    }),
  );

  posixOnly("restarts an installed service when repair fails", () =>
    Effect.gen(function* () {
      const { service, commands, control } = yield* makeHarness();
      yield* service.install();
      commands.length = 0;
      control.failCommand = "systemctl --user daemon-reload";

      const error = yield* service.install().pipe(Effect.flip);
      expect(error._tag).toBe("BootServiceCommandError");
      expect(
        commands.filter(
          (command) => command.startsWith("systemctl ") && !command.includes("show-environment"),
        ),
      ).toEqual([
        "systemctl --user stop syy3code.service",
        "systemctl --user daemon-reload",
        "systemctl --user reset-failed syy3code.service",
        "systemctl --user restart syy3code.service",
      ]);
    }),
  );

  posixOnly("restarts without overwriting a remote update that becomes pending during stop", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, commands, control } = yield* makeHarness();
      yield* service.install();
      const installedState = yield* fs.readFileString(statePath);
      control.stateAfterStop = JSON.stringify({
        protocol: SERVICE_LAUNCHER_PROTOCOL - 1,
        activeVersion: "1.2.3",
        update: {
          id: "remote-update",
          fromVersion: "1.2.3",
          targetVersion: "1.2.4",
          status: "pending",
        },
      });
      for (const allowDowngrade of [false, true]) {
        yield* fs.writeFileString(statePath, installedState);
        commands.length = 0;

        expect((yield* service.install({ allowDowngrade }).pipe(Effect.flip))._tag).toBe(
          "BootServiceUpdatePendingError",
        );
        expect(serviceStateHasPendingUpdate(yield* fs.readFileString(statePath))).toBe(true);
        expect(
          commands.filter(
            (command) => command.startsWith("systemctl ") && !command.includes("show-environment"),
          ),
        ).toEqual([
          "systemctl --user stop syy3code.service",
          "systemctl --user reset-failed syy3code.service",
          "systemctl --user restart syy3code.service",
        ]);
      }
    }),
  );

  it.effect("installs, reports current state, and uninstalls on macOS", () =>
    Effect.gen(function* () {
      const { service, fs, baseDir, statePath, commands, timeouts, markersAtStop, control } =
        yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const launcherDir = path.join(baseDir, "runtime", "launcher");
      const plan = yield* service.install();

      expect(
        plan.unitPath.endsWith(
          path.join("Library", "LaunchAgents", "com.syyisan.syy3code.service.plist"),
        ),
      ).toBe(true);
      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <key>PATH</key>\n    <string>${macInstallerPath}:/usr/local/bin:/usr/sbin:/sbin</string>`,
      );
      expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
      });
      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <string>${path.join(launcherDir, "t3")}</string>\n    <string>__service-launcher</string>`,
      );
      expect(yield* service.status).toMatchObject({
        current: true,
        installedVersion: "1.2.3",
        problems: [],
      });
      yield* fs.writeFileString(path.join(launcherDir, ".install-complete"), "1.2.2\n");
      expect((yield* service.status).current).toBe(false);
      yield* service.install();
      expect((yield* service.status).current).toBe(true);
      control.active = false;
      control.enabled = false;
      expect(yield* service.status).toMatchObject({
        current: false,
        problems: ["service-disabled", "service-stopped"],
      });
      const relayMarker = path.join(plan.baseDir, "runtime", DESKTOP_UPDATE_RESTART_MARKER_FILE);
      expect(yield* service.restart).toBe("restarted");
      expect(markersAtStop).toEqual([true, true]);
      expect(yield* fs.exists(relayMarker)).toBe(false);
      expect(yield* service.uninstall).toBe(true);
      expect(markersAtStop).toEqual([true, true, false]);
      expect(yield* fs.exists(relayMarker)).toBe(false);
      expect(yield* fs.exists(launcherDir)).toBe(false);
      expect((yield* service.status).installed).toBe(false);
      expect(commands.some((command) => command.startsWith("systemctl "))).toBe(false);
      // launchd can take 90s to bootout; the runner's 60s default could let bootstrap race it.
      expect(timeouts.get("launchctl bootout --wait gui/501/com.syyisan.syy3code.service")).toEqual(
        Duration.seconds(120),
      );
    }),
  );

  it.effect.each([
    { whoami: "pc\\theo\r\n", account: "PC\\theo", task: "syy3code-PC-theo" },
    { whoami: "corp\\theo\r\n", account: "CORP\\theo", task: "syy3code-CORP-theo" },
  ])("registers the task for $account when USERDOMAIN is not the computer", (expected) =>
    Effect.gen(function* () {
      const { makeService, fs, commands, control } = yield* makeHarness("win32");
      control.whoami = expected.whoami;
      const userDomain = expected.account.startsWith("PC") ? "WORKGROUP" : "CORP";
      const service = yield* makeService(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        userDomain,
      );
      const plan = yield* service.install();
      expect(decodeServiceUnit(yield* fs.readFile(plan.unitPath))).toContain(
        `<UserId>${expected.account}</UserId>`,
      );
      const register = `${SCHTASKS} /Create /XML ${plan.unitPath} /TN ${expected.task} /F`;
      expect(commands).toContain(register);

      yield* service.uninstall;
      control.failCommand = register;
      expect((yield* service.install().pipe(Effect.flip)).message).toBe(
        `Background setup failed while registering the scheduled task (exit code 1). The task is for the Windows account ${expected.account}. ${ELEVATED_TASK_HINT} ERROR: refused`,
      );
    }),
  );

  // regression: macOS privacy grants are keyed to the launch agent's program path
  it.effect("keeps the launch agent program at one path across version updates", () =>
    Effect.gen(function* () {
      const { service, makeService, fs } = yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const plan = yield* service.install();
      const program = BootService.bootServiceProgramOf(yield* fs.readFileString(plan.unitPath));
      // Only launchd uses the copy, and Windows refuses to rename over a file that is open.
      const running = windowsHost ? undefined : yield* fs.open(program ?? "", { flag: "r" });

      const newer = yield* makeService(undefined, "1.2.4");
      const newerEntry = path.join(plan.baseDir, "runtime", "versions", "1.2.4", "t3");
      yield* fs.writeFileString(newerEntry, "#!/bin/sh\n# 1.2.4\n");
      yield* newer.install();

      expect(BootService.bootServiceProgramOf(yield* fs.readFileString(plan.unitPath))).toBe(
        program,
      );
      expect(yield* fs.readFileString(program ?? "")).toBe("#!/bin/sh\n# 1.2.4\n");
      if (running !== undefined) {
        expect((yield* fs.stat(program ?? "")).mode & 0o111).toBe(0o111);
        // A running launcher keeps its own copy instead of being written into.
        const buffer = new Uint8Array(64);
        const read = yield* running.read(buffer);
        expect(new TextDecoder().decode(buffer.subarray(0, Number(read)))).toBe("#!/bin/sh\n");
      }
      expect((yield* newer.status).current).toBe(true);
    }),
  );

  it.effect("installs, reports a stopped launcher, and uninstalls on Windows", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, commands, control, runtime } = yield* makeHarness("win32");
      const path = yield* Path.Path;
      const plan = yield* service.install();
      const task = decodeServiceUnit(yield* fs.readFile(plan.unitPath));

      expect(plan.unitPath).toBe(
        path.join(path.dirname(plan.baseDir), "AppData", "Local", "syy3code", "syy3code-task.xml"),
      );
      expect(BootService.bootServiceProgramOf(task)).toBe(runtime.entryPath);
      expect(BootService.bootServiceBaseDirOf(task)).toBe(plan.baseDir);
      expect(task).toContain("<UserId>PC\\theo</UserId>");
      expect(task).toContain("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>");
      // schtasks decodes undeclared UTF-8 with the ANSI code page; UTF-16LE with a BOM is read as is.
      expect([...(yield* fs.readFile(plan.unitPath)).subarray(0, 2)]).toEqual([0xff, 0xfe]);
      expect(parseServiceState(yield* fs.readFileString(statePath))).toEqual({
        protocol: SERVICE_LAUNCHER_PROTOCOL,
        activeVersion: "1.2.3",
      });
      expect(commands.filter((command) => command.startsWith(`${SCHTASKS} `))).toEqual([
        `${SCHTASKS} /Create /XML ${plan.unitPath} /TN syy3code-PC-theo /F`,
        `${SCHTASKS} /Run /TN syy3code-PC-theo`,
      ]);
      // No launcher holds the lock here.
      expect(yield* service.status).toMatchObject({
        installed: true,
        current: false,
        problems: ["service-stopped"],
      });

      // A task that Task Scheduler refuses to delete stays installed, so a retry finds it.
      control.failCommand = `${SCHTASKS} /Delete /TN syy3code-PC-theo /F`;
      expect((yield* service.uninstall.pipe(Effect.flip))._tag).toBe("BootServiceCommandError");
      expect((yield* service.status).installed).toBe(true);
      control.failCommand = undefined;

      commands.length = 0;
      expect(yield* service.uninstall).toBe(true);
      expect(commands).toEqual([
        `${SCHTASKS} /Change /TN syy3code-PC-theo /DISABLE`,
        `${SCHTASKS} /End /TN syy3code-PC-theo`,
        `${SCHTASKS} /Delete /TN syy3code-PC-theo /F`,
      ]);
      expect(control.task).toBeUndefined();
      expect((yield* service.status).installed).toBe(false);

      // One removed by hand leaves nothing to disable or delete.
      yield* service.install();
      delete control.task;
      expect(yield* service.uninstall).toBe(true);
    }),
  );

  it.effect.each(["darwin", "win32"] as const)(
    "restart on %s says how to finish a pending update once the service is gone",
    (platform) =>
      Effect.gen(function* () {
        const { service, fs, statePath, control } = yield* makeHarness(platform);
        control.preflightBlocked = true;
        yield* service.install();
        const writeState = (status: "pending" | "committed") =>
          fs.writeFileString(
            statePath,
            JSON.stringify({
              protocol: SERVICE_LAUNCHER_PROTOCOL,
              activeVersion: "1.2.3",
              update: {
                id: "u",
                fromVersion: "1.2.3",
                targetVersion: "1.2.4",
                dbPath: "/tmp/state.sqlite",
                status,
              },
            }),
          );
        yield* writeState("pending");
        yield* fs.remove((yield* service.status).unitPath);
        // CLI refusals during an update say to run `service restart`, so it must lead on from here.
        const refusal = yield* service.restart.pipe(Effect.flip);
        expect(refusal._tag).toBe("BootServiceUpdatePendingError");
        expect(refusal.message).toContain("__service-launcher");
        expect(refusal.message).toBe(
          (yield* service.install({ start: false }).pipe(Effect.flip)).message,
        );
        yield* writeState("committed");
        expect(yield* service.restart).toBe("skipped");
      }),
  );

  it.effect.each(["darwin", "win32"] as const)(
    "restart on %s refuses a pending update in a home whose service is another's or has no version",
    (platform) =>
      Effect.gen(function* () {
        const { service, fs, statePath, commands, makeService } = yield* makeHarness(platform);
        const path = yield* Path.Path;
        yield* service.install();
        const pending = (activeVersion: string | undefined) =>
          JSON.stringify({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            ...(activeVersion === undefined ? {} : { activeVersion }),
            update: {
              id: "u",
              fromVersion: "1.2.3",
              targetVersion: "1.2.4",
              dbPath: "/tmp/state.sqlite",
              status: "pending",
            },
          });
        const otherRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-other-home-" });
        const otherHome = path.join(otherRoot, ".t3");
        const other = yield* makeService(undefined, "1.2.3", otherHome);
        const otherState = path.join(otherHome, "runtime", "service-state.json");
        yield* fs.makeDirectory(path.dirname(otherState), { recursive: true });

        // The installed unit serves the first home, so this one's update has no service to finish it.
        yield* fs.writeFileString(otherState, pending("1.2.3"));
        commands.length = 0;
        const refusal = yield* other.restart.pipe(Effect.flip);
        expect(refusal._tag).toBe("BootServiceUpdatePendingError");
        expect(refusal.message).toContain("__service-launcher");
        expect(refusal.message).toContain(otherHome);
        expect(commands).toEqual([]);

        // Without a version there is no launcher to name, as `install` says too.
        yield* fs.remove((yield* service.status).unitPath);
        yield* fs.writeFileString(statePath, pending(undefined));
        const unnamed = yield* service.restart.pipe(Effect.flip);
        expect(unnamed._tag).toBe("BootServiceUpdatePendingError");
        expect(unnamed.message).toBe(
          (yield* service.install({ start: false }).pipe(Effect.flip)).message,
        );
      }),
  );

  it.effect("finds the service current when its session spells the account in another case", () =>
    Effect.gen(function* () {
      const { service, makeService } = yield* makeHarness("win32");
      const plan = yield* service.install();
      const launcher = new NodeSqlite.DatabaseSync(serviceLauncherLockPath(plan.baseDir));
      launcher.exec("BEGIN EXCLUSIVE");

      const desktop = yield* makeService(
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "pc",
      );
      const status = yield* desktop.status;
      launcher.close();
      expect(status).toMatchObject({ current: true, problems: [] });
    }),
  );

  // regression: a desktop session cannot change a task that an elevated SSH session registered.
  it.effect.each(["install", "restart", "uninstall"] as const)(
    "%s says where to manage a Windows task it may not change",
    (operation) =>
      Effect.gen(function* () {
        const { service, fs, commands, control } = yield* makeHarness("win32");
        const { unitPath } = yield* service.install();
        commands.length = 0;
        control.failCommand = `${SCHTASKS} /Change /TN syy3code-PC-theo /DISABLE`;

        const error = yield* {
          install: Effect.flip(service.install()),
          restart: Effect.flip(service.restart),
          uninstall: Effect.flip(service.uninstall),
        }[operation];
        expect(error.message).toBe(
          `Background setup failed while disabling the scheduled task (exit code 1). The task is for the Windows account PC\\theo. ${ELEVATED_TASK_HINT} ERROR: refused`,
        );
        // The refused service is left as it was.
        expect(commands.some((command) => /\/(End|Delete|Create) /.test(command))).toBe(false);
        expect(control.task?.enabled).toBe(true);
        expect(yield* fs.exists(unitPath)).toBe(true);
      }),
  );

  it.effect("stops a Windows launcher by ending its task, and restarts one left disabled", () =>
    Effect.gen(function* () {
      const { service, commands, control, makeService } = yield* makeHarness("win32");
      const plan = yield* service.install();
      const launcher = new NodeSqlite.DatabaseSync(serviceLauncherLockPath(plan.baseDir));
      launcher.exec("BEGIN EXCLUSIVE");
      control.launcher = launcher;

      // Task Scheduler runs its own copy of the task, so a deferred restart registers the new one.
      const newer = yield* makeService(undefined, "1.2.4");
      yield* newer.install({ start: false });
      const newerRuntime = pinnedRuntimePaths(yield* Path.Path, plan.baseDir, "1.2.4", "win32");
      expect(BootService.bootServiceProgramOf(control.task?.xml ?? "")).toBe(
        newerRuntime.entryPath,
      );
      expect(control.task?.enabled).toBe(true);

      // An interrupted stop disables the task and leaves its launcher running.
      yield* service.install({ start: false, allowDowngrade: true });
      control.task = { xml: control.task?.xml ?? "", enabled: false };
      yield* newer.install({ start: false });
      expect(control.task).toMatchObject({ enabled: false });
      expect(BootService.bootServiceProgramOf(control.task.xml)).toBe(newerRuntime.entryPath);
      expect((yield* service.status).problems).toEqual(["service-disabled", "restart-pending"]);

      commands.length = 0;
      yield* service.withStopped(Effect.sync(() => commands.push("repair")));
      expect(commands.filter((command) => !command.includes("/Query"))).toEqual([
        `${SCHTASKS} /Change /TN syy3code-PC-theo /DISABLE`,
        `${SCHTASKS} /End /TN syy3code-PC-theo`,
        "repair",
        `${SCHTASKS} /Change /TN syy3code-PC-theo /ENABLE`,
        `${SCHTASKS} /Run /TN syy3code-PC-theo`,
      ]);
    }),
  );

  it.effect("install stops a Windows launcher whose task was deleted while it ran", () =>
    Effect.gen(function* () {
      const { service, control, commands } = yield* makeHarness("win32");
      const plan = yield* service.install();
      const launcher = new NodeSqlite.DatabaseSync(serviceLauncherLockPath(plan.baseDir));
      launcher.exec("BEGIN EXCLUSIVE");
      control.launcher = launcher;
      // As Win32_Process reports them: conhost quotes only the launcher arguments that need it.
      const host = (baseDir: string) =>
        `C:\\Windows\\System32\\conhost.exe --headless "C:\\t3\\t3.exe" "__service-launcher" "--base-dir" "${baseDir}" "--log-file" "C:\\t3\\x.log"`;
      const launcherOf = (baseDir: string) =>
        `C:\\t3\\t3.exe __service-launcher --base-dir ${baseDir} --log-file C:\\t3\\x.log`;
      control.processes = [
        {
          ProcessId: 4242,
          ParentProcessId: 8,
          Name: "conhost.exe",
          CommandLine: host(plan.baseDir),
        },
        {
          ProcessId: 4243,
          ParentProcessId: 4242,
          Name: "t3.exe",
          CommandLine: launcherOf(plan.baseDir),
        },
        // Another home's launcher keeps running.
        {
          ProcessId: 5252,
          ParentProcessId: 8,
          Name: "conhost.exe",
          CommandLine: host(`${plan.baseDir}2`),
        },
        {
          ProcessId: 5253,
          ParentProcessId: 5252,
          Name: "t3.exe",
          CommandLine: launcherOf(`${plan.baseDir}2`),
        },
      ];
      delete control.task;

      const exit = yield* service.install().pipe(Effect.exit);
      if (launcher.isOpen) launcher.close();

      expect(exit).toMatchObject({ _tag: "Success" });
      expect(commands.filter((command) => command.startsWith(TASKKILL))).toEqual([
        `${TASKKILL} /PID 4242 /F`,
      ]);
    }),
  );

  it.effect("install replaces a Windows task that Task Scheduler cannot load", () =>
    Effect.gen(function* () {
      const { service, control, invocations } = yield* makeHarness("win32");
      control.taskUnloadable = true;

      yield* service.install();

      expect(
        invocations
          .filter(
            ({ command, args }) =>
              command === SCHTASKS &&
              (["/Create", "/Delete"].includes(args[0] ?? "") || args.includes("/HRESULT")),
          )
          .map(({ args }) => args[0]),
      ).toEqual(["/Create", "/Query", "/Delete", "/Create"]);
      expect(control.task).toMatchObject({ enabled: true });
    }),
  );

  it.effect("repair starts again a Windows launcher whose task was deleted while it ran", () =>
    Effect.gen(function* () {
      const { service, control, commands } = yield* makeHarness("win32");
      const plan = yield* service.install();
      const launcher = new NodeSqlite.DatabaseSync(serviceLauncherLockPath(plan.baseDir));
      launcher.exec("BEGIN EXCLUSIVE");
      control.launcher = launcher;
      control.processes = [
        {
          ProcessId: 4242,
          ParentProcessId: 8,
          Name: "conhost.exe",
          CommandLine: `C:\\Windows\\System32\\conhost.exe --headless "C:\\t3\\t3.exe" "__service-launcher" "--base-dir" "${plan.baseDir}"`,
        },
        { ProcessId: 4243, ParentProcessId: 4242, Name: "t3.exe", CommandLine: null },
      ];
      delete control.task;
      commands.length = 0;

      const repaired = yield* service.withStopped(Effect.succeed("repaired")).pipe(Effect.exit);
      if (launcher.isOpen) launcher.close();

      expect(repaired).toMatchObject({ _tag: "Success", value: "repaired" });
      expect(commands).toContain(`${TASKKILL} /PID 4242 /F`);
      expect(control.task).toMatchObject({ enabled: true });
      expect(commands.at(-1)).toBe(`${SCHTASKS} /Run /TN syy3code-PC-theo`);
    }),
  );

  it.effect("hands an in-service install and restart to Task Scheduler on Windows", () =>
    Effect.gen(function* () {
      const {
        service,
        fs,
        statePath,
        commands,
        control,
        makeService,
        markersAtStop,
        markersAtPreparation,
      } = yield* makeHarness("win32");
      const plan = yield* service.install();
      const inside = yield* makeService(undefined, "1.2.4", undefined, true);
      const relayMarker = `${plan.baseDir}/runtime/${DESKTOP_UPDATE_RESTART_MARKER_FILE}`;
      const handoff = [
        `${SCHTASKS} /Create /XML ${plan.unitPath} /TN syy3code-PC-theo /F`,
        `${SCHTASKS} /End /TN syy3code-PC-theo`,
        `${SCHTASKS} /Run /TN syy3code-PC-theo`,
      ];
      commands.length = 0;

      expect(yield* inside.install()).toMatchObject({ handedOff: true, logPath: plan.logPath });
      expect(commands.filter((command) => command.startsWith(`${SCHTASKS} `))).toEqual(handoff);
      expect(parseServiceState(yield* fs.readFileString(statePath))?.activeVersion).toBe("1.2.4");
      expect(
        yield* fs.readFileString(`${plan.baseDir}/runtime/${SERVICE_RESTART_PENDING_FILE}`),
      ).toBe("1.2.4\n");

      expect(markersAtStop).toEqual([true]);
      expect(yield* fs.exists(relayMarker)).toBe(true);
      yield* fs.remove(relayMarker);

      commands.length = 0;
      expect(yield* inside.restart).toBe("queued");
      expect(commands).toEqual(handoff);
      expect(markersAtStop).toEqual([true, true]);
      expect(yield* fs.exists(relayMarker)).toBe(true);
      yield* fs.remove(relayMarker);

      expect(markersAtPreparation).not.toContain(true);
      control.failCommand = handoff[0];
      expect((yield* inside.restart.pipe(Effect.flip))._tag).toBe("BootServiceCommandError");
      expect(yield* fs.exists(relayMarker)).toBe(false);
      expect(markersAtPreparation.at(-1)).toBe(false);
      expect(markersAtStop).toEqual([true, true]);
    }),
  );

  // regression: #8173 keep provider CLIs available in the macOS service
  it.effect("reconstructs a launch agent search path when the installer has no PATH", () =>
    Effect.gen(function* () {
      const { service, fs } = yield* makeHarness("darwin", "");
      const plan = yield* service.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        "    <key>PATH</key>\n    <string>/usr/bin:/opt/homebrew/bin:/usr/local/bin:/bin:/usr/sbin:/sbin</string>",
      );
      expect((yield* service.status).current).toBe(true);
    }),
  );

  it.effect("adds missing provider directories to a minimal installer PATH", () =>
    Effect.gen(function* () {
      const { service, fs } = yield* makeHarness("darwin", "/usr/bin:/bin");
      const plan = yield* service.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        "    <key>PATH</key>\n    <string>/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin:/usr/sbin:/sbin</string>",
      );
      expect((yield* service.status).current).toBe(true);
    }),
  );

  it.effect("keeps an installed launch agent current when the process PATH changes", () =>
    Effect.gen(function* () {
      const { service, makeService } = yield* makeHarness("darwin");
      yield* service.install();

      const restartedService = yield* makeService("/usr/local/bin:/usr/bin:/bin");
      expect((yield* restartedService.status).current).toBe(true);
    }),
  );

  // regression: #17532
  it.effect("puts the runtime an update installs on the launch agent PATH", () =>
    Effect.gen(function* () {
      const { makeService, fs, baseDir, runtime } = yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const previous = runtime.versionDir;
      const installed = pinnedRuntimePaths(path, baseDir, "1.2.4", "darwin").versionDir;
      // The 1.2.3 CLI, or the 1.2.3 service's own PATH, installs 1.2.4.
      const updated = yield* makeService(
        `/usr/bin:${previous}:/bin`,
        "1.2.4",
        undefined,
        false,
        runtime.entryPath,
      );
      const plan = yield* updated.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <key>PATH</key>\n    <string>/usr/bin:${installed}:/bin:/opt/homebrew/bin:/usr/local/bin:/usr/sbin:/sbin</string>`,
      );
    }),
  );

  it.effect("drops PATH directories that cannot be represented in a launch agent plist", () =>
    Effect.gen(function* () {
      const { service, fs } = yield* makeHarness(
        "darwin",
        "/opt/homebrew/bin:/Users/theo/\u0001invalid:/usr/bin",
      );
      const plan = yield* service.install();
      const plist = yield* fs.readFileString(plan.unitPath);

      expect(plist).toContain(
        "    <key>PATH</key>\n    <string>/opt/homebrew/bin:/usr/bin:/usr/local/bin:/bin:/usr/sbin:/sbin</string>",
      );
      expect(plist).not.toContain("\u0001");
      expect((yield* service.status).current).toBe(true);
    }),
  );

  it.effect("puts the runtime an update installs on PATH through a symlinked T3 home", () =>
    Effect.gen(function* () {
      const { makeService, fs, home, baseDir, runtime } = yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const linkedBaseDir = path.join(home, "t3-link");
      yield* fs.symlink(baseDir, linkedBaseDir);
      const installed = pinnedRuntimePaths(path, linkedBaseDir, "1.2.4", "darwin").versionDir;
      // The update runs through the link while PATH still names 1.2.3 by its physical path.
      const updated = yield* makeService(
        `/usr/bin:${runtime.versionDir}:/bin`,
        "1.2.4",
        linkedBaseDir,
        false,
        pinnedRuntimePaths(path, linkedBaseDir, "1.2.3", "darwin").entryPath,
      );
      const plan = yield* updated.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <key>PATH</key>\n    <string>/usr/bin:${installed}:/bin:/opt/homebrew/bin:/usr/local/bin:/usr/sbin:/sbin</string>`,
      );
    }),
  );

  it.effect("puts the custom home's runtime on PATH when the npm launcher installs it", () =>
    Effect.gen(function* () {
      const { makeService, fs, home, runtime } = yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const serviceBaseDir = path.join(home, "service-home");
      const installed = pinnedRuntimePaths(path, serviceBaseDir, "1.2.4", "darwin").versionDir;
      // npx runs the default home's pinned runtime, whatever base directory it installs for.
      const updated = yield* makeService(
        "/usr/bin:/bin",
        "1.2.4",
        serviceBaseDir,
        false,
        runtime.entryPath,
      );
      const plan = yield* updated.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <key>PATH</key>\n    <string>/usr/bin:/bin:${installed}:/opt/homebrew/bin:/usr/local/bin:/usr/sbin:/sbin</string>`,
      );
    }),
  );

  it.effect("leaves project and package runner directories off the launch agent PATH", () =>
    Effect.gen(function* () {
      const project = yield* HostProcess.WorkingDirectory;
      const { service, fs } = yield* makeHarness(
        "darwin",
        [
          "/opt/homebrew/bin",
          `${project}/node_modules/.bin`,
          "/Users/theo/node_modules/.bin",
          "/Users/theo/.npm/_npx/0123abcd/node_modules/.bin",
          `${project}/bin`,
          "relative/bin",
          "/usr/bin",
        ].join(":"),
      );
      const plan = yield* service.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        "    <key>PATH</key>\n    <string>/opt/homebrew/bin:/usr/bin:/usr/local/bin:/bin:/usr/sbin:/sbin</string>",
      );
    }),
  );

  posixOnly("leaves the enclosing project off the launch agent PATH from a subdirectory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-boot-service-project-" });
      const project = path.join(root, "project");
      const linked = path.join(root, "linked");
      yield* fs.makeDirectory(path.join(project, ".git"), { recursive: true });
      yield* fs.makeDirectory(path.join(project, "packages", "app"), { recursive: true });
      yield* fs.symlink(project, linked);
      const { service } = yield* makeHarness(
        "darwin",
        [
          "/opt/homebrew/bin",
          `${project}/bin`,
          `${project}/..tools`,
          `${linked}/bin`,
          `${root}/tools`,
          "/usr/bin",
        ].join(":"),
        undefined,
        undefined,
        undefined,
        path.join(linked, "packages", "app"),
      ).pipe(
        Effect.provideService(HostProcess.WorkingDirectory, path.join(project, "packages", "app")),
      );
      const plan = yield* service.install();

      expect(yield* fs.readFileString(plan.unitPath)).toContain(
        `    <key>PATH</key>\n    <string>/opt/homebrew/bin:${root}/tools:/usr/bin:/usr/local/bin:/bin:/usr/sbin:/sbin</string>`,
      );
    }),
  );

  it.effect("ignores a bootout for an agent that is not loaded", () =>
    Effect.gen(function* () {
      const { service, control } = yield* makeHarness("darwin");
      yield* service.install();
      control.failCommand = "launchctl bootout --wait gui/501/com.syyisan.syy3code.service";

      yield* service.install();
      expect((yield* service.status).current).toBe(true);
    }),
  );

  it.effect("keeps failed launch agent installs pending until activation succeeds", () =>
    Effect.gen(function* () {
      const { service, fs, statePath, commands, control } = yield* makeHarness("darwin");
      const path = yield* Path.Path;
      const plan = yield* service.install();
      const markerPath = path.join(path.dirname(statePath), SERVICE_RESTART_PENDING_FILE);
      const bootstrap = `launchctl bootstrap gui/501 ${plan.unitPath}`;
      control.failCommand = bootstrap;

      expect((yield* service.install().pipe(Effect.flip))._tag).toBe("BootServiceCommandError");
      expect(yield* service.status).toMatchObject({
        current: false,
        problems: ["service-stopped", "restart-pending"],
      });
      expect(yield* fs.readFileString(markerPath)).toBe("1.2.3\n");

      control.failCommand = undefined;
      commands.length = 0;
      yield* service.install();

      expect(commands).toContain(bootstrap);
      expect(yield* fs.exists(markerPath)).toBe(false);
      expect((yield* service.status).current).toBe(true);
    }),
  );
});
