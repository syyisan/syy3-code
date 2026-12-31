import type { ContentTranslationResult } from "@t3tools/contracts";
import { matchProseLanguage } from "@t3tools/shared/proseLanguage";
import { msg, T, useGT, useLocale } from "gt-react";
import { type RefObject, useId, useRef, useState } from "react";

import { m } from "~/i18n/messages";
import { translationFailureDetail, type TranslationScope } from "~/state/contentTranslation";

import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogAction,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { TRANSLATION_LANGUAGES, translationLanguageLabel } from "./translationLanguages";

/** What is about to be sent together, so it is translated together or not at all. */
export interface OutgoingMessage {
  readonly texts: ReadonlyArray<{ readonly label: string; readonly text: string }>;
  /** What it answers, whose language goes before that of the rest of the page. */
  readonly answers?: string;
  /** Whether the draft and where it goes are still what `texts` was taken from. Reads live state. */
  readonly isCurrent: () => boolean;
  /** Where the text was written, which gets the focus back. */
  readonly field: RefObject<HTMLTextAreaElement | null>;
}

export interface SendRequest {
  readonly id: number;
  readonly message: OutgoingMessage;
  readonly language: string;
  readonly scope: TranslationScope;
  /** Edited translations by language and original, so a refused send does not lose them. */
  readonly recall: (language: string, text: string) => string | undefined;
  readonly keep: (language: string, text: string, translation: string) => void;
  /** The texts to send, or null to send nothing. */
  readonly answer: (texts: ReadonlyArray<string> | null) => void;
}

type Phase =
  | { readonly kind: "ask" }
  | { readonly kind: "translating" }
  | { readonly kind: "failed"; readonly detail: string | null }
  /** A null translation is a text that is sent as written. */
  | { readonly kind: "review"; readonly translations: ReadonlyArray<string | null> };

export function SendTranslationDialog({
  request,
  open,
  onClosed,
  subject,
}: {
  /** The last request, kept while the dialog closes. */
  readonly request: SendRequest | null;
  readonly open: boolean;
  readonly onClosed: () => void;
  /** The page now shown. */
  readonly subject: string | null;
}) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) request?.answer(null);
      }}
      onOpenChangeComplete={(next) => {
        if (!next) onClosed();
      }}
    >
      <DialogPopup
        finalFocus={() => {
          const field = request?.message.field.current ?? null;
          // A field being sent is disabled: its form takes the focus, or it is left where it is.
          return (field?.disabled ? field.form : field) ?? false;
        }}
      >
        {request === null ? null : (
          <SendTranslationForm
            key={request.id}
            request={request}
            samePage={request.scope.subject === subject}
          />
        )}
      </DialogPopup>
    </Dialog>
  );
}

function SendTranslationForm({
  request,
  samePage,
}: {
  readonly request: SendRequest;
  readonly samePage: boolean;
}) {
  const gt = useGT();
  const locale = useLocale();
  const labelId = useId();
  const { message, scope, recall, keep, answer } = request;
  const [language, setLanguage] = useState(request.language);
  const [phase, setPhase] = useState<Phase>({ kind: "ask" });
  const run = useRef(0);
  const languageLabel = translationLanguageLabel(language, locale);

  const finish = (texts: ReadonlyArray<string>) => {
    if (samePage && message.isCurrent()) {
      answer(texts);
      return;
    }
    toastManager.add({
      type: "error",
      title: m(msg("Nothing was sent")),
      description: m(
        msg("What you wrote or where it goes has changed. Check it, then send it again."),
      ),
    });
    answer(null);
  };

  const translateOne = async (
    text: string,
  ): Promise<{ readonly text: string | null } | { readonly failure: string | null }> => {
    const match = matchProseLanguage(text, language);
    if (match === "none" || match === "same") return { text: null };
    const earlier = recall(language, text);
    if (earlier !== undefined) return { text: earlier };
    const result = await scope.translate({
      environmentId: scope.environmentId,
      input: {
        subject: scope.subject,
        format: "markdown",
        text,
        targetLanguage: language,
        trigger: "manual",
      },
    });
    if (result._tag === "Failure") return { failure: translationFailureDetail(result) };
    const value: ContentTranslationResult = result.value;
    if (value._tag === "Translated") {
      return value.complete
        ? { text: value.text }
        : { failure: gt("Some passages could not be translated.") };
    }
    return value.reason === "same-language" || value.reason === "nothing-to-translate"
      ? { text: null }
      : { failure: value.reason === "too-long" ? gt("The text is too long.") : null };
  };

  const translate = async () => {
    const current = ++run.current;
    setPhase({ kind: "translating" });
    const results = await Promise.all(message.texts.map(({ text }) => translateOne(text)));
    // The language was changed meanwhile.
    if (current !== run.current) return;
    const failed = results.find((result) => "failure" in result);
    setPhase(
      failed !== undefined
        ? { kind: "failed", detail: failed.failure }
        : {
            kind: "review",
            translations: results.map((result) => ("text" in result ? result.text : null)),
          },
    );
  };

  const edit = (index: number, value: string) => {
    if (phase.kind !== "review") return;
    keep(language, message.texts[index]!.text, value);
    setPhase({
      kind: "review",
      translations: phase.translations.map((text, at) => (at === index ? value : text)),
    });
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>
          <T>Translate before sending?</T>
        </DialogTitle>
        <DialogDescription>
          <T>
            You are reading a translation of this page. Nothing is sent until you choose, and your
            own text stays in your draft until it is sent.
          </T>
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
          <span>
            <T>Language to send in</T>
          </span>
          <Select
            value={language}
            onValueChange={(value) => {
              if (value === null || value === language) return;
              run.current += 1;
              setLanguage(value);
              setPhase({ kind: "ask" });
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full sm:w-56"
              aria-label={gt("Language to send in")}
            >
              <SelectValue>{languageLabel}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {TRANSLATION_LANGUAGES.map((code) => (
                <SelectItem key={code} value={code}>
                  {translationLanguageLabel(code, locale)}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </div>
        {phase.kind === "failed" ? (
          <Alert variant="error" size="compact">
            <AlertDescription>
              {phase.detail === null
                ? gt("Could not translate.")
                : gt("Could not translate: {detail}", { detail: phase.detail })}
            </AlertDescription>
          </Alert>
        ) : null}
        {message.texts.map(({ label, text }, index) => {
          const translation = phase.kind === "review" ? phase.translations[index] : null;
          return (
            // oxlint-disable-next-line react/no-array-index-key -- the texts are fixed for the life of the form
            <div key={index} className="space-y-1.5 text-sm">
              <div id={`${labelId}-${index}`} className="font-medium wrap-anywhere">
                {label}
              </div>
              <div
                dir="auto"
                className="max-h-32 overflow-y-auto whitespace-pre-wrap text-muted-foreground wrap-anywhere"
              >
                {text}
              </div>
              {typeof translation === "string" ? (
                <Textarea
                  aria-labelledby={`${labelId}-${index}`}
                  lang={language}
                  value={translation}
                  onChange={(event) => edit(index, event.target.value)}
                />
              ) : phase.kind === "review" ? (
                <div className="text-xs text-muted-foreground">
                  <T>Sent as written</T>
                </div>
              ) : null}
            </div>
          );
        })}
      </DialogPanel>
      <DialogFooter>
        <Button variant="ghost" onClick={() => answer(null)}>
          <T>Cancel</T>
        </Button>
        <Button variant="outline" onClick={() => finish(message.texts.map(({ text }) => text))}>
          <T>Send as written</T>
        </Button>
        {phase.kind === "review" ? (
          <DialogAction
            disabled={phase.translations.some((text) => text !== null && text.trim() === "")}
            onClick={() =>
              finish(phase.translations.map((text, index) => text ?? message.texts[index]!.text))
            }
          >
            <T>Send translation</T>
          </DialogAction>
        ) : (
          <DialogAction disabled={phase.kind === "translating"} onClick={() => void translate()}>
            {phase.kind === "translating" ? (
              <>
                <Spinner size="sm" aria-hidden />
                <T>Translating…</T>
              </>
            ) : phase.kind === "failed" ? (
              gt("Try again")
            ) : (
              gt("Translate to {language}", { language: languageLabel })
            )}
          </DialogAction>
        )}
      </DialogFooter>
    </>
  );
}
