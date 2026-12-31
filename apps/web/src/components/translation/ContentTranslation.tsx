import { useAtomValue } from "@effect/atom-react";
import type { ContentTranslationInput, EnvironmentId } from "@t3tools/contracts";
import { matchProseLanguage } from "@t3tools/shared/proseLanguage";
import { T, useGT, useLocale } from "gt-react";
import { LanguagesIcon } from "lucide-react";
import { createContext, type ReactNode, useContext, useRef, useState } from "react";

import { useEnvironmentSettings } from "~/hooks/useSettings";
import { useStableCallback } from "~/hooks/useStableCallback";
import { observeIntersection } from "~/lib/observeIntersection";
import { cn } from "~/lib/utils";
import {
  contentTranslationEnvironment,
  originalsReadTranslated,
  requestTranslation,
  showTranslationOriginal,
  type TranslationScope,
  translationKey,
  useContentTranslationStore,
} from "~/state/contentTranslation";
import { useServerConfigs } from "~/state/entities";
import { useAtomCommand } from "~/state/use-atom-command";

import { Button, InlineButton } from "../ui/button";
import {
  type OutgoingMessage,
  type SendRequest,
  SendTranslationDialog,
} from "./SendTranslationDialog";
import { readingLanguage, writtenLanguage } from "./translationLanguages";

const TranslationContext = createContext<TranslationScope | null>(null);

type ConfirmSend = (message: OutgoingMessage) => Promise<ReadonlyArray<string> | null>;
const sendAsWritten: ConfirmSend = async ({ texts }) => texts.map(({ text }) => text);
const ConfirmSendContext = createContext<ConfirmSend>(sendAsWritten);

/**
 * Asks how to send what the reader of a translation wrote. Resolves with the texts to send, in
 * order, or with null when nothing may be sent. Call it before locking the draft.
 */
export const useConfirmSend = () => useContext(ConfirmSendContext);

const AskingHowToSendContext = createContext(false);

/** The question is open or closing: a popup that holds the draft must not take it for a dismissal. */
export const useAskingHowToSend = () => useContext(AskingHowToSendContext);

/** The language of those being answered, or null when no translation is being read. */
function answeringLanguage(scope: TranslationScope, answers: string | undefined): string | null {
  const originals = originalsReadTranslated(scope);
  if (originals.length === 0) return null;
  return (
    (answers === undefined ? null : writtenLanguage(answers)) ??
    writtenLanguage(originals.join("\n\n")) ??
    "en"
  );
}

/**
 * Lets the text of one pull request or issue be read in the reader's language. Outside it, and on
 * an environment that cannot translate, `TranslatedText` shows the original with nothing added.
 */
export function ContentTranslationScope({
  environmentId,
  subject,
  className,
  children,
}: {
  readonly environmentId: EnvironmentId;
  /** The page's URL; null until it is known. */
  readonly subject: string | null;
  readonly className: string;
  readonly children: ReactNode;
}) {
  const locale = useLocale();
  const supported =
    useServerConfigs().get(environmentId)?.environment.capabilities.contentTranslation === true;
  const permitted = useAtomValue(
    contentTranslationEnvironment.translate.permissionAtom(environmentId),
  );
  const automatic = useEnvironmentSettings(
    environmentId,
    (settings) => settings.contentTranslationEnabled,
  );
  const language = useEnvironmentSettings(
    environmentId,
    (settings) => settings.contentTranslationLanguage,
  );
  const modelKey = useEnvironmentSettings(environmentId, (settings) => {
    const { instanceId, model, options } =
      settings.contentTranslationModelSelection ?? settings.textGenerationModelSelection;
    return JSON.stringify([instanceId, model, options ?? []]);
  });
  const translate = useAtomCommand(contentTranslationEnvironment.translate, {
    reportFailure: false,
  });
  const scope: TranslationScope | null =
    subject !== null && supported && permitted
      ? {
          environmentId,
          subject,
          automatic,
          targetLanguage: readingLanguage(language, locale),
          modelKey,
          translate,
        }
      : null;
  const [sendRequest, setSendRequest] = useState<SendRequest | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const [askingHowToSend, setAskingHowToSend] = useState(false);
  const asking = useRef(false);
  const requests = useRef(0);
  const editedTranslations = useRef(new Map<string, string>());
  const confirmSend = useStableCallback<[OutgoingMessage], ReturnType<ConfirmSend>>(
    async (message) => {
      if (scope === null) return sendAsWritten(message);
      const answerLanguage = answeringLanguage(scope, message.answers);
      if (
        answerLanguage === null ||
        message.texts.every(({ text }) => {
          const match = matchProseLanguage(text, answerLanguage);
          return match === "none" || match === "same";
        })
      ) {
        return sendAsWritten(message);
      }
      // A second press while the question is open must not send a second time.
      if (asking.current) return null;
      asking.current = true;
      requests.current += 1;
      const id = requests.current;
      setDialogOpen(true);
      setAskingHowToSend(true);
      const answered = await new Promise<ReadonlyArray<string> | null>((answer) =>
        setSendRequest({
          id,
          message,
          language: answerLanguage,
          scope,
          recall: (to, text) => editedTranslations.current.get(JSON.stringify([to, text])),
          keep: (to, text, translation) =>
            void editedTranslations.current.set(JSON.stringify([to, text]), translation),
          answer,
        }),
      );
      asking.current = false;
      setDialogOpen(false);
      return answered;
    },
  );
  return (
    <TranslationContext value={scope}>
      <ConfirmSendContext value={confirmSend}>
        <AskingHowToSendContext value={askingHowToSend}>
          <div className={className}>{children}</div>
        </AskingHowToSendContext>
        <SendTranslationDialog
          request={sendRequest}
          open={dialogOpen}
          onClosed={() => setAskingHowToSend(false)}
          subject={subject}
        />
      </ConfirmSendContext>
    </TranslationContext>
  );
}

interface ShownText {
  readonly text: string;
  /** The shown text is a translation, so nothing may write back from it. */
  readonly translated: boolean;
}

interface TranslatedTextProps {
  readonly text: string;
  readonly format?: ContentTranslationInput["format"];
  readonly className?: string | undefined;
  readonly children: (shown: ShownText) => ReactNode;
}

/** Shows `text`, or its translation. Editing, quoting and sending keep using the original. */
export function TranslatedText(props: TranslatedTextProps) {
  const scope = useContext(TranslationContext);
  return scope === null ? (
    <div className={cn("min-w-0", props.className)}>
      {props.children({ text: props.text, translated: false })}
    </div>
  ) : (
    <TranslatableText {...props} scope={scope} />
  );
}

function TranslatableText({
  text,
  format = "markdown",
  className,
  children,
  scope,
}: TranslatedTextProps & { readonly scope: TranslationScope }) {
  const gt = useGT();
  const match = matchProseLanguage(text, scope.targetLanguage);
  const key = translationKey(scope, text, format);
  const entry = useContentTranslationStore((state) => state.entries.get(key));
  const waiting = scope.automatic && match === "other" && entry === undefined;
  const request = (trigger: ContentTranslationInput["trigger"]) =>
    void requestTranslation(scope, text, format, trigger);

  const translation = entry?.translated ?? null;
  const translated = translation !== null && entry?.showOriginal === false;
  const offered = (match === "other" || match === "unknown") && !waiting && entry?.nothing !== true;
  const untouched = entry === undefined;

  return (
    <div
      className={cn("min-w-0", className)}
      ref={(element) => {
        if (element === null || !waiting) return;
        return observeIntersection(element, (observed) => {
          if (observed.isIntersecting) request("auto");
        });
      }}
    >
      <div className="group/translation flex min-w-0 items-start gap-1">
        <div className="min-w-0 flex-1" lang={translated ? scope.targetLanguage : undefined}>
          {children({ text: translated ? translation.text : text, translated })}
        </div>
        {offered && untouched && match === "unknown" ? (
          <span className="flex shrink-0 opacity-0 transition-opacity pointer-coarse:opacity-100 group-focus-within/translation:opacity-100 group-hover/translation:opacity-100 motion-reduce:transition-none">
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt("Translate", { $context: "verb, button" })}
              onClick={() => request("manual")}
            >
              <LanguagesIcon aria-hidden className="size-3" />
            </Button>
          </span>
        ) : null}
      </div>
      {offered && !(untouched && match === "unknown") ? (
        <div
          className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground"
          data-translation-status
        >
          <LanguagesIcon aria-hidden className="size-3 shrink-0" />
          {entry?.pending ? (
            <span>
              <T>Translating…</T>
            </span>
          ) : (
            <>
              {translated ? (
                <span>{translation.complete ? gt("Translated") : gt("Partly translated")}</span>
              ) : null}
              {entry?.failure ? (
                <span className="min-w-0 wrap-anywhere">
                  {entry.failure.detail === null
                    ? gt("Could not translate.")
                    : gt("Could not translate: {detail}", { detail: entry.failure.detail })}
                </span>
              ) : null}
              {translation === null ? (
                <InlineButton tone="muted" onClick={() => request("manual")}>
                  {entry?.failure ? gt("Try again") : gt("Translate", { $context: "verb, button" })}
                </InlineButton>
              ) : (
                <InlineButton tone="muted" onClick={() => showTranslationOriginal(key, translated)}>
                  {translated ? gt("Show original") : gt("Show translation")}
                </InlineButton>
              )}
              {translation !== null && !translation.complete ? (
                <InlineButton tone="muted" onClick={() => request("manual")}>
                  <T>Translate again</T>
                </InlineButton>
              ) : null}
            </>
          )}
        </div>
      ) : null}
    </div>
  );
}
