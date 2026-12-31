import {
  type ContentTranslationInput,
  type ContentTranslationResult,
  type ModelSelection,
  TextGenerationError,
} from "@t3tools/contracts";
import { matchProseLanguage } from "@t3tools/shared/proseLanguage";
import { resolveContentTranslationModelSelection } from "@t3tools/shared/serverSettings";
import { planTranslation } from "@t3tools/shared/translationMarkdown";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Result from "effect/Result";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Digest from "effect/crypto/Digest";
import * as Hex from "effect/encoding/Hex";
import * as KeyValueStore from "effect/persistence/KeyValueStore";

import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";

// Changing the prompt or how text is split makes saved translations stale; raise this with it.
const CACHE_VERSION = 2;
const CACHE_MAX_ENTRIES = 2_000;
const CACHE_MAX_BYTES = 50_000_000;
const CACHE_MAX_AGE = Duration.days(90);
const ENTRY_FILE_NAME = /^[0-9a-f]{64}$/;

const CALL_MAX_LENGTH = 4_000;
const CALL_MAX_PASSAGES = 40;
const PASSAGE_MAX_LENGTH = 8_000;
const AUTO_MAX_CALLS = 10;
const MANUAL_MAX_CALLS = 30;
const CONCURRENT_CALLS = 2;

const AUTO_TEXT_MAX_LENGTH = 20_000;
const AUTO_SUBJECT_MAX_LENGTH = 60_000;
const AUTO_SUBJECT_WINDOW_MILLIS = Duration.toMillis(Duration.days(1));
const FAILURE_PAUSE_MILLIS = Duration.toMillis(Duration.minutes(10));
const FAILURES_BEFORE_MODEL_PAUSE = 3;

const Translated = Schema.TaggedStruct("Translated", {
  text: Schema.String,
  complete: Schema.Boolean,
});
const encodeKey = Schema.encodeEffect(Schema.fromJsonString(Schema.Array(Schema.String)));

const skipped = (
  reason: Extract<ContentTranslationResult, { _tag: "Skipped" }>["reason"],
): ContentTranslationResult => ({ _tag: "Skipped", reason });

const failure = (detail: string, cause?: unknown) =>
  new TextGenerationError({ operation: "generateContentTranslation", detail, cause });

/** Groups passages into model calls, keeping their order so each call reads as one stretch of text. */
const planCalls = (
  passages: ReadonlyArray<string>,
  wanted: (index: number) => boolean = () => true,
) => {
  const calls: Array<Array<number>> = [];
  let length = 0;
  passages.forEach((passage, index) => {
    if (passage.length > PASSAGE_MAX_LENGTH || !wanted(index)) return;
    const current = calls.at(-1);
    if (
      current === undefined ||
      current.length >= CALL_MAX_PASSAGES ||
      length + passage.length > CALL_MAX_LENGTH
    ) {
      calls.push([index]);
      length = passage.length;
    } else {
      current.push(index);
      length += passage.length;
    }
  });
  return calls;
};

export class ContentTranslationService extends Context.Service<
  ContentTranslationService,
  {
    /** The translation is for display: callers keep the original for anything they edit or send. */
    readonly translate: (
      input: ContentTranslationInput,
    ) => Effect.Effect<ContentTranslationResult, TextGenerationError>;
  }
>()("t3/translation/ContentTranslationService") {}

export const make = Effect.gen(function* () {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const providerRegistry = yield* ProviderRegistry.ProviderRegistry;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const digester = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const saved = KeyValueStore.toSchemaStore(yield* KeyValueStore.KeyValueStore, Translated);
  const serviceScope = yield* Effect.scope;
  const calls = yield* Semaphore.make(CONCURRENT_CALLS);

  const running = new Map<
    string,
    Deferred.Deferred<ContentTranslationResult, TextGenerationError>
  >();
  const failedTexts = new Map<string, number>();
  const failingModels = new Map<string, { readonly count: number; readonly until: number }>();
  const subjects = new Map<string, { readonly until: number; readonly length: number }>();

  // Never a checkout, and one fixed folder, since some agents keep a record of every folder used.
  const workspace = path.join(config.providerStatusCacheDir, "translation-workspace");

  const cacheKey = Effect.fn("ContentTranslationService.cacheKey")(function* (
    input: ContentTranslationInput,
    selection: ModelSelection,
  ) {
    const identity = yield* encodeKey([
      String(CACHE_VERSION),
      input.format,
      selection.instanceId,
      selection.model,
      input.targetLanguage,
      input.text,
      // The same choices can be stored in another order.
      ...(selection.options ?? []).map(({ id, value }) => `${id}=${value}`).sort(),
    ]);
    return Hex.encode(yield* digester.digest(Digest.sha256, new TextEncoder().encode(identity)));
  });

  /** Reserves a share of what one page may translate unasked, unless that would be too much. */
  const claimSubjectLength = (subject: string, length: number, now: number): boolean => {
    const use = subjects.get(subject) ?? { until: now + AUTO_SUBJECT_WINDOW_MILLIS, length: 0 };
    if (use.length + length > AUTO_SUBJECT_MAX_LENGTH) return false;
    subjects.set(subject, { ...use, length: use.length + length });
    return true;
  };

  /** Why an unasked translation may not run now. Reserves its share of the subject when it may. */
  const claimAutomaticRun = (
    input: ContentTranslationInput,
    key: string,
    modelKey: string,
    length: number,
    now: number,
  ): ContentTranslationResult | null => {
    for (const [text, until] of failedTexts) if (until <= now) failedTexts.delete(text);
    for (const [subject, use] of subjects) if (use.until <= now) subjects.delete(subject);
    const model = failingModels.get(modelKey);
    if (
      failedTexts.has(key) ||
      (model !== undefined && model.count >= FAILURES_BEFORE_MODEL_PAUSE && model.until > now)
    ) {
      return skipped("recent-failure");
    }
    return claimSubjectLength(input.subject, length, now) ? null : skipped("subject-limit");
  };

  const run = Effect.fn("ContentTranslationService.run")(function* (
    input: ContentTranslationInput,
    key: string,
    selection: ModelSelection,
  ) {
    const stored = Option.getOrUndefined(
      yield* saved.get(key).pipe(Effect.orElseSucceed(() => Option.none())),
    );
    if (stored !== undefined && (stored.complete || input.trigger === "auto")) return stored;

    const plan = planTranslation(input.text, input.format, input.targetLanguage);
    if (plan.units.length === 0) return skipped("nothing-to-translate");
    const planned = planCalls(plan.units);
    const maxCalls = input.trigger === "auto" ? AUTO_MAX_CALLS : MANUAL_MAX_CALLS;
    if (planned.length === 0 || planned.length > maxCalls) return skipped("too-long");

    const lengthOf = (groups: ReadonlyArray<ReadonlyArray<number>>) =>
      groups.flat().reduce((sum, index) => sum + plan.units[index]!.length, 0);
    const modelKey = `${selection.instanceId}\n${selection.model}`;
    if (input.trigger === "auto") {
      const refusal = claimAutomaticRun(
        input,
        key,
        modelKey,
        lengthOf(planned),
        yield* Clock.currentTimeMillis,
      );
      if (refusal !== null) return refusal;
    }

    yield* fileSystem
      .makeDirectory(workspace, { recursive: true })
      .pipe(
        Effect.mapError((cause) => failure("Could not prepare the translation folder.", cause)),
      );

    const answers: Array<string | null> = plan.units.map(() => null);
    let modelError: TextGenerationError | null = null;
    const ask = (groups: ReadonlyArray<ReadonlyArray<number>>) =>
      Effect.forEach(
        groups,
        (indexes) =>
          calls.withPermits(1)(
            Effect.gen(function* () {
              // A provider that is out of quota refuses every call; the first refusal ends them.
              if (modelError !== null) return;
              const generated = yield* Effect.result(
                textGeneration.generateContentTranslation({
                  cwd: workspace,
                  targetLanguage: input.targetLanguage,
                  passages: indexes.map((index) => plan.units[index]!),
                  modelSelection: selection,
                }),
              );
              if (Result.isFailure(generated)) {
                modelError = generated.failure;
                return;
              }
              indexes.forEach((index, position) => {
                answers[index] = generated.success.passages[position] ?? null;
              });
            }),
          ),
        { concurrency: CONCURRENT_CALLS, discard: true },
      );

    yield* ask(planned);
    // Models skip a passage now and then; a second look at only those usually gets them.
    const again = planCalls(plan.units, (index) => !plan.accepts(index, answers[index]!));
    if (
      modelError === null &&
      again.length > 0 &&
      (input.trigger === "manual" ||
        claimSubjectLength(input.subject, lengthOf(again), yield* Clock.currentTimeMillis))
    ) {
      yield* ask(again);
    }

    const applied = plan.apply(answers);
    const now = yield* Clock.currentTimeMillis;
    const lastError = modelError as TextGenerationError | null;
    if (lastError === null) failingModels.delete(modelKey);
    else {
      failingModels.set(modelKey, {
        count: (failingModels.get(modelKey)?.count ?? 0) + 1,
        until: now + FAILURE_PAUSE_MILLIS,
      });
    }
    if (applied === null) {
      failedTexts.set(key, now + FAILURE_PAUSE_MILLIS);
      return yield* (
        lastError ??
        failure(
          "The model left the text untranslated or changed its formatting. Try again or another model.",
        )
      );
    }
    failedTexts.delete(key);
    const result = { _tag: "Translated" as const, ...applied };
    yield* saved
      .set(key, result)
      .pipe(Effect.catch((cause) => Effect.logWarning("Could not save a translation", { cause })));
    return result;
  });

  const joinOrRun = (
    input: ContentTranslationInput,
    key: string,
    selection: ModelSelection,
  ): Effect.Effect<ContentTranslationResult, TextGenerationError> =>
    Effect.uninterruptibleMask((restore) =>
      Effect.suspend(() => {
        const current = running.get(key);
        if (current !== undefined) {
          return restore(Deferred.await(current)).pipe(
            Effect.filterOrElse(
              // The limits that stopped an unasked run do not apply to a person's click.
              (result) =>
                result._tag !== "Skipped" ||
                input.trigger === "auto" ||
                result.reason === "same-language" ||
                result.reason === "nothing-to-translate",
              () => joinOrRun(input, key, selection),
            ),
          );
        }
        const deferred = Deferred.makeUnsafe<ContentTranslationResult, TextGenerationError>();
        running.set(key, deferred);
        let started = false;
        // Outlives the reader: a paid answer is saved even when they leave the page.
        return Effect.suspend(() => {
          started = true;
          return run(input, key, selection);
        }).pipe(
          Effect.onExit((exit) =>
            Effect.suspend(() => {
              running.delete(key);
              return Deferred.done(deferred, exit);
            }),
          ),
          Effect.forkIn(serviceScope, { startImmediately: true }),
          Effect.onExit((exit) =>
            Effect.suspend(() => {
              if (started) return Effect.void;
              running.delete(key);
              return Exit.isFailure(exit)
                ? Deferred.failCause(deferred, exit.cause)
                : Deferred.interrupt(deferred);
            }),
          ),
          Effect.andThen(restore(Deferred.await(deferred))),
        );
      }),
    );

  return ContentTranslationService.of({
    translate: Effect.fn("ContentTranslationService.translate")(function* (input) {
      const settings = yield* settingsService.getSettings.pipe(
        Effect.mapError((cause) => failure("Could not read the translation settings.", cause)),
      );
      if (input.trigger === "auto") {
        if (!settings.contentTranslationEnabled) return skipped("off");
        const language = matchProseLanguage(input.text, input.targetLanguage);
        if (language !== "other") {
          return skipped(language === "none" ? "nothing-to-translate" : "same-language");
        }
        if (input.text.length > AUTO_TEXT_MAX_LENGTH) return skipped("too-long");
      }
      const selection = resolveContentTranslationModelSelection(
        settings,
        yield* providerRegistry.getProviders,
      );
      const key = yield* cacheKey(input, selection).pipe(
        Effect.mapError((cause) => failure("Could not identify the text to translate.", cause)),
      );
      const result = yield* joinOrRun(input, key, selection);
      return result._tag === "Translated" && result.complete && result.text === input.text
        ? skipped("same-language")
        : result;
    }),
  });
});

/** Keeps the newest entries within the cache's limits. */
export const pruneSavedTranslations = Effect.fn("ContentTranslationService.pruneSavedTranslations")(
  function* (directory: string, limits = { entries: CACHE_MAX_ENTRIES, bytes: CACHE_MAX_BYTES }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cutoff = (yield* Clock.currentTimeMillis) - Duration.toMillis(CACHE_MAX_AGE);
    const names = (yield* fileSystem.readDirectory(directory)).filter((name) =>
      ENTRY_FILE_NAME.test(name),
    );
    const entries = yield* Effect.forEach(
      names,
      (name) => {
        const filePath = path.join(directory, name);
        return fileSystem.stat(filePath).pipe(
          Effect.map((info) => ({
            filePath,
            bytes: Number(info.size),
            savedAt: Option.getOrUndefined(info.mtime)?.getTime() ?? 0,
          })),
          Effect.option,
        );
      },
      { concurrency: 16 },
    );
    let count = 0;
    let bytes = 0;
    const newestFirst = entries
      .flatMap((entry) => Option.toArray(entry))
      .sort((left, right) => right.savedAt - left.savedAt);
    for (const entry of newestFirst) {
      count += 1;
      bytes += entry.bytes;
      if (count > limits.entries || bytes > limits.bytes || entry.savedAt < cutoff) {
        yield* fileSystem.remove(entry.filePath, { force: true });
      }
    }
  },
);

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(config.providerStatusCacheDir, "translations");
    return Layer.effect(ContentTranslationService, make).pipe(
      Layer.provide(
        Layer.effectDiscard(
          forkParked(
            pruneSavedTranslations(directory).pipe(
              Effect.catch((cause) => Effect.logWarning("Could not prune translations", { cause })),
              Effect.repeat(Schedule.spaced(Duration.hours(1))),
            ),
          ),
        ).pipe(
          Layer.provideMerge(KeyValueStore.layerFileSystem(directory)),
          // Text from private repositories: only this account may read the folder.
          Layer.provide(
            Layer.effectDiscard(
              fileSystem.makeDirectory(directory, { recursive: true, mode: 0o700 }),
            ),
          ),
          Layer.catch((cause) =>
            Layer.effectDiscard(
              Effect.logWarning("Translations are kept in memory: no cache folder", { cause }),
            ).pipe(Layer.provideMerge(KeyValueStore.layerMemory)),
          ),
        ),
      ),
    );
  }),
);
