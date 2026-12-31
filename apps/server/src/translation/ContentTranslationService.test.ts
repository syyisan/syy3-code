import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type ContentTranslationInput,
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings as ServerSettingsValue,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  TextGenerationError,
} from "@t3tools/contracts";
import type {
  ContentTranslationGenerationInput,
  ContentTranslationGenerationResult,
} from "@t3tools/provider-core/server/textGeneration";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as KeyValueStore from "effect/persistence/KeyValueStore";

import * as ServerConfig from "../config.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as ContentTranslationService from "./ContentTranslationService.ts";

const ENGLISH =
  "This change makes the server restart cleanly when the connection is lost. See `retry()` in #123.";
const JAPANESE = "接続が切れたときに、サーバーが正しく再起動するようにしました。";
const MIXED_CHINESE = "每次打开对话框都会新增一个监听器，关闭以后也不会移除，所以内存一直增长。";
const MIXED = `### Steps\n\n${MIXED_CHINESE}\n\n### Actual behavior\n\n${ENGLISH}`;
const SUBJECT = "https://github.com/example/project/pull/1";

const codex: ServerProvider = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-31T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
};

type Answer = (
  input: ContentTranslationGenerationInput,
) => Effect.Effect<ContentTranslationGenerationResult, TextGenerationError>;

/** Stands in for a model: marks each passage, keeping its placeholders. */
const mark: Answer = ({ passages }) =>
  Effect.succeed({ passages: passages.map((passage) => `訳 ${passage}`) });
const refuse: Answer = () =>
  Effect.fail(
    new TextGenerationError({
      operation: "generateContentTranslation",
      detail: "Usage limit reached.",
    }),
  );

const auto = (overrides: Partial<ContentTranslationInput> = {}): ContentTranslationInput => ({
  subject: SUBJECT,
  format: "markdown",
  text: ENGLISH,
  targetLanguage: "ja",
  trigger: "auto",
  ...overrides,
});

const setup = Effect.fn("setupContentTranslation")(function* (
  options: {
    readonly answer?: Answer;
    readonly settings?: Partial<ServerSettingsValue>;
    readonly directory?: string;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const directory =
    options.directory ?? (yield* fs.makeTempDirectoryScoped({ prefix: "t3-translation-" }));
  const calls: ContentTranslationGenerationInput[] = [];
  const state = { answer: options.answer ?? mark };
  const settings = ServerSettings.layerTest({
    contentTranslationEnabled: true,
    ...options.settings,
  });
  const context = yield* Layer.build(
    Layer.effect(
      ContentTranslationService.ContentTranslationService,
      ContentTranslationService.make,
    ).pipe(
      Layer.provideMerge(settings),
      Layer.provide(
        Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([codex]) }),
      ),
      Layer.provide(
        Layer.mock(TextGeneration.TextGeneration)({
          generateContentTranslation: (input) =>
            Effect.suspend(() => {
              calls.push(input);
              return state.answer(input);
            }),
        }),
      ),
      Layer.provide(KeyValueStore.layerFileSystem(directory)),
      Layer.provide(ServerConfig.layerTest(directory, { prefix: "t3-translation-config-" })),
    ),
  );
  return yield* Effect.gen(function* () {
    const service = yield* ContentTranslationService.ContentTranslationService;
    const serverSettings = yield* ServerSettings.ServerSettingsService;
    return { translate: service.translate, serverSettings, calls, state, directory };
  }).pipe(Effect.provideContext(context));
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("ContentTranslation", (it) => {
  it.effect("asks no model while automatic translation is off, which is the default", () =>
    Effect.gen(function* () {
      const { translate, calls } = yield* setup({ settings: { contentTranslationEnabled: false } });
      assert.isFalse(DEFAULT_SERVER_SETTINGS.contentTranslationEnabled);
      assert.deepStrictEqual(yield* translate(auto()), { _tag: "Skipped", reason: "off" });
      assert.deepStrictEqual(calls, []);

      // A person can still ask for one text.
      const manual = yield* translate(auto({ trigger: "manual" }));
      assert.strictEqual(manual._tag, "Translated");
      assert.strictEqual(calls.length, 1);
    }),
  );

  it.effect("translates once per text, language, and model, and keeps it across restarts", () =>
    Effect.gen(function* () {
      const first = yield* setup();
      const translated = yield* first.translate(auto());
      assert.deepStrictEqual(translated, {
        _tag: "Translated",
        text: `訳 ${ENGLISH}`,
        complete: true,
      });
      assert.notInclude(first.calls[0]!.passages.join("\n"), "retry()");
      assert.deepStrictEqual(yield* first.translate(auto()), translated);
      assert.strictEqual(first.calls.length, 1);

      const restarted = yield* setup({ directory: first.directory });
      assert.deepStrictEqual(yield* restarted.translate(auto()), translated);
      assert.deepStrictEqual(restarted.calls, []);

      yield* restarted.translate(auto({ targetLanguage: "ko" }));
      yield* restarted.serverSettings.updateSettings({
        contentTranslationModelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "another-model",
        },
      });
      yield* restarted.translate(auto());
      assert.deepStrictEqual(
        restarted.calls.map((call) => [call.targetLanguage, call.modelSelection.model]),
        [
          ["ko", first.calls[0]!.modelSelection.model],
          ["ja", "another-model"],
        ],
      );

      // Back on the text generation model, its saved translation is still there.
      yield* restarted.serverSettings.updateSettings({ contentTranslationModelSelection: null });
      assert.deepStrictEqual(yield* restarted.translate(auto()), translated);
      assert.strictEqual(restarted.calls.length, 2);
    }),
  );

  it.effect("translates again when the model's options change, such as its effort", () =>
    Effect.gen(function* () {
      const { translate, serverSettings, calls } = yield* setup();
      const choose = (value: string) =>
        serverSettings.updateSettings({
          contentTranslationModelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "another-model",
            options: [{ id: "reasoningEffort", value }],
          },
        });
      yield* choose("low");
      yield* translate(auto());
      yield* choose("high");
      yield* translate(auto());
      yield* choose("low");
      yield* translate(auto());
      assert.deepStrictEqual(
        calls.map((call) => call.modelSelection.options?.[0]?.value),
        ["low", "high"],
      );
    }),
  );

  it.effect("asks once more for what came back untranslated or unusable, and only for that", () =>
    Effect.gen(function* () {
      const { translate, calls, state } = yield* setup();
      state.answer = (input) =>
        calls.length === 1
          ? Effect.succeed({
              passages: input.passages.map((passage) =>
                passage === MIXED_CHINESE
                  ? passage
                  : passage === "Actual behavior"
                    ? null
                    : `訳 ${passage}`,
              ),
            })
          : mark(input);
      const result = yield* translate(auto({ text: MIXED }));
      assert.deepStrictEqual(result, {
        _tag: "Translated",
        text: `### 訳 Steps\n\n訳 ${MIXED_CHINESE}\n\n### 訳 Actual behavior\n\n訳 ${ENGLISH}`,
        complete: true,
      });
      assert.deepStrictEqual(
        calls.map((call) => call.passages.length),
        [4, 2],
      );
      assert.deepStrictEqual(calls[1]!.passages, [MIXED_CHINESE, "Actual behavior"]);
    }),
  );

  it.effect("does not call a text translated when another language stays in it", () =>
    Effect.gen(function* () {
      const { translate, calls, state } = yield* setup();
      state.answer = ({ passages }) =>
        Effect.succeed({
          passages: passages.map((passage) =>
            passage === MIXED_CHINESE ? passage : `訳 ${passage}`,
          ),
        });
      const partial = yield* translate(auto({ text: MIXED }));
      assert.isTrue(partial._tag === "Translated" && !partial.complete);
      assert.strictEqual(calls.length, 2);

      // Nothing at all was translated: that is a failure, not text in the reader's language.
      const error = yield* translate(auto({ text: MIXED_CHINESE })).pipe(Effect.flip);
      assert.include(error.detail, "untranslated");
      assert.strictEqual(calls.length, 4);
    }),
  );

  it.effect("counts the second attempt against the page's limit", () =>
    Effect.gen(function* () {
      const { translate, calls } = yield* setup({
        answer: ({ passages }) => Effect.succeed({ passages: passages.map(() => null) }),
      });
      const body = Array.from({ length: 10 }, () =>
        "The worker waits for the queue to drain before it stops. ".repeat(34).slice(0, 1_900),
      ).join("\n\n");
      yield* translate(auto({ text: `one\n\n${body}` })).pipe(Effect.flip);
      const twice = calls.length;
      yield* translate(auto({ text: `two\n\n${body}` })).pipe(Effect.flip);
      assert.strictEqual(calls.length - twice, twice / 2);
    }),
  );

  it.effect("shares one run between readers, which outlives the one who started it", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { translate, calls } = yield* setup({
        answer: (input) =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.andThen(mark(input)),
          ),
      });
      const left = yield* translate(auto()).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* Fiber.interrupt(left);
      const reader = yield* translate(auto()).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.succeed(release, undefined);
      assert.strictEqual((yield* Fiber.join(reader))._tag, "Translated");
      assert.strictEqual(calls.length, 1);
    }),
  );

  it.effect("does not hang if a run starts after the service scope has closed", () =>
    Effect.gen(function* () {
      const childScope = yield* Scope.make();
      const { translate } = yield* setup().pipe(Scope.provide(childScope));
      yield* Scope.close(childScope, Exit.void);
      const fiber = yield* translate(auto()).pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust(Duration.seconds(1));
      const exit = fiber.pollUnsafe();
      assert.isDefined(exit);
      assert.isTrue(Exit.isFailure(exit));
    }),
  );

  it.effect("leaves the reader's own language and text without words alone", () =>
    Effect.gen(function* () {
      const { translate, calls } = yield* setup();
      assert.deepStrictEqual(yield* translate(auto({ text: JAPANESE })), {
        _tag: "Skipped",
        reason: "same-language",
      });
      assert.deepStrictEqual(yield* translate(auto({ text: "```\nnpm install\n```" })), {
        _tag: "Skipped",
        reason: "nothing-to-translate",
      });
      assert.deepStrictEqual(calls, []);
    }),
  );

  it.effect("reports a failure once and waits before trying the same text unasked", () =>
    Effect.gen(function* () {
      const { translate, calls, state } = yield* setup({ answer: refuse });
      const error = yield* translate(auto()).pipe(Effect.flip);
      assert.strictEqual(error.detail, "Usage limit reached.");
      assert.deepStrictEqual(yield* translate(auto()), {
        _tag: "Skipped",
        reason: "recent-failure",
      });
      assert.strictEqual(calls.length, 1);

      state.answer = mark;
      yield* TestClock.adjust(Duration.minutes(11));
      assert.strictEqual((yield* translate(auto()))._tag, "Translated");
    }),
  );

  it.effect("stops asking a model that keeps failing, except when a person asks", () =>
    Effect.gen(function* () {
      const { translate, calls, state } = yield* setup({ answer: refuse });
      for (const part of ["first", "second", "third"]) {
        yield* translate(auto({ text: `${ENGLISH} This is the ${part} one.` })).pipe(Effect.flip);
      }
      assert.deepStrictEqual(yield* translate(auto()), {
        _tag: "Skipped",
        reason: "recent-failure",
      });
      assert.strictEqual(calls.length, 3);

      state.answer = mark;
      assert.strictEqual((yield* translate(auto({ trigger: "manual" })))._tag, "Translated");
      const next = yield* translate(auto({ text: `${ENGLISH} This is the last one.` }));
      assert.strictEqual(next._tag, "Translated");
    }),
  );

  it.effect("splits long text into calls and stops at the first refusal", () =>
    Effect.gen(function* () {
      const paragraph = `${"The worker waits for the queue to drain before it stops. ".repeat(30)}`;
      const text = Array.from({ length: 8 }, () => paragraph.trim()).join("\n\n");
      const { translate, calls, state } = yield* setup();
      state.answer = (input) => (calls.length === 1 ? mark(input) : refuse(input));
      const partial = yield* translate(auto({ text }));
      assert.strictEqual(partial._tag, "Translated");
      if (partial._tag !== "Translated") return;
      assert.isFalse(partial.complete);
      assert.include(partial.text, "訳 The worker");
      assert.isAtMost(calls.length, 2);
      for (const call of calls) assert.isAtMost(call.passages.join("").length, 4_000);

      // Reopening shows the partial text again; only a click retries it.
      const before = calls.length;
      assert.deepStrictEqual(yield* translate(auto({ text })), partial);
      assert.strictEqual(calls.length, before);
      state.answer = mark;
      const complete = yield* translate(auto({ text, trigger: "manual" }));
      assert.isTrue(complete._tag === "Translated" && complete.complete);
      assert.deepStrictEqual(yield* translate(auto({ text })), complete);
    }),
  );

  it.effect("limits what one page translates unasked", () =>
    Effect.gen(function* () {
      const { translate, calls } = yield* setup();
      const long = "The worker waits for the queue to drain before it stops. ".repeat(340).trim();
      const tooLong = `${long} ${long}`;
      assert.deepStrictEqual(yield* translate(auto({ text: tooLong })), {
        _tag: "Skipped",
        reason: "too-long",
      });
      assert.deepStrictEqual(calls, []);

      const body = Array.from({ length: 10 }, () => long.slice(0, 1_900)).join("\n\n");
      for (const part of ["one", "two", "three"]) {
        assert.strictEqual(
          (yield* translate(auto({ text: `${part}\n\n${body}` })))._tag,
          "Translated",
        );
      }
      const fourth = auto({ text: `four\n\n${body}` });
      assert.deepStrictEqual(yield* translate(fourth), {
        _tag: "Skipped",
        reason: "subject-limit",
      });
      assert.strictEqual(
        (yield* translate({ ...fourth, subject: `${SUBJECT}0` }))._tag,
        "Translated",
      );
      assert.strictEqual(
        (yield* translate(auto({ text: `five\n\n${body}`, trigger: "manual" })))._tag,
        "Translated",
      );

      // Many short passages stay below the character limit, yet would fan out into many model calls.
      const manyPassages = Array.from({ length: 450 }, () => "Hello world").join("\n\n");
      const callsBefore = calls.length;
      assert.deepStrictEqual(
        yield* translate(auto({ subject: `${SUBJECT}2`, text: manyPassages })),
        {
          _tag: "Skipped",
          reason: "too-long",
        },
      );
      assert.strictEqual(calls.length, callsBefore);
      assert.strictEqual(
        (yield* translate(auto({ subject: `${SUBJECT}2`, text: manyPassages, trigger: "manual" })))
          ._tag,
        "Translated",
      );
      const hugePassages = Array.from({ length: 1_300 }, () => "Hello world").join("\n\n");
      const callsBeforeHuge = calls.length;
      assert.deepStrictEqual(
        yield* translate(auto({ subject: `${SUBJECT}2`, text: hugePassages, trigger: "manual" })),
        {
          _tag: "Skipped",
          reason: "too-long",
        },
      );
      assert.strictEqual(calls.length, callsBeforeHuge);
    }),
  );

  it.effect("refuses an answer that breaks the text", () =>
    Effect.gen(function* () {
      const { translate } = yield* setup({
        answer: ({ passages }) =>
          Effect.succeed({ passages: passages.map(() => "訳 [詳細](https://example.com)") }),
      });
      const error = yield* translate(auto()).pipe(Effect.flip);
      assert.include(error.detail, "formatting");
    }),
  );

  it.effect("keeps the newest saved translations within the limit", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-translation-" });
      const names = ["a", "b", "c"].map((name) => name.repeat(64));
      for (const [index, name] of names.entries()) {
        yield* fs.writeFileString(path.join(directory, name), "x".repeat(10));
        yield* fs.utimes(path.join(directory, name), index + 1, index + 1);
      }
      yield* fs.writeFileString(path.join(directory, "notes.txt"), "kept");
      const left = fs.readDirectory(directory).pipe(Effect.map((entries) => entries.sort()));

      yield* ContentTranslationService.pruneSavedTranslations(directory, {
        entries: 2,
        bytes: 100,
      });
      assert.deepStrictEqual(yield* left, [names[1]!, names[2]!, "notes.txt"]);
      yield* ContentTranslationService.pruneSavedTranslations(directory, { entries: 2, bytes: 15 });
      assert.deepStrictEqual(yield* left, [names[2]!, "notes.txt"]);
      yield* TestClock.adjust(Duration.days(91));
      yield* ContentTranslationService.pruneSavedTranslations(directory);
      assert.deepStrictEqual(yield* left, ["notes.txt"]);
    }),
  );
});
