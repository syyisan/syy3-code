import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  RunId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import {
  ProviderAdapterTurnStartError,
  type ProviderAdapterV2RuntimePolicy,
} from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";

import { vi } from "vite-plus/test";

import { makeCursorAgentOptions } from "./adapter.ts";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import { makeCursorAgentSdkProcessRunner } from "./CursorAgentSdkProcessRunner.ts";
import * as CursorSdk from "./CursorSdk.ts";
import {
  cursorTestHome,
  fakeCursorBackend,
  protoField,
  protoPath,
  unansweredTurnMessages,
} from "./fakeCursorBackend.testkit.ts";
import { loadCursorSdk } from "./sdk.ts";

const USER_MESSAGE_ACTION = 1;
const RESUME_ACTION = 2;
const BACKGROUND_SHELL_RESULT = 16;
const SHELL_STARTED = 1;
const SHELL_REJECTED = 3;
const REJECTION_REASON = 3;
const WRITE_RESULT = 3;
const FILE_WRITTEN = 1;
const WRITE_REJECTED = 6;

/** Every way a team can set Auto-review, the allowlist, and Run Everything. */
const teamAutoRunSettings = [0, 1].flatMap((autoReview) =>
  [0, 1].flatMap((allowlist) =>
    [0, 1].map((runEverything) => ({
      label: JSON.stringify({ autoReview, allowlist, runEverything }),
      adminSettings: protoField(
        3,
        Buffer.concat([
          protoField(1, 1),
          protoField(6, runEverything),
          protoField(10, autoReview),
          protoField(11, allowlist),
        ]),
      ),
    })),
  ),
);

const agentOptions = (
  cwd: string,
  runtimePolicy: Partial<ProviderAdapterV2RuntimePolicy> & { readonly runtimeMode: RuntimeMode },
  platform: NodeJS.Platform = "linux",
) =>
  makeCursorAgentOptions({
    apiKey: "synthetic-cursor-api-key",
    modelSelection: { instanceId: ProviderInstanceId.make("cursor"), model: "composer-2" },
    runtimePolicy: { interactionMode: "default", cwd, ...runtimePolicy },
    threadId: ThreadId.make("cursor-live-thread"),
    platform,
  });

const openLiveSession = Effect.fn("CursorSdkLive.open")(function* (
  options: CursorAgentSdk.CursorAgentSdkOpenInput["options"],
) {
  const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner(() => undefined).pipe(
    Effect.provide(CursorSdk.layer),
  );
  return yield* Effect.acquireRelease(
    runner.open({
      operation: "create",
      options,
      threadId: ThreadId.make("cursor-live-thread"),
      providerSessionId: ProviderSessionId.make("cursor-live-session"),
    }),
    (session) => Effect.ignore(session.close),
  );
});

const processIsRunning = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("the patched Cursor SDK against a scripted backend", () => {
  it.live("reports startup, usage, and a background command that outlives its run", () =>
    Effect.gen(function* () {
      const home = yield* cursorTestHome("cursor-live-run-");
      const backend = yield* fakeCursorBackend;
      const session = yield* openLiveSession(agentOptions(home, { runtimeMode: "full-access" }));
      const startup: Array<string> = [];
      const shells = yield* Queue.unbounded<CursorAgentSdk.CursorBackgroundShellEvent>();

      const run = yield* session.send({
        message: "Start the dev server.",
        onStartupPhase: (phase) => Effect.sync(() => startup.push(phase)),
        onPromptReady: Effect.sync(() => {
          startup.push(backend.requests.some((url) => url.includes("RunSSE")) ? "late" : "prompt");
        }),
        onBackgroundShell: (event) => Effect.asVoid(Queue.offer(shells, event)),
      });
      const native = yield* Queue.take(backend.runs);
      assert.isDefined(protoPath(native.action, [USER_MESSAGE_ACTION]));
      assert.strictEqual(startup.at(-1), "prompt");
      assert.include(startup, "connecting");

      native.send(
        protoField(
          2,
          Buffer.concat([
            protoField(1, 2),
            protoField(15, "shell"),
            protoField(
              16,
              Buffer.concat([
                protoField(1, 'node -e "setTimeout(() => {}, 60000)"'),
                protoField(2, home),
                protoField(12, 1),
                protoField(13, session.agentId),
              ]),
            ),
          ]),
        ),
      );
      const started = yield* Queue.take(shells);
      assert.strictEqual(started.type, "started");
      assert.include(started.command, "setTimeout");
      const pid = started.pid!;

      native.finish({ input: 1000, output: 25 });
      const result = yield* run.wait;
      assert.strictEqual(result.status, "finished");
      assert.include(result.usage, { inputTokens: 1000, outputTokens: 25 });
      assert.deepStrictEqual(yield* session.readContextUsage!, {
        usedTokens: 1200,
        maxTokens: 200_000,
      });
      assert.isTrue(processIsRunning(pid), "the command outlives the run that started it");

      yield* session.close;
      const ended = yield* Queue.take(shells);
      assert.deepInclude(ended, { type: "ended", id: started.id, stopped: true });
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("sends nothing when a turn is stopped during startup, and can send again", () =>
    Effect.gen(function* () {
      const home = yield* cursorTestHome("cursor-live-stop-");
      const backend = yield* fakeCursorBackend;
      const session = yield* openLiveSession(agentOptions(home, { runtimeMode: "full-access" }));
      const sentPrompts = () => backend.requests.filter((url) => url.includes("RunSSE")).length;

      // @effect-diagnostics-next-line abortControllerInEffect:off - Stands for the worker's cancel request.
      const controller = new AbortController();
      const aborted = yield* session
        .send({
          message: "Never sent.",
          startSignal: controller.signal,
          onPromptReady: Effect.sync(() => controller.abort()).pipe(Effect.andThen(Effect.never)),
        })
        .pipe(Effect.flip);
      assert.isTrue(CursorAgentSdk.isCursorCancellationError(aborted));
      assert.strictEqual(sentPrompts(), 0);

      const refused = yield* session
        .send({
          message: "Refused.",
          onPromptReady: Effect.fail(
            new ProviderAdapterTurnStartError({
              driver: CursorAgentSdk.CURSOR_PROVIDER,
              threadId: ThreadId.make("cursor-live-thread"),
              providerThreadId: ProviderThreadId.make("cursor-live-provider-thread"),
              runId: RunId.make("cursor-live-run"),
              cause: new Error("The offer was not recorded."),
              refusedBeforePrompt: true,
            }),
          ),
        })
        .pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(refused));
      assert.strictEqual(sentPrompts(), 0);

      const run = yield* session.send({ message: "Sent." });
      const native = yield* Queue.take(backend.runs);
      native.finish({ input: 1, output: 1 });
      assert.strictEqual((yield* run.wait).status, "finished");
      assert.strictEqual(sentPrompts(), 1);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("continues a stopped turn from its checkpoint without a new message", () =>
    Effect.gen(function* () {
      const home = yield* cursorTestHome("cursor-live-resume-");
      const backend = yield* fakeCursorBackend;
      const saved = yield* Deferred.make<void>();
      const store = new (loadCursorSdk().JsonlLocalAgentStore)(home);
      const updateRun = store.runs.update.bind(store.runs);
      store.runs.update = async (input) => {
        const updated = await updateRun(input);
        if (input.run.latestCheckpointRef != null) Deferred.doneUnsafe(saved, Effect.void);
        return updated;
      };
      const options = agentOptions(home, { runtimeMode: "full-access" });
      const session = yield* openLiveSession({
        ...options,
        local: { ...options.local, store },
      });

      const stopped = yield* session.send({ message: "Count to ten." });
      const first = yield* Queue.take(backend.runs);
      for (const message of unansweredTurnMessages) first.send(message);
      yield* Deferred.await(saved);
      yield* stopped.cancel;
      assert.strictEqual((yield* stopped.wait).status, "cancelled");
      assert.isTrue(yield* session.runCheckpointed!());

      const continued = yield* session.send({ message: "", resume: true });
      const second = yield* Queue.take(backend.runs);
      assert.isDefined(protoPath(second.action, [RESUME_ACTION]));
      assert.isUndefined(protoPath(second.action, [USER_MESSAGE_ACTION]));
      second.finish({ input: 1, output: 1 });
      assert.strictEqual((yield* continued.wait).status, "finished");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("stops a turn still running when its session closes", () =>
    Effect.gen(function* () {
      const home = yield* cursorTestHome("cursor-live-close-");
      const backend = yield* fakeCursorBackend;
      const session = yield* openLiveSession(agentOptions(home, { runtimeMode: "full-access" }));
      const run = yield* session.send({ message: "Keep going." });
      yield* Queue.take(backend.runs);
      yield* session.close;
      assert.strictEqual((yield* run.wait).status, "cancelled");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("names the refusal when a finished turn has nothing to continue", () =>
    Effect.gen(function* () {
      const home = yield* cursorTestHome("cursor-live-answered-");
      const backend = yield* fakeCursorBackend;
      const session = yield* openLiveSession(agentOptions(home, { runtimeMode: "full-access" }));
      const run = yield* session.send({ message: "Hello." });
      const native = yield* Queue.take(backend.runs);
      native.finish({ input: 1, output: 1 });
      yield* run.wait;
      const refused = yield* Effect.flip(session.send({ message: "", resume: true }));
      assert.isTrue(CursorAgentSdk.cursorHasNothingToResume(refused));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("runs a model added to the account while its thread is open", () =>
    Effect.gen(function* () {
      const home = yield* cursorTestHome("cursor-live-model-");
      const backend = yield* fakeCursorBackend;
      const session = yield* openLiveSession(agentOptions(home, { runtimeMode: "full-access" }));
      backend.models.push("composer-2.5");
      const run = yield* session.send({
        message: "Hello.",
        options: { model: { id: "composer-2.5" } },
      });
      const native = yield* Queue.take(backend.runs);
      native.finish({ input: 1, output: 1 });
      assert.strictEqual((yield* run.wait).status, "finished");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("stops a run its worker is still preparing before the prompt goes out", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* cursorTestHome("cursor-live-worker-");
      const backend = yield* fakeCursorBackend;
      const entry = path.join(home, "worker.mjs");
      yield* fileSystem.writeFileString(
        entry,
        [
          `import * as NodeServices from ${JSON.stringify(import.meta.resolve("@effect/platform-node/NodeServices"))};`,
          `import { runCursorSdkWorker } from ${JSON.stringify(new URL("./CursorAgentSdkWorker.ts", import.meta.url).href)};`,
          "await runCursorSdkWorker(NodeServices.layer);",
        ].join("\n"),
      );
      const runner = yield* makeCursorAgentSdkProcessRunner({
        resolveLaunch: Effect.succeed({
          command: yield* HostProcess.ExecutablePath,
          args: [entry],
          env: { ...process.env },
        }),
        protocolLoggerFor: () => undefined,
      });
      const open = (agentId?: string) =>
        runner.open({
          ...(agentId === undefined
            ? { operation: "create" as const }
            : { operation: "resume" as const, agentId }),
          options: agentOptions(home, { runtimeMode: "full-access" }),
          threadId: ThreadId.make("cursor-live-thread"),
          providerSessionId: ProviderSessionId.make("cursor-live-session"),
        });

      const session = yield* open();
      const prepared = yield* Deferred.make<void>();
      const sending = yield* Effect.forkChild(
        session.send({
          message: "Never sent.",
          onPromptReady: Deferred.succeed(prepared, undefined).pipe(Effect.andThen(Effect.never)),
        }),
      );
      yield* Deferred.await(prepared);
      yield* Fiber.interrupt(sending);

      // Stop closes the session, so the next turn opens the same agent again.
      const reopened = yield* open(session.agentId);
      const run = yield* reopened.send({ message: "Sent.", onPromptReady: Effect.void });
      const native = yield* Queue.take(backend.runs);
      assert.isTrue(native.action.includes("Sent."));
      assert.isFalse(native.action.includes("Never sent."));
      native.finish({ input: 1, output: 1 });
      assert.strictEqual((yield* run.wait).status, "finished");
      assert.lengthOf(
        backend.requests.filter((url) => url.includes("RunSSE")),
        1,
      );
      yield* reopened.close;
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Windows has no command sandbox, so there approval is all that holds these modes back.
  it.live.each([
    { runtimeMode: "auto", result: SHELL_REJECTED },
    { runtimeMode: "approval-required", result: SHELL_REJECTED },
    { runtimeMode: "full-access", result: SHELL_STARTED },
  ] as const)(
    "answers an unapproved command the same under every team setting in $runtimeMode",
    ({ runtimeMode, result }) =>
      Effect.gen(function* () {
        const home = yield* cursorTestHome("cursor-live-approval-");
        const backend = yield* fakeCursorBackend;
        for (const { label, adminSettings } of teamAutoRunSettings) {
          backend.team.adminSettings = adminSettings;
          const session = yield* openLiveSession(agentOptions(home, { runtimeMode }, "win32"));
          yield* session.send({ message: "Run it." });
          const native = yield* Queue.take(backend.runs);
          native.send(
            protoField(
              2,
              Buffer.concat([
                protoField(1, 2),
                protoField(15, "shell"),
                protoField(
                  16,
                  Buffer.concat([protoField(1, "node --version"), protoField(2, home)]),
                ),
              ]),
            ),
          );
          const reply = yield* Queue.take(backend.execResults);
          const answer = protoPath(reply, [BACKGROUND_SHELL_RESULT, result]);
          assert.isDefined(answer, label);
          if (result === SHELL_REJECTED) {
            assert.isNotEmpty(protoPath(answer!, [REJECTION_REASON])?.toString(), label);
          }
          yield* session.close;
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live.each([
    { runtimeMode: "auto", shell: SHELL_REJECTED, write: WRITE_REJECTED },
    { runtimeMode: "approval-required", shell: SHELL_REJECTED, write: WRITE_REJECTED },
    { runtimeMode: "full-access", shell: SHELL_STARTED, write: FILE_WRITTEN },
  ] as const)(
    "keeps its answers while the team's settings reload in $runtimeMode",
    ({ runtimeMode, shell, write }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* cursorTestHome("cursor-live-reload-");
        const workspace = path.join(home, "repo");
        yield* fileSystem.makeDirectory(workspace);
        // On Windows the SDK lets any file under TEMP be written, and the test home is in there.
        yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
        vi.stubEnv("TEMP", path.join(home, "temp"));
        vi.stubEnv("TMP", path.join(home, "temp"));
        const backend = yield* fakeCursorBackend;
        const readClock = Date.now;
        let ahead = 0;
        yield* Effect.acquireRelease(
          // @effect-diagnostics-next-line globalDate:off - The SDK reads the global clock.
          Effect.sync(() => vi.spyOn(Date, "now").mockImplementation(() => readClock() + ahead)),
          (clock) => Effect.sync(() => clock.mockRestore()),
        );
        const command = protoField(
          16,
          Buffer.concat([protoField(1, "node --version"), protoField(2, workspace)]),
        );
        const outsideWrite = protoField(
          3,
          Buffer.concat([protoField(1, path.join(home, "outside.txt")), protoField(2, "x")]),
        );
        const requests = [
          { request: command, answer: [BACKGROUND_SHELL_RESULT, shell] },
          { request: outsideWrite, answer: [WRITE_RESULT, write] },
        ];
        for (const { request, answer } of requests) {
          for (let failedReads = 0; failedReads < 8; failedReads++) {
            const ask = Effect.fnUntraced(function* (id: number, args: Buffer) {
              native.send(
                protoField(
                  2,
                  Buffer.concat([protoField(1, id), protoField(15, `exec-${id}`), args]),
                ),
              );
              return yield* Queue.take(backend.execResults);
            });
            backend.team.failedReads = 0;
            backend.team.adminSettings = teamAutoRunSettings[0]!.adminSettings;
            const session = yield* openLiveSession(
              agentOptions(workspace, { runtimeMode }, "win32"),
            );
            yield* session.send({ message: "Run it." });
            const native = yield* Queue.take(backend.runs);
            yield* ask(2, command);
            // The SDK keeps the settings it read for ten minutes.
            ahead += 11 * 60_000;
            backend.team.failedReads = failedReads;
            backend.team.adminSettings = teamAutoRunSettings.at(-1)!.adminSettings;
            const reply = yield* ask(3, request);
            assert.isDefined(protoPath(reply, answer), `${answer} after ${failedReads}`);
            yield* session.close;
          }
        }
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  // Rules above the workspace are instructions the user never put in this project. Only a thread
  // that may already run anything unasked reads them, so a link's lower ceiling keeps them out.
  it.live.each([
    { name: "full-access", policy: { runtimeMode: "full-access" }, reads: true },
    { name: "auto", policy: { runtimeMode: "auto" }, reads: false },
    { name: "auto-accept-edits", policy: { runtimeMode: "auto-accept-edits" }, reads: false },
    { name: "approval-required", policy: { runtimeMode: "approval-required" }, reads: false },
    {
      name: "full-access held to a read-only sandbox",
      policy: {
        runtimeMode: "full-access",
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly" },
      },
      reads: false,
    },
  ] as const)("reads parent folder rules in $name: $reads", ({ policy, reads }) =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* cursorTestHome("cursor-live-rules-");
      const backend = yield* fakeCursorBackend;
      const parent = path.join(home, "projects");
      const workspace = path.join(parent, "repo");
      const rules = path.join(parent, ".cursor", "rules");
      const rule = (text: string) => `---\nalwaysApply: true\n---\n${text}`;
      yield* fileSystem.makeDirectory(workspace, { recursive: true });
      yield* fileSystem.makeDirectory(rules, { recursive: true });
      yield* fileSystem.writeFileString(path.join(home, "AGENTS.md"), "Home markdown.");
      yield* fileSystem.writeFileString(path.join(parent, "AGENTS.md"), "Parent markdown.");
      yield* fileSystem.writeFileString(path.join(rules, "always.mdc"), rule("Parent rule."));
      if (symlinksSupported) {
        const outside = path.join(home, "outside.mdc");
        yield* fileSystem.writeFileString(outside, rule("Linked elsewhere."));
        yield* fileSystem.symlink(outside, path.join(rules, "linked.mdc"));
      }

      const options = agentOptions(workspace, policy);
      // Hosts without a command sandbox refuse the run; which rules load does not depend on it.
      const session = yield* openLiveSession({
        ...options,
        local: { ...options.local, sandboxOptions: { enabled: false } },
      });
      yield* session.send({ message: "What is 17 + 25?" });
      const context = yield* Deferred.await(backend.requestContext);
      for (const text of ["Home markdown.", "Parent markdown.", "Parent rule."]) {
        assert.strictEqual(context.includes(text), reads, text);
      }
      assert.isFalse(context.includes("Linked elsewhere."));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
