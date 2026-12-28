// @effect-diagnostics nodeBuiltinImport:off - The preview reads databases without leaving files beside them.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import { APP_NAME, UPSTREAM_HOME_DIR_NAME } from "@t3tools/shared/appIdentity";
import { isOwnedByLiveServer, sqliteFileUri } from "@t3tools/shared/databaseCopy";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import { Argument, Command, Flag, GlobalFlag, Prompt } from "effect/cli";

import { BOOT_SERVICE_UNIT_FILE } from "../cloud/bootService.ts";
import { outsideServiceUpdate, refuseDuringServiceUpdate } from "../cloud/serviceUpdateGuard.ts";
import * as ServerConfig from "../config.ts";
import type {
  HistoryImportPlan,
  HistoryImportResult,
  SkippedThread,
  SkipReason,
} from "../historyImport/HistoryImport.ts";
import { expandHomePath } from "../os-jank.ts";
import { formatDatabaseBytes } from "../persistence/DatabaseMaintenance.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { clearPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import { makeProjectCliRuntimeLayer } from "./project.ts";

export class HistoryImportServerRunningError extends Schema.TaggedError<HistoryImportServerRunningError>()(
  "HistoryImportServerRunningError",
  { stateDir: Schema.String, platform: Schema.String },
) {
  override get message(): string {
    const service =
      this.platform === "linux"
        ? ` The background service stops with \`systemctl --user stop ${BOOT_SERVICE_UNIT_FILE}\`.`
        : "";
    return `A ${APP_NAME} server is using ${this.stateDir}, and it would not notice threads added beside it. Nothing was changed. Quit the app or stop that server, then run this command again.${service} To only see what would be imported, pass --dry-run.`;
  }
}

const count = (value: number, noun: string) =>
  `${value.toLocaleString("en-US")} ${noun}${value === 1 ? "" : "s"}`;

/** How many threads each reason left out, then what the user can act on. */
const describeSkipped = (
  skipped: ReadonlyArray<SkippedThread>,
  reasons: Readonly<Record<SkipReason, string>>,
) => {
  if (skipped.length === 0) return [];
  const counts = Map.groupBy(skipped, (thread) => thread.reason);
  const folders = new Set((counts.get("missingFolder") ?? []).map((thread) => thread.detail));
  return [
    `Skipped ${count(skipped.length, "thread")}:`,
    ...Array.from(counts, ([reason, threads]) => `  ${threads.length} ${reasons[reason]}`),
    ...Array.from(folders, (folder) => `  No project folder: ${folder}`),
    ...Array.from(
      new Set((counts.get("noProject") ?? []).map((thread) => thread.detail)),
      (detail) => `  ${detail}`,
    ),
    ...(counts.get("unreadable") ?? []).map(
      (thread) => `  Could not read "${thread.title}" (${thread.threadId}): ${thread.detail}`,
    ),
  ];
};

const missingAttachments = (missing: number) =>
  missing === 0
    ? []
    : [
        `${count(missing, "attachment")} could not be found or read. The messages come over without ${missing === 1 ? "it" : "them"}.`,
      ];

const describePlan = (plan: HistoryImportPlan, reasons: Readonly<Record<SkipReason, string>>) =>
  [
    `To import: ${count(plan.threads.length, "thread")}, ${count(plan.messageCount, "message")}, ${count(plan.attachmentCount, "attachment")} (${formatDatabaseBytes(plan.attachmentBytes)})`,
    ...plan.newProjects.map((root) => `  Adds the project ${root}`),
    ...missingAttachments(plan.missingAttachmentCount),
    ...describeSkipped(plan.skipped, reasons),
  ].join("\n");

const describeResult = (
  result: HistoryImportResult,
  reasons: Readonly<Record<SkipReason, string>>,
) =>
  [
    `Imported ${count(result.importedThreadCount, "thread")}, ${count(result.importedMessageCount, "message")}, ${count(result.copiedAttachmentCount, "attachment")}.`,
    ...result.createdProjects.map((root) => `  Added the project ${root}`),
    ...missingAttachments(result.missingAttachmentCount),
    ...describeSkipped(result.skipped, reasons),
  ].join("\n");

const isInteractive = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

const PROGRESS_INTERVAL = 100;

/** The current data, opened so that nothing can write it. Its older file stands in for a new one. */
const currentDatabase = Effect.fn("importHistory.currentDatabase")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { DATABASE_NAMES } = yield* Effect.promise(
    () => import("../historyImport/HistorySource.ts"),
  );
  for (const name of DATABASE_NAMES) {
    const filename = path.join(stateDir, name);
    if (!(yield* fs.exists(filename))) continue;
    const database = yield* fs.realPath(filename);
    const hasLog = [filename, database].some(
      (file) => (NodeFS.statSync(`${file}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0,
    );
    // Even a read-only connection leaves a log and its index beside a database that has neither.
    const settled = !hasLog && !isOwnedByLiveServer(stateDir);
    return NodeSqliteClient.layer({
      filename: settled ? sqliteFileUri(database, { immutable: "1" }) : filename,
      readonly: true,
    });
  }
  return NodeSqliteClient.layer({ filename: ":memory:" });
});

export const importHistoryCommand = Command.make("import-history", {
  ...projectLocationFlags,
  source: Argument.String("source").pipe(
    Argument.withDescription(
      "A T3 Code home folder, or a database file. Without it, the command looks for T3 Code on this computer and for databases the app set aside.",
    ),
    Argument.optional,
  ),
  project: Flag.String("project").pipe(
    Flag.withDescription("Import only the threads of the project at this folder. Repeat for more."),
    Flag.atLeast(0),
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Show what would be imported and change nothing."),
    Flag.withDefault(false),
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withDescription("Import without asking first."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    `Add the conversations and attachments of a T3 Code database to ${APP_NAME}. The source is only read, and threads that are already here are left as they are.`,
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const logLevel = yield* GlobalFlag.LogLevel;
      const config = yield* resolveCliAuthConfig(flags, logLevel, {
        quietLogs: true,
        leaveDirectories: true,
      });
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const { stateDir, serverRuntimeStatePath } = config;
      const resolve = (input: string) => Effect.map(expandHomePath(input), path.resolve);
      const serverRunning = new HistoryImportServerRunningError({ stateDir, platform });

      const { listHistorySources, openHistorySource, resolveHistorySource } = yield* Effect.promise(
        () => import("../historyImport/HistorySource.ts"),
      );
      const { planHistoryImport, runHistoryImport, SKIP_REASONS } = yield* Effect.promise(
        () => import("../historyImport/HistoryImport.ts"),
      );

      const choose = Effect.gen(function* () {
        if (Option.isSome(flags.source)) {
          return yield* Effect.flatMap(resolve(flags.source.value), resolveHistorySource);
        }
        const upstreamHome = path.join(yield* HostProcess.HomeDirectory, UPSTREAM_HOME_DIR_NAME);
        const found = yield* listHistorySources({ upstreamHome, stateDir });
        if (found.length === 0) {
          yield* Console.log(
            `Found no T3 Code database in ${upstreamHome} or ${stateDir}. Pass the folder or file to import from.`,
          );
          return undefined;
        }
        if (found.length === 1) return found[0];
        if (!isInteractive()) {
          yield* Console.log(
            [
              "Found more than one database. Pass the one to import from:",
              ...found.map((source) => `  ${source.database}`),
            ].join("\n"),
          );
          return undefined;
        }
        return yield* Prompt.run(
          Prompt.Select({
            message: "Import from",
            choices: found.map((source) => ({ title: source.database, value: source })),
          }),
        ).pipe(Effect.catchTags({ QuitError: () => Effect.undefined }));
      });

      // Checked before the slow part, and again by the lock before anything is written.
      if (!flags.dryRun) {
        if (ServerOwnership.isServerOwnershipHeld(serverRuntimeStatePath)) {
          return yield* serverRunning;
        }
        yield* refuseDuringServiceUpdate(serverRuntimeStatePath);
        yield* ServerConfig.ensureServerDirectories(config).pipe(
          Effect.provideService(References.MinimumLogLevel, "Error"),
        );
      }
      const source = yield* choose;
      if (source === undefined) return;
      const projectRoots = yield* Effect.forEach(flags.project, resolve);

      yield* Console.log(`Reading ${source.database}`);
      const stores = yield* openHistorySource(source, flags.dryRun ? NodeOS.tmpdir() : stateDir);
      const plan = yield* planHistoryImport({ source, stores, projectRoots }).pipe(
        Effect.provide(yield* currentDatabase(stateDir)),
      );
      yield* Console.log(describePlan(plan, SKIP_REASONS));
      if (flags.dryRun) return yield* Console.log("Dry run: nothing changed.");
      if (plan.threads.length === 0) return yield* Console.log("Nothing to import.");
      if (!flags.yes) {
        if (!isInteractive()) {
          return yield* Console.log("Nothing changed. Pass --yes to import.");
        }
        const confirmed = yield* Prompt.run(
          Prompt.Confirm({
            message: `Import ${count(plan.threads.length, "thread")}?`,
            initial: true,
          }),
        ).pipe(Effect.catchTags({ QuitError: () => Effect.succeed(false) }));
        if (!confirmed) return yield* Console.log("Nothing changed.");
      }

      const { layerEventSink, layerProjectService } = yield* Effect.promise(
        () => import("../orchestration-v2/runtimeLayer.ts"),
      );
      const result = yield* ServerOwnership.acquireServerOwnership(serverRuntimeStatePath).pipe(
        Effect.provide(ProcessRunner.layer),
        Effect.catchTags({
          ServerAlreadyRunningError: (error) => Effect.fail(error.upstream ? error : serverRunning),
        }),
        Effect.andThen(
          runHistoryImport({
            source,
            stores,
            plan,
            onProgress: (imported) =>
              imported % PROGRESS_INTERVAL === 0
                ? Console.log(`Imported ${imported} of ${plan.threads.length}`)
                : Effect.void,
          }).pipe(
            Effect.provide(
              layerEventSink.pipe(
                Layer.provideMerge(makeProjectCliRuntimeLayer(layerProjectService)),
                Layer.provideMerge(ServerConfig.layer(config)),
                Layer.provide(
                  Layer.succeed(
                    References.MinimumLogLevel,
                    Option.getOrElse(logLevel, () => "Warn" as const),
                  ),
                ),
              ),
            ),
          ),
        ),
        Effect.tap(() => clearPersistedServerRuntimeState(serverRuntimeStatePath)),
        Effect.scoped,
        outsideServiceUpdate(serverRuntimeStatePath),
      );
      yield* Console.log(describeResult(result, SKIP_REASONS));
    }).pipe(Effect.scoped),
  ),
);
