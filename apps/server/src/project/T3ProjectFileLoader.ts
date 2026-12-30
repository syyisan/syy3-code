import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { T3_PROJECT_FILE_NAME, type T3ProjectFile } from "@t3tools/contracts";
import { T3ProjectFileFromJson } from "@t3tools/shared/t3ProjectFile";

import { makeProjectShareCheck, type ProjectShareCheck } from "../workspace/foreignShareLinks.ts";

import { projectFileProbe } from "../workspace/WorkspacePaths.ts";

const decodeT3ProjectFileJson = Schema.decodeEffect(T3ProjectFileFromJson);

export class T3ProjectFileLoadError extends Schema.TaggedError<T3ProjectFileLoadError>()(
  "T3ProjectFileLoadError",
  {
    operation: Schema.Literals(["read", "decode"]),
    workspaceRoot: Schema.String,
    filePath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} ${T3_PROJECT_FILE_NAME} at ${this.filePath}.`;
  }
}

export class T3ProjectFileLoader extends Context.Service<
  T3ProjectFileLoader,
  {
    /** Fails on timeout so callers do not cache a blocked file as absent. */
    readonly load: (
      workspaceRoot: string,
      /** The lookup's own check, so the project is resolved only once. */
      shareCheck?: ProjectShareCheck,
    ) => Effect.Effect<Option.Option<T3ProjectFile>, T3ProjectFileLoadError>;
  }
>()("t3/project/T3ProjectFileLoader") {}

const logT3ProjectFileLoadError = (error: T3ProjectFileLoadError) =>
  Effect.logWarning(error).pipe(
    Effect.annotateLogs({
      operation: error.operation,
      workspaceRoot: error.workspaceRoot,
      filePath: error.filePath,
      errorTag: error._tag,
    }),
  );

/** @public */
export const make = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const load: T3ProjectFileLoader["Service"]["load"] = Effect.fn("T3ProjectFileLoader.load")(
    function* (workspaceRoot, shareCheck) {
      const filePath = path.join(workspaceRoot, T3_PROJECT_FILE_NAME);
      const leadsToShare =
        shareCheck ??
        (yield* makeProjectShareCheck(workspaceRoot).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ));
      if (yield* leadsToShare(filePath)) return Option.none<T3ProjectFile>();
      const raw = yield* projectFileProbe(fileSystem.readFileString(filePath)).pipe(
        Effect.asSome,
        Effect.catchTags({
          PlatformError: (error) => {
            if (error.reason._tag === "NotFound") return Effect.succeed(Option.none<string>());
            const failure = new T3ProjectFileLoadError({
              operation: "read",
              workspaceRoot,
              filePath,
              cause: error,
            });
            return error.reason._tag === "TimedOut"
              ? Effect.fail(failure)
              : logT3ProjectFileLoadError(failure).pipe(Effect.as(Option.none<string>()));
          },
        }),
      );
      if (Option.isNone(raw)) {
        return Option.none<T3ProjectFile>();
      }
      return yield* decodeT3ProjectFileJson(raw.value).pipe(
        Effect.asSome,
        Effect.catchTags({
          SchemaError: (error) =>
            logT3ProjectFileLoadError(
              new T3ProjectFileLoadError({
                operation: "decode",
                workspaceRoot,
                filePath,
                cause: error,
              }),
            ).pipe(Effect.as(Option.none<T3ProjectFile>())),
        }),
      );
    },
  );

  return T3ProjectFileLoader.of({ load });
});

export const layer = Layer.effect(T3ProjectFileLoader, make);
