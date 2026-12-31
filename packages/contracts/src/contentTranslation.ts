import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind } from "./providerInstance.ts";

/** Hosts cap a body near 65,000 characters; this leaves room without accepting a whole file. */
export const CONTENT_TRANSLATION_MAX_LENGTH = 100_000;

/** A BCP 47 tag. It reaches a prompt, so nothing but a tag may pass. */
export const TranslationLanguage = Schema.String.check(
  Schema.isPattern(/^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,3}$/),
);
export type TranslationLanguage = typeof TranslationLanguage.Type;

export const ContentTranslationInput = Schema.Struct({
  /** The page the text is on, such as a pull request's URL. Unasked translations are capped per subject. */
  subject: TrimmedNonEmptyString.check(Schema.isMaxLength(2_048)),
  format: Schema.Literals(["plain", "markdown"]),
  text: Schema.String.check(
    Schema.isMinLength(1),
    Schema.isMaxLength(CONTENT_TRANSLATION_MAX_LENGTH),
  ),
  targetLanguage: TranslationLanguage,
  /** `auto` needs the setting on and keeps to the limits; `manual` is a person's click. */
  trigger: Schema.Literals(["auto", "manual"]),
});
export type ContentTranslationInput = typeof ContentTranslationInput.Type;

export const ContentTranslationResult = Schema.Union([
  Schema.TaggedStruct("Translated", {
    text: Schema.String,
    /** False when some passages kept the original words. */
    complete: Schema.Boolean,
  }),
  Schema.TaggedStruct("Skipped", {
    reason: Schema.Literals([
      "off",
      "same-language",
      "nothing-to-translate",
      "too-long",
      "subject-limit",
      "recent-failure",
    ]),
  }),
]);
export type ContentTranslationResult = typeof ContentTranslationResult.Type;

/**
 * Models offered in Settings as a starting point for translation. Each is shown only when an
 * enabled instance of its driver lists the model with that option value. Change the list here.
 */
export const RECOMMENDED_TRANSLATION_MODELS: ReadonlyArray<{
  readonly driver: ProviderDriverKind;
  readonly model: string;
  readonly name: string;
  readonly option: { readonly id: string; readonly value: string };
}> = [
  {
    driver: ProviderDriverKind.make("claudeAgent"),
    model: "claude-haiku-5-5",
    name: "Claude Haiku 5.5",
    option: { id: "effort", value: "high" },
  },
  {
    driver: ProviderDriverKind.make("codex"),
    model: "gpt-6-luna",
    name: "GPT-6 Luna",
    option: { id: "reasoningEffort", value: "high" },
  },
];
