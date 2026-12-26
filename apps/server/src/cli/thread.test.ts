import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { AuthSessionId, ProjectId, RunId, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";
import * as TestConsole from "effect/testing/TestConsole";
import { CliError, Command } from "effect/cli";
import { vi } from "vite-plus/test";

import * as McpBridge from "../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import {
  latestRunError,
  launchModelSelection,
  readLatestMessages,
  readOutputSchema,
  resolveProject,
  threadCommand,
  type ThreadTools,
  launchTitle,
  titleFromMessage,
  waitForRun,
} from "./thread.ts";

vi.mock("../auth/EnvironmentAuth.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../auth/EnvironmentAuth.ts")>();
  return {
    ...actual,
    layerRuntime: Layer.mock(actual.EnvironmentAuth)({
      issueMcpClientSession: () =>
        Effect.map(DateTime.now, (expiresAt) => ({
          sessionId: AuthSessionId.make("test-session"),
          token: "synthetic-token",
          expiresAt,
        })),
      revokeSession: () => Effect.succeed(true),
    }),
  };
});

const threadId = ThreadId.make("thread-1");
const runId = RunId.make("run-1");

it.effect("list includes delegated threads across pages and still leaves out subagents", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-list-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("project-1");
    const item = (id: string) => ({
      threadId: id,
      projectId,
      title: id,
      createdBy: "user",
      creationSource: "web",
      status: "idle",
      latestRunId: null,
      providerInstanceId: "codex",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const root = item("root");
    const delegated = {
      ...item("delegated"),
      delegatedFrom: { environmentId: "env-1", threadId: "remote", title: "Remote" },
    };
    const subagent = { ...item("child"), parentThreadId: "root", relationshipToParent: "subagent" };
    using _session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
      Effect.succeed({
        call: (tool, args) => {
          if (tool === "t3_project_list")
            return Effect.succeed({
              structuredContent: {
                projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
                nextCursor: null,
              },
            });
          if (tool === "t3_thread_list") {
            const all = args.includeSubagents ? [root, subagent, delegated] : [root];
            const cursor = Number(args.cursor);
            return Effect.succeed({
              structuredContent: {
                projectId,
                currentThreadId: null,
                threads: all.slice(cursor, cursor + 2),
                nextCursor: cursor + 2 < all.length ? cursor + 2 : null,
                total: all.length,
              },
            });
          }
          return Effect.die(`unexpected ${tool} call`);
        },
      }),
    );
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--json",
      "--base-dir",
      baseDir,
    ]);
    const listed = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as Array<{
      threadId: string;
    }>;
    assert.deepStrictEqual(
      listed.map((entry) => entry.threadId),
      ["root", "delegated"],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("list --json lists every pull request linked to a thread, not the 5-entry preview", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-list-prs-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("project-1");
    const numbers = [1, 2, 3, 4, 5, 6, 7, 8];
    const entry = (number: number) => ({
      host: "github.com",
      repository: "acme/app",
      number,
      url: `https://github.com/acme/app/pull/${number}`,
      source: "agent",
      state: "open",
      watching: false,
      watchStartedAt: null,
    });
    // The server previews at most 5 open pull requests in thread results.
    const thread = {
      threadId: "thread-1",
      projectId,
      title: "Stack",
      createdBy: "user",
      creationSource: "web",
      status: "idle",
      latestRunId: null,
      providerInstanceId: "codex",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      pullRequests: numbers.slice(0, 5).map(entry),
      pullRequestCount: numbers.length,
      openPullRequestCount: numbers.length,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 0,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    using _session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
      Effect.succeed({
        call: (tool) => {
          if (tool === "t3_project_list")
            return Effect.succeed({
              structuredContent: {
                projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
                nextCursor: null,
              },
            });
          if (tool === "t3_thread_list")
            return Effect.succeed({
              structuredContent: {
                projectId,
                currentThreadId: null,
                threads: [thread],
                nextCursor: null,
                total: 1,
              },
            });
          if (tool === "list_thread_pull_requests")
            return Effect.succeed({
              structuredContent: {
                pullRequests: numbers.map((number) => ({
                  ...entry(number),
                  watching: number === 8,
                })),
                chains: [],
                nextCursor: null,
                total: numbers.length,
              },
            });
          return Effect.die(`unexpected ${tool} call`);
        },
      }),
    );
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--json",
      "--base-dir",
      baseDir,
    ]);
    const listed = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as Array<{
      pullRequests?: Array<{ number: number; watching: boolean; watchStartedAt?: string | null }>;
    }>;
    const prs = listed[0]?.pullRequests ?? [];
    assert.deepStrictEqual(
      prs.map((pr) => pr.number).toSorted((a, b) => a - b),
      numbers,
    );
    // Only the preview says when a watch started, so a watched one past it must not claim null.
    assert.isNull(prs.find((pr) => pr.number === 7)?.watchStartedAt);
    const watched = prs.find((pr) => pr.number === 8);
    assert.isTrue(watched?.watching);
    assert.notProperty(watched, "watchStartedAt");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("list shows that a thread is waiting for an answer, not only that it is running", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-list-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const projectId = ProjectId.make("project-1");
    const asking = {
      threadId: "asking",
      projectId,
      title: "Free disk space",
      createdBy: "user",
      creationSource: "mcp",
      status: "running",
      latestRunId: "run-1",
      providerInstanceId: "claudeAgent",
      model: "test",
      runtimeMode: "full-access",
      interactionMode: "default",
      linkedPullRequest: null,
      settled: false,
      settledAt: null,
      snoozed: false,
      snoozedUntil: null,
      parentThreadId: null,
      relationshipToParent: null,
      itemCount: 1,
      waitingForInput: true,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    using _session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
      Effect.succeed({
        call: (tool) => {
          if (tool === "t3_project_list")
            return Effect.succeed({
              structuredContent: {
                projects: [{ id: projectId, title: "Project", workspaceRoot: baseDir }],
                nextCursor: null,
              },
            });
          if (tool === "t3_thread_list")
            return Effect.succeed({
              structuredContent: {
                projectId,
                currentThreadId: null,
                threads: [asking],
                nextCursor: null,
                total: 1,
              },
            });
          if (tool === "t3_thread_read")
            return Effect.succeed({
              structuredContent: { thread: { ...asking, pendingRequestCount: 1 } },
            });
          return Effect.die(`unexpected ${tool} call`);
        },
      }),
    );
    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--project",
      projectId,
      "--base-dir",
      baseDir,
    ]);
    const line = String(
      (yield* TestConsole.logLines).find((entry) => String(entry).startsWith("asking")),
    );
    assert.match(line, /input|answer|question/i);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("send answers the question a thread waits on instead of queuing behind it", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-send-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<{ readonly tool: string; readonly args: unknown }> = [];
    let requestIds = ["request-1"];
    let questions: ReadonlyArray<Record<string, unknown>> = [];
    using _session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
      Effect.succeed({
        call: (tool, args) => {
          calls.push({ tool, args });
          if (tool === "t3_thread_send") {
            return Effect.succeed({
              structuredContent: {
                threadId,
                messageId: "message-1",
                runId,
                status: "queued",
                delivery: "queued",
              },
            });
          }
          if (tool !== "t3_pending_request") return Effect.die(`unexpected ${tool} call`);
          const action = (args as { readonly action: string }).action;
          return Effect.succeed({
            structuredContent:
              action === "list"
                ? { requestIds }
                : action === "read"
                  ? { requestId: "request-1", questions }
                  : { sequence: 7 },
          });
        },
      }),
    );
    const send = (message: string, ...flags: ReadonlyArray<string>) =>
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "send",
        threadId,
        message,
        "--base-dir",
        baseDir,
        ...flags,
      ]);
    const fixed = {
      id: "color",
      allowCustomAnswer: false,
      options: [
        { label: "Blue", value: "blue" },
        { label: '" blue "', value: " blue " },
      ],
    };
    const toppings = {
      id: "color",
      allowCustomAnswer: false,
      multiSelect: true,
      options: [
        { label: "Olives", value: "olives" },
        { label: "Basil", value: "basil" },
        { label: "Salt, pepper", value: "salt-pepper" },
      ],
    };
    for (const { question, message, answer } of [
      { question: { id: "color", options: [] }, message: " blue ", answer: " blue " },
      { question: fixed, message: "Blue", answer: "blue" },
      // Provider values that differ only in whitespace stay distinct.
      { question: fixed, message: " blue ", answer: " blue " },
      { question: { ...fixed, multiSelect: true }, message: "blue", answer: ["blue"] },
      {
        question: { ...fixed, multiSelect: true, allowCustomAnswer: true },
        message: "Blue",
        answer: ["blue"],
      },
      { question: toppings, message: "Olives, basil", answer: ["olives", "basil"] },
      { question: toppings, message: "Olives\nSalt, pepper\n", answer: ["olives", "salt-pepper"] },
      { question: toppings, message: "Salt, pepper", answer: ["salt-pepper"] },
    ]) {
      questions = [question];
      yield* send(message);
      assert.deepStrictEqual(calls.at(-1)?.args, {
        action: "respond",
        threadId,
        requestId: "request-1",
        answers: { color: answer },
      });
    }
    assert.strictEqual((yield* TestConsole.logLines).at(-1), "Answered.");

    const unanswered = `Thread ${threadId} is waiting on a question this message does not answer. Answer it in syy3code.`;
    for (const { pending, message, detail } of [
      {
        pending: [
          { id: "color", options: [] },
          { id: "size", options: [] },
        ],
        message: "blue",
        detail: `Thread ${threadId} is waiting on 2 questions. Answer them in syy3code.`,
      },
      { pending: [fixed], message: "red", detail: unanswered },
      { pending: [fixed], message: "blue ", detail: unanswered },
      { pending: [toppings], message: "Olives, ham", detail: unanswered },
    ]) {
      questions = pending;
      const error = yield* Effect.flip(send(message));
      assert.strictEqual(error.message, detail);
      assert.deepStrictEqual(calls.at(-1)?.args, {
        action: "read",
        threadId,
        requestId: "request-1",
      });
    }

    const schemaPath = path.join(baseDir, "schema.json");
    yield* fs.writeFileString(schemaPath, '{"type":"object"}');
    questions = [fixed];
    calls.length = 0;
    const schemaError = yield* Effect.flip(send("Blue", "--output-schema", schemaPath));
    assert.strictEqual(
      schemaError.message,
      `Thread ${threadId} is waiting on a question, and an answer cannot carry --output-schema. Send the answer without it.`,
    );
    assert.deepStrictEqual(calls, [
      { tool: "t3_pending_request", args: { action: "list", threadId } },
    ]);

    // An answer would continue the session --fresh asks to leave.
    questions = [{ id: "color", options: [] }];
    const refused = yield* Effect.flip(send("blue", "--fresh"));
    assert.match(refused.message, /waiting on a question.*--fresh/);
    assert.deepStrictEqual(calls.at(-1)?.args, { action: "list", threadId });

    requestIds = [];
    yield* send("Start over", "--fresh");
    assert.deepStrictEqual(calls.at(-1), {
      tool: "t3_thread_send",
      args: { threadId, message: "Start over", mode: "queue", freshContext: true },
    });
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect(
  "start resolves home-relative project paths while preserving ids and relative paths",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs
        .makeTempDirectoryScoped({ prefix: "t3-thread-project-path-" })
        .pipe(Effect.flatMap((directory) => fs.realPath(directory)));
      const home = path.join(root, "home");
      const homeId = ProjectId.make("00000000-0000-4000-8000-000000000001");
      const cwd = path.join(root, "current");
      const workspaceRoot = path.join(home, "My Project");
      const nestedRoot = path.join(workspaceRoot, "nested");
      const baseDir = path.join(root, "state");
      yield* fs.makeDirectory(nestedRoot, { recursive: true });
      yield* fs.makeDirectory(cwd);
      const projects = [
        { id: ProjectId.make("current-project"), title: "Current", workspaceRoot: cwd },
        { id: homeId, title: "Home", workspaceRoot: home },
        { id: ProjectId.make("intended-project"), title: "Intended", workspaceRoot },
        { id: ProjectId.make("nested-project"), title: "Nested", workspaceRoot: nestedRoot },
        { id: ProjectId.make("~/literal-id"), title: "Exact id", workspaceRoot: cwd },
      ];
      yield* persistServerRuntimeState({
        path: path.join(baseDir, "userdata", "server-runtime.json"),
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3_773,
        }),
      });
      using _session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
        Effect.succeed({
          call: (tool, args) => {
            switch (tool) {
              case "t3_project_list":
                return Effect.succeed({ structuredContent: { projects, nextCursor: null } });
              case "t3_thread_launch":
                return Effect.succeed({
                  structuredContent: { threadId, projectId: args.projectId, runId: null },
                });
              default:
                return Effect.die(`unexpected ${tool} call`);
            }
          },
        }),
      );

      for (const [identifier, expectedProjectId] of [
        ["intended-project", "intended-project"],
        [`${homeId}\r`, homeId],
        ["~/literal-id", "~/literal-id"],
        [workspaceRoot, "intended-project"],
        [path.relative(cwd, workspaceRoot), "intended-project"],
        [".", "current-project"],
        ["~/My Project", "intended-project"],
        ["~", homeId],
        ["~/My Project/nested", "nested-project"],
        ["~/My Project/missing", "intended-project"],
      ] as const) {
        yield* Command.runWith(threadCommand, { version: "0.0.0" })([
          "start",
          identifier,
          "Inspect this project",
          "--json",
          "--base-dir",
          baseDir,
        ]).pipe(
          Effect.provideService(HostProcess.HomeDirectory, home),
          Effect.provideService(HostProcess.WorkingDirectory, cwd),
        );
        assert.strictEqual(
          (yield* TestConsole.logLines).at(-1),
          JSON.stringify({ threadId, projectId: expectedProjectId, runId: null }),
          identifier,
        );
      }

      const unknownIdError = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
        "start",
        "00000000-0000-4000-8000-000000000000",
        "Inspect this project",
        "--json",
        "--base-dir",
        baseDir,
      ]).pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
        Effect.flip,
      );
      assert.strictEqual(unknownIdError._tag, "ThreadProjectNotFoundError");
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
        ),
      ),
    ),
);

it.effect.each([
  { args: ["list", "--project", ""] },
  { args: ["list", "--project", "  "] },
  { args: ["start", "", "Inspect this project"] },
])("rejects a blank project before contacting the server: $args", ({ args }) =>
  Effect.gen(function* () {
    using session = vi
      .spyOn(McpBridge, "mcpToolSession")
      .mockReturnValue(Effect.die("no session should open"));
    const error = yield* Command.runWith(threadCommand, { version: "0.0.0" })(args).pipe(
      Effect.flip,
    );
    assert.strictEqual(error._tag, "ShowHelp");
    assert.strictEqual(session.mock.calls.length, 0);
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
      ),
    ),
  ),
);

it.effect("does not sign in to whatever took over a dead server's port", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-dead-server-" });
    const state = yield* makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", devUrl: undefined },
      port: 3_773,
    });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      // Above Linux's PID ceiling, as in pair.test.ts: no process can hold it.
      state: { ...state, pid: 4_194_305 },
    });
    using session = vi
      .spyOn(McpBridge, "mcpToolSession")
      .mockReturnValue(Effect.die("no session should open"));

    const error = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "list",
      "--base-dir",
      baseDir,
    ]).pipe(Effect.flip);

    assert.strictEqual(error._tag, "ThreadServerNotRunningError");
    assert.strictEqual(session.mock.calls.length, 0);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

/** Answers each tool call with the next scripted response for that tool. */
const scriptedTools = (script: Record<string, Array<unknown>>) => {
  const calls: Array<{ readonly tool: string; readonly args: unknown }> = [];
  const call = ((tool: string, args: unknown) => {
    calls.push({ tool, args });
    const next = script[tool]?.shift();
    return next === undefined ? Effect.die(`unscripted ${tool} call`) : Effect.succeed(next);
  }) as ThreadTools["call"];
  return { tools: { call } satisfies ThreadTools, calls };
};

it.effect("--wait follows the sent run to its continuation's terminal status", () =>
  Effect.gen(function* () {
    const continuation = RunId.make("run-2");
    const { tools, calls } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "running", timedOut: true },
        { threadId, runId: continuation, status: "failed", timedOut: false },
      ],
      t3_thread_read: [{ thread: { pendingRequestCount: 0 } }],
    });

    const outcome = yield* waitForRun(tools, threadId, runId);

    assert.deepStrictEqual(outcome, { type: "ended", runId: continuation, status: "failed" });
    assert.deepStrictEqual(
      calls.filter((entry) => entry.tool === "t3_thread_wait").map((entry) => entry.args),
      [
        { threadId, runId, timeoutMs: 15_000 },
        { threadId, runId, timeoutMs: 15_000 },
      ],
    );
  }),
);

/** The reads that ask whether a run after `runId` holds a message someone sent. */
const laterRunReads = (
  laterRun: RunId,
  items: ReadonlyArray<{ readonly runId: RunId; readonly type: string }>,
) => [
  {
    recentRuns: [
      { runId, ordinal: 1 },
      { runId: laterRun, ordinal: 2 },
    ],
  },
  { thread: {}, items, nextPosition: null, hasMore: false },
];

it.effect("--wait lasts until background work the agent waits on wakes it and that run ends", () =>
  Effect.gen(function* () {
    const wakeRun = RunId.make("run-2");
    const { tools, calls } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "completed", timedOut: false },
        {
          threadId,
          runId,
          status: "completed",
          timedOut: false,
          resultRun: { runId: wakeRun, status: "completed" },
          // The wake run submits the result the first run owes, which the server stores there.
          output: { head: "abc" },
        },
      ],
      // The wake run starts from a notification, which the messages view leaves out.
      t3_thread_read: laterRunReads(wakeRun, []),
    });

    const outcome = yield* waitForRun(tools, threadId, runId, true);

    assert.deepStrictEqual(
      calls.filter((entry) => entry.tool === "t3_thread_wait").map((entry) => entry.args),
      [
        { threadId, runId, timeoutMs: 15_000 },
        { threadId, runId, timeoutMs: 15_000, untilDelegatedWorkSettled: true },
      ],
    );
    assert.deepStrictEqual(outcome, {
      type: "ended",
      runId: wakeRun,
      status: "completed",
      output: { head: "abc" },
    });
  }),
);

it.effect(
  "--wait waits out the moment between background work ending and its wake run starting",
  () =>
    Effect.gen(function* () {
      const wakeRun = RunId.make("run-2");
      const ownOnly = { recentRuns: [{ runId, ordinal: 1, status: "completed" }] };
      const withWake = (status: string) => [
        {
          recentRuns: [
            { runId, ordinal: 1, status: "completed" },
            { runId: wakeRun, ordinal: 2, status },
          ],
        },
        { thread: {}, items: [], nextPosition: null, hasMore: false },
      ];
      const { tools } = scriptedTools({
        t3_thread_wait: [
          { threadId, runId, status: "completed", timedOut: false },
          { threadId, runId, status: "completed", timedOut: true },
          // The work ended, and the run it wakes is not recorded yet.
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            resultRun: { runId, status: "completed" },
          },
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            resultRun: { runId: wakeRun, status: "completed" },
          },
        ],
        t3_thread_read: [
          ownOnly,
          { thread: { pendingRequestCount: 0 } },
          ownOnly,
          ...withWake("running"),
          ...withWake("completed"),
        ],
      });

      const fiber = yield* Effect.forkChild(waitForRun(tools, threadId, runId, true));
      yield* TestClock.adjust("500 millis");

      assert.deepStrictEqual(yield* Fiber.join(fiber), {
        type: "ended",
        runId: wakeRun,
        status: "completed",
      });
    }),
);

it.effect(
  "--wait keeps its own run's result when another client's later run settles the thread",
  () =>
    Effect.gen(function* () {
      const sentRun = RunId.make("run-2");
      const { tools } = scriptedTools({
        t3_thread_wait: [
          { threadId, runId, status: "completed", timedOut: false },
          {
            threadId,
            runId,
            status: "completed",
            timedOut: false,
            resultRun: { runId: sentRun, status: "failed" },
            output: { head: "abc" },
          },
        ],
        t3_thread_read: laterRunReads(sentRun, [{ runId: sentRun, type: "user_message" }]),
      });

      assert.deepStrictEqual(yield* waitForRun(tools, threadId, runId, true), {
        type: "ended",
        runId,
        status: "completed",
        output: { head: "abc" },
      });
    }),
);

it.effect("--wait stops when the thread waits for an answer instead of polling forever", () =>
  Effect.gen(function* () {
    const { tools } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "queued", timedOut: true },
        { threadId, runId, status: "queued", timedOut: true },
      ],
      t3_thread_read: [{ thread: { pendingRequestCount: 1 } }],
    });

    assert.deepStrictEqual(yield* waitForRun(tools, threadId, runId), { type: "needs_input" });
  }),
);

it.effect("--wait reports its run's result when a later run is the one waiting", () =>
  Effect.gen(function* () {
    const { tools } = scriptedTools({
      t3_thread_wait: [
        { threadId, runId, status: "running", timedOut: true },
        { threadId, runId, status: "completed", timedOut: false },
      ],
      t3_thread_read: [{ thread: { pendingRequestCount: 1 } }],
    });

    assert.deepStrictEqual(yield* waitForRun(tools, threadId, runId), {
      type: "ended",
      runId,
      status: "completed",
    });
  }),
);

it.effect("start sends each --option as a typed model option", () =>
  Effect.gen(function* () {
    const selection = yield* launchModelSelection({
      provider: Option.some("codex"),
      model: Option.some("gpt-6.1-sol"),
      option: ["reasoningEffort=high", " fastMode = false ", "note=a=b"],
    });

    assert.deepStrictEqual(selection, {
      instanceId: "codex",
      model: "gpt-6.1-sol",
      options: [
        { id: "reasoningEffort", value: "high" },
        { id: "fastMode", value: false },
        { id: "note", value: "a=b" },
      ],
    });
  }),
);

it.effect("start rejects a repeated --option before reaching the server", () =>
  Effect.gen(function* () {
    const error = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "start",
      ".",
      "hi",
      "--provider",
      "codex",
      "--model",
      "gpt-6.1-sol",
      "--option",
      "reasoningEffort=high",
      "--option",
      "reasoningEffort=low",
    ]).pipe(Effect.flip);

    assert.strictEqual(error.message, "--option reasoningEffort is given more than once.");
  }).pipe(
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, TestConsole.layer),
    ),
  ),
);

it.effect("--output-schema reads a ~/ path from the home directory", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-schema-" });
    yield* fs.writeFileString(path.join(home, "schema.json"), '{"type":"object"}');

    const output = yield* readOutputSchema(Option.some("~/schema.json")).pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
    );

    assert.deepStrictEqual(output, { outputSchema: { type: "object" } });
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("settle and unsettle organize the named thread and report its new state", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-settle-" });
    yield* persistServerRuntimeState({
      path: path.join(baseDir, "userdata", "server-runtime.json"),
      state: yield* makePersistedServerRuntimeState({
        config: { host: "127.0.0.1", devUrl: undefined },
        port: 3_773,
      }),
    });
    const calls: Array<unknown> = [];
    const run = Command.runWith(threadCommand, { version: "0.0.0" });
    using _session = vi.spyOn(McpBridge, "mcpToolSession").mockReturnValue(
      Effect.succeed({
        call: (tool, args) => {
          if (tool !== "t3_thread_organize") return Effect.die(`unexpected ${tool} call`);
          calls.push(args);
          return Effect.succeed({ structuredContent: { sequence: calls.length } });
        },
      }),
    );
    yield* run(["settle", threadId, "--base-dir", baseDir]);
    yield* run(["unsettle", threadId, "--json", "--base-dir", baseDir]);
    assert.deepStrictEqual(calls, [
      { threadId, action: "settle" },
      { threadId, action: "unsettle" },
    ]);
    assert.deepStrictEqual((yield* TestConsole.logLines).slice(-2), [
      "Settled.",
      JSON.stringify({ threadId, settled: false }),
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("show counts the replacement reply even when a withdrawn draft sorts last", () =>
  Effect.gen(function* () {
    const message = { type: "assistant_message", status: "completed", text: "" };
    const items = [
      { ...message, position: 0 },
      { ...message, position: 1, status: "cancelled", text: "Partial" },
      { ...message, position: 2, text: "Recovered" },
      { ...message, position: 3, status: "cancelled" },
    ];
    const { tools } = scriptedTools({
      t3_thread_read: [{ thread: { itemCount: items.length } }, { items, hasMore: false }],
    });
    const { messages } = yield* readLatestMessages(tools, threadId, 3);
    assert.deepStrictEqual(
      messages.map((item) => item.text),
      ["", "Partial", "Recovered"],
    );
  }),
);

/** Serves t3_thread_read pages the way the server does: positions count every item, and a cursorless read is the newest page. */
const timelineTools = (types: ReadonlyArray<string>) => {
  const items = types.map((type, position) => ({ position, itemId: `item-${position}`, type }));
  const served: Array<number> = [];
  const call = ((_tool: string, input: unknown) => {
    const args = input as { readonly afterPosition?: number; readonly limit: number };
    const isMessage = (item: (typeof items)[number]) =>
      ["user_message", "assistant_message", "proposed_plan"].includes(item.type);
    if (args.afterPosition === undefined) {
      const page = items.filter(isMessage).slice(-args.limit);
      served.push(page.length);
      return Effect.succeed({
        thread: { itemCount: items.length },
        items: page,
        nextPosition: null,
        hasMore: false,
      });
    }
    // Scanning one match past the page keeps reads of huge fixtures linear.
    const matching: typeof items = [];
    for (let position = args.afterPosition + 1; position < items.length; position++) {
      const item = items[position]!;
      if (isMessage(item)) {
        matching.push(item);
        if (matching.length > args.limit) break;
      }
    }
    const page = matching.slice(0, args.limit);
    served.push(page.length);
    return Effect.succeed({
      thread: { itemCount: items.length },
      items: page,
      nextPosition: page.at(-1)?.position ?? null,
      hasMore: matching.length > page.length,
    });
  }) as ThreadTools["call"];
  const latest = (count: number) =>
    items
      .filter((item) => item.type === "user_message" || item.type === "assistant_message")
      .slice(-count)
      .map((item) => item.itemId);
  return { tools: { call } satisfies ThreadTools, served, latest };
};

const tail = (tools: number) => [...Array<string>(tools).fill("tool_call"), "assistant_message"];

it.effect("show retains pull request metadata when reading a later message window", () =>
  Effect.gen(function* () {
    const link = {
      host: "github.com",
      repository: "owner/repo",
      number: 1,
      url: "https://github.com/owner/repo/pull/1",
      source: "manual",
      state: "open",
      watching: false,
      watchStartedAt: null,
    } as const;
    const call = ((_tool: string, input: unknown) => {
      const args = input as { afterPosition?: number; limit: number };
      const first = args.afterPosition === undefined && args.limit === 1;
      return Effect.succeed({
        thread: {
          itemCount: 200,
          status: first ? "running" : "completed",
          pullRequestCount: 1,
          ...(first ? { pullRequests: [link], openPullRequestCount: 1 } : {}),
        },
        items: first ? [] : [{ position: 199, itemId: "message", type: "assistant_message" }],
        nextPosition: 199,
        hasMore: false,
      });
    }) as ThreadTools["call"];
    const { thread } = yield* readLatestMessages({ call }, threadId, 1);
    assert.strictEqual(thread.status, "completed");
    assert.deepStrictEqual(thread.pullRequests, [link]);
    assert.strictEqual(thread.openPullRequestCount, 1);
  }),
);

it.effect("show reads the end of a long thread, not its whole history", () =>
  Effect.gen(function* () {
    const { tools, served, latest } = timelineTools([
      ...Array.from({ length: 1000 }, (_, index) =>
        index % 2 === 0 ? "user_message" : "assistant_message",
      ),
      ...Array.from({ length: 10 }, () => tail(30)).flat(),
      "proposed_plan",
    ]);

    const { messages } = yield* readLatestMessages(tools, threadId, 10);

    assert.deepStrictEqual(
      messages.map((item) => item.itemId),
      latest(10),
    );
    assert.isBelow(
      served.reduce((sum, count) => sum + count, 0),
      100,
    );
  }),
);

it.effect("show widens back to the first item when the thread has fewer messages", () =>
  Effect.gen(function* () {
    const { tools, latest } = timelineTools([
      "user_message",
      ...Array.from({ length: 4 }, () => tail(150)).flat(),
    ]);

    const { messages } = yield* readLatestMessages(tools, threadId, 10);

    assert.deepStrictEqual(
      messages.map((item) => item.itemId),
      latest(10),
    );
    assert.lengthOf(messages, 5);
  }),
);

it.effect("show returns a --messages count larger than one call can spread", () =>
  Effect.gen(function* () {
    const { tools, latest } = timelineTools(Array<string>(200_000).fill("assistant_message"));

    const { messages } = yield* readLatestMessages(tools, threadId, 200_000);

    assert.deepStrictEqual(
      messages.map((item) => item.itemId),
      latest(200_000),
    );
  }),
);

it.effect("show rejects a negative --messages before reaching the server", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-show-messages-" });
    const show = (messages: string) =>
      Command.runWith(threadCommand, { version: "0.0.0" })([
        "show",
        threadId,
        "--messages",
        messages,
        "--base-dir",
        baseDir,
      ]).pipe(Effect.flip);

    const error = yield* show("-1");
    if (!CliError.isCliError(error) || error._tag !== "ShowHelp") {
      assert.fail(`Expected ShowHelp, got ${String(error)}`);
    }
    const flagError = error.errors[0];
    if (flagError?._tag !== "InvalidValue") {
      assert.fail(`Expected InvalidValue, got ${String(flagError?._tag)}`);
    }
    assert.strictEqual(flagError.option, "messages");
    assert.strictEqual(flagError.value, "-1");
    // Zero is valid: it shows the thread's state with no messages.
    assert.strictEqual((yield* show("0"))._tag, "ThreadServerNotRunningError");
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
      ),
    ),
  ),
);

it.effect("show gives the latest run's last error only when that run did not complete", () =>
  Effect.gen(function* () {
    const page = {
      thread: {},
      items: [
        { itemId: "item-0", runId: RunId.make("run-0"), type: "error", text: "earlier run" },
        { itemId: "item-1", runId, type: "error", text: "first try" },
        { itemId: "item-2", runId, type: "error", text: "Usage limit reached" },
      ],
      nextPosition: null,
      hasMore: false,
    };
    const { tools, calls } = scriptedTools({ t3_thread_read: [page] });

    assert.strictEqual(
      yield* latestRunError(tools, { threadId, status: "failed", latestRunId: runId }),
      "Usage limit reached",
    );
    assert.deepInclude(calls[0]?.args, { view: "activity" });
    for (const status of ["completed", "running", "queued", "idle"] as const) {
      assert.isNull(yield* latestRunError(tools, { threadId, status, latestRunId: runId }), status);
    }
    assert.lengthOf(calls, 1);
  }),
);

it.each([
  ["CR", "\r"],
  ["Unicode line separator", "\u2028"],
  ["Unicode paragraph separator", "\u2029"],
])("uses only the first line of a message with %s line endings", (_name, newline) => {
  assert.strictEqual(titleFromMessage(`Review merge${newline}Check changelog`), "Review merge");
});

it("titles from a long first line without splitting an emoji", () => {
  const title = titleFromMessage(`${"a".repeat(78)}😀 and the rest of a long first line`);
  assert.strictEqual(title, `${"a".repeat(78)}…`);
});

it.each([
  ["an accented letter", "e\u0301"],
  ["a Myanmar vowel sign", "\u1000\u102b"],
  ["a flag", "🇺🇸"],
  ["a joined emoji", "👨‍👩‍👧"],
])("titles from a long first line without cutting through %s", (_name, cluster) => {
  const kept = "a".repeat(80 - cluster.length);
  const title = titleFromMessage(`${kept}${cluster} and the rest of a long first line`);
  assert.strictEqual(title, `${kept}…`);
});

const git = Effect.fn("test.git")(function* (cwd: string, args: ReadonlyArray<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const exitCode = yield* spawner.exitCode(ChildProcess.make("git", args, { cwd }));
  assert.strictEqual(Number(exitCode), 0, `git ${args.join(" ")}`);
});

const commitAll = (cwd: string) =>
  Effect.andThen(
    git(cwd, ["add", "."]),
    git(cwd, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      "commit",
      "--quiet",
      "-m",
      "initial",
    ]),
  );

it.live("resolves a path inside a git worktree of the project's repository to that project", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-worktree-" });
    const repo = path.join(root, "sample");
    const worktree = path.join(root, "worktrees", "sample", "t3-8ff64c24");
    const feature = path.join(root, "wt", "feature");
    const featureWorktree = path.join(root, "worktrees", "feature", "t3-1a2b3c4d");
    yield* fileSystem.makeDirectory(path.join(repo, "pkg"), { recursive: true });
    yield* fileSystem.writeFileString(path.join(repo, "pkg", "index.ts"), "export {};\n");
    yield* git(repo, ["init", "--quiet", "-b", "main"]);
    yield* commitAll(repo);
    yield* git(repo, ["worktree", "add", "--quiet", "-b", "t3/8ff64c24", worktree]);
    yield* git(repo, ["worktree", "add", "--quiet", "-b", "feature", feature]);
    yield* git(feature, ["worktree", "add", "--quiet", "-b", "t3/1a2b3c4d", featureWorktree]);

    const project = (id: string, workspaceRoot: string) => ({
      id: ProjectId.make(id),
      title: path.basename(workspaceRoot),
      workspaceRoot,
    });
    const sample = project("project-sample", repo);
    const featureProject = project("project-feature", feature);
    const resolveFrom = (
      projects: ReadonlyArray<ReturnType<typeof project>>,
      workingDirectory: string,
      identifier = ".",
    ) =>
      resolveProject(
        scriptedTools({ t3_project_list: [{ projects, nextCursor: null }] }).tools,
        identifier,
      ).pipe(Effect.provideService(HostProcess.WorkingDirectory, workingDirectory));

    assert.deepStrictEqual(yield* resolveFrom([sample], worktree), sample);
    assert.deepStrictEqual(yield* resolveFrom([sample], path.join(worktree, "pkg")), sample);
    assert.deepStrictEqual(yield* resolveFrom([sample], worktree, "pkg/index.ts"), sample);
    assert.deepStrictEqual(yield* resolveFrom([featureProject], featureWorktree), featureProject);
    const ambiguous = yield* Effect.flip(resolveFrom([sample, featureProject], featureWorktree));
    assert.strictEqual(ambiguous._tag, "ThreadUsageError");
    assert.include(ambiguous.message, "sample (project-sample)");
    assert.include(ambiguous.message, "feature (project-feature)");

    // A moved checkout stays listed as prunable, even once its old path exists again.
    yield* fileSystem.rename(feature, path.join(root, "moved-feature"));
    yield* fileSystem.makeDirectory(feature);
    assert.deepStrictEqual(yield* resolveFrom([sample, featureProject], featureWorktree), sample);

    // An inherited relative GIT_DIR resolves against Git's cwd, where no repository is.
    vi.stubEnv("GIT_DIR", ".git");
    yield* Effect.addFinalizer(() => Effect.sync(() => vi.unstubAllEnvs()));
    assert.deepStrictEqual(yield* resolveFrom([sample], path.join(worktree, "pkg")), sample);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("resolves a path inside a tracked folder without overriding registered projects", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-tracked-" });
    const primary = path.join(root, "primary");
    const external = path.join(root, "shared");
    const cwd = path.join(external, "src");
    const unrelated = path.join(root, "shared-copy");
    yield* fileSystem.makeDirectory(primary);
    yield* fileSystem.makeDirectory(cwd, { recursive: true });
    yield* fileSystem.makeDirectory(unrelated);

    const first = {
      id: ProjectId.make("primary-project"),
      title: "Primary project",
      workspaceRoot: primary,
      trackedFolders: [{ path: external, name: "Shared" }],
    };
    const other = {
      ...first,
      id: ProjectId.make("other-project"),
      title: "Other project",
      workspaceRoot: unrelated,
    };
    const registered = {
      id: ProjectId.make("shared-project"),
      title: "Shared project",
      workspaceRoot: external,
    };
    const resolve = (projects: ReadonlyArray<typeof first | typeof registered>, identifier = ".") =>
      resolveProject(
        scriptedTools({ t3_project_list: [{ projects, nextCursor: null }] }).tools,
        identifier,
      ).pipe(
        Effect.map((project) => project.id),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
      );

    assert.strictEqual(yield* resolve([first]), first.id);
    assert.strictEqual(yield* resolve([first], "not-created.ts"), first.id);
    const notFound = yield* Effect.flip(resolve([first], unrelated));
    assert.strictEqual(notFound._tag, "ThreadProjectNotFoundError");

    const ambiguous = yield* Effect.flip(resolve([first, other]));
    assert.strictEqual(ambiguous._tag, "ThreadUsageError");
    assert.include(ambiguous.message, "Primary project (primary-project)");
    assert.include(ambiguous.message, "Other project (other-project)");

    const nested = { ...other, trackedFolders: [{ path: cwd, name: "Nested" }] };
    assert.strictEqual(yield* resolve([first, nested]), other.id);
    assert.strictEqual(yield* resolve([first, other, registered]), registered.id);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("resolves a file that does not exist yet through a linked folder to its project", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-linked-" });
    const cwd = path.join(root, "current");
    const models = path.join(root, "intended", "models");
    const outside = path.join(root, "outside");
    yield* fileSystem.makeDirectory(cwd);
    yield* fileSystem.makeDirectory(models, { recursive: true });
    yield* fileSystem.makeDirectory(outside);
    yield* fileSystem.symlink(models, path.join(cwd, "models"));
    yield* fileSystem.symlink(outside, path.join(cwd, "outside"));
    const projects = [
      { id: ProjectId.make("current-project"), title: "Current", workspaceRoot: cwd },
      {
        id: ProjectId.make("intended-project"),
        title: "Intended",
        workspaceRoot: path.join(root, "intended"),
      },
    ];
    const resolve = (identifier: string) =>
      resolveProject(
        scriptedTools({ t3_project_list: [{ projects, nextCursor: null }] }).tools,
        identifier,
      ).pipe(
        Effect.map((project) => project.id),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
      );

    assert.strictEqual(yield* resolve("new.ts"), "current-project");
    assert.strictEqual(yield* resolve("models/new.ts"), "intended-project");
    const error = yield* Effect.flip(resolve("outside/new.ts"));
    assert.strictEqual(error._tag, "ThreadProjectNotFoundError");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("does not pick between linked registrations of one folder by their order", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fileSystem
      .makeTempDirectoryScoped({ prefix: "t3-thread-aliases-" })
      .pipe(Effect.flatMap((directory) => fileSystem.realPath(directory)));
    const physicalRoot = path.join(root, "physical");
    const cwd = path.join(root, "current");
    yield* fileSystem.makeDirectory(path.join(physicalRoot, "models"), { recursive: true });
    yield* fileSystem.makeDirectory(cwd);
    const link = (name: string) =>
      fileSystem.symlink(physicalRoot, path.join(root, name)).pipe(
        Effect.as({
          id: ProjectId.make(name),
          title: name,
          workspaceRoot: path.join(root, name),
        }),
      );
    const alias = yield* link("alias");
    const other = yield* link("other");
    const physical = {
      id: ProjectId.make("physical"),
      title: "Physical",
      workspaceRoot: physicalRoot,
    };
    yield* fileSystem.symlink(path.join(physicalRoot, "models"), path.join(cwd, "models"));
    const resolve = (projects: ReadonlyArray<typeof alias>, identifier: string) =>
      resolveProject(
        scriptedTools({ t3_project_list: [{ projects, nextCursor: null }] }).tools,
        identifier,
      ).pipe(
        Effect.map((project) => project.id),
        Effect.provideService(HostProcess.WorkingDirectory, cwd),
      );

    for (const identifier of ["models", "models/new.ts"]) {
      assert.strictEqual(yield* resolve([alias, physical], identifier), physical.id);
      const ambiguous = yield* Effect.flip(resolve([alias, other], identifier));
      assert.strictEqual(ambiguous._tag, "ThreadUsageError");
      assert.include(ambiguous.message, "alias (alias), other (other)");
    }
    assert.strictEqual(
      yield* resolve([other, alias], path.join(alias.workspaceRoot, "models")),
      alias.id,
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("start lets a /compact launch be retitled unless --title chose it", () => {
  assert.deepStrictEqual(launchTitle(Option.none(), "/compact"), {
    title: "/compact",
    generateTitle: true,
  });
  assert.deepStrictEqual(launchTitle(Option.some("/compact"), "/compact"), {
    title: "/compact",
    generateTitle: false,
  });
  assert.deepStrictEqual(launchTitle(Option.none(), "Fix the build"), {
    title: "Fix the build",
    generateTitle: false,
  });
});
