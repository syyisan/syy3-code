import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { createContentTranslationEnvironmentAtoms } from "@t3tools/client-runtime/state/content-translation";
import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  type ContentTranslationInput,
  type ContentTranslationResult,
  type EnvironmentId,
  TextGenerationError,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { create } from "zustand";

import { connectionAtomRuntime } from "../connection/runtime";

export const contentTranslationEnvironment =
  createContentTranslationEnvironmentAtoms(connectionAtomRuntime);

const isTextGenerationError = Schema.is(TextGenerationError);

/** What the model's provider said, or null when the environment gave no readable reason. */
export function translationFailureDetail(
  result: Extract<AtomCommandResult<unknown, unknown>, { _tag: "Failure" }>,
): string | null {
  const error = squashAtomCommandFailure(result);
  return isTextGenerationError(error) ? error.detail : null;
}

export interface TranslationScope {
  readonly environmentId: EnvironmentId;
  /** The page's URL. */
  readonly subject: string;
  /** Translate what comes into view without being asked. */
  readonly automatic: boolean;
  readonly targetLanguage: string;
  /** The chosen model, so choosing another one translates again. */
  readonly modelKey: string;
  readonly translate: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: ContentTranslationInput;
  }) => Promise<AtomCommandResult<ContentTranslationResult, unknown>>;
}

export interface TranslationEntry {
  readonly scopeKey: string;
  readonly original: string;
  readonly pending: boolean;
  readonly translated: { readonly text: string; readonly complete: boolean } | null;
  readonly failure: { readonly detail: string | null } | null;
  /** The environment found nothing to translate. */
  readonly nothing: boolean;
  readonly showOriginal: boolean;
}

const EMPTY_ENTRY = {
  pending: false,
  translated: null,
  failure: null,
  nothing: false,
  showOriginal: false,
} satisfies Partial<TranslationEntry>;
// The environment keeps every translation; this only spares a request when a tab reopens.
const MAX_ENTRIES = 300;

/** Translations shown in this window. Only what is displayed reads it, never what is sent. */
export const useContentTranslationStore = create<{
  readonly entries: ReadonlyMap<string, TranslationEntry>;
}>(() => ({ entries: new Map() }));

function updateEntry(
  key: string,
  change: Partial<TranslationEntry> & Pick<TranslationEntry, "scopeKey" | "original">,
) {
  useContentTranslationStore.setState(({ entries }) => {
    const next = new Map(entries);
    next.delete(key);
    next.set(key, { ...EMPTY_ENTRY, ...entries.get(key), ...change });
    for (const oldest of next.keys()) {
      if (next.size <= MAX_ENTRIES) break;
      next.delete(oldest);
    }
    return { entries: next };
  });
}

const translationScopeKey = (scope: TranslationScope) =>
  JSON.stringify([scope.environmentId, scope.subject, scope.modelKey, scope.targetLanguage]);

export const translationKey = (
  scope: TranslationScope,
  text: string,
  format: ContentTranslationInput["format"],
) => JSON.stringify([translationScopeKey(scope), format, text]);

export async function requestTranslation(
  scope: TranslationScope,
  text: string,
  format: ContentTranslationInput["format"],
  trigger: ContentTranslationInput["trigger"],
): Promise<void> {
  const key = translationKey(scope, text, format);
  const existing = useContentTranslationStore.getState().entries.get(key);
  if (existing?.pending || (trigger === "auto" && existing !== undefined)) return;
  const source = { scopeKey: translationScopeKey(scope), original: text };
  updateEntry(key, { ...source, pending: true, failure: null });
  const result = await scope.translate({
    environmentId: scope.environmentId,
    input: { subject: scope.subject, format, text, targetLanguage: scope.targetLanguage, trigger },
  });
  if (result._tag === "Failure") {
    updateEntry(key, {
      ...source,
      pending: false,
      failure: { detail: translationFailureDetail(result) },
    });
    return;
  }
  const { value } = result;
  updateEntry(
    key,
    value._tag === "Translated"
      ? {
          ...source,
          pending: false,
          translated: { text: value.text, complete: value.complete },
          showOriginal: false,
        }
      : {
          ...source,
          pending: false,
          nothing: value.reason === "same-language" || value.reason === "nothing-to-translate",
        },
  );
}

export function showTranslationOriginal(key: string, showOriginal: boolean) {
  const entry = useContentTranslationStore.getState().entries.get(key);
  if (entry !== undefined) updateEntry(key, { ...entry, showOriginal });
}

/** The originals on this page that are being read as a translation. */
export function originalsReadTranslated(scope: TranslationScope): ReadonlyArray<string> {
  const scopeKey = translationScopeKey(scope);
  return [...useContentTranslationStore.getState().entries.values()]
    .filter((entry) => entry.scopeKey === scopeKey && entry.translated && !entry.showOriginal)
    .map((entry) => entry.original);
}
