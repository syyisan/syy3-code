import { modelSelectionsEqual } from "@t3tools/shared/model";
import { resolveContentTranslationModelSelection } from "@t3tools/shared/serverSettings";
import { T, useGT, useLocale, Var } from "gt-react";

import {
  readingLanguage,
  TRANSLATION_LANGUAGES,
  translationLanguageLabel,
} from "../translation/translationLanguages";
import { Button } from "../ui/button";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { OwnTextModelRow } from "./OwnTextModelRow";
import { recommendedTranslationModels } from "./recommendedTranslationModels";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  useScopedSettings,
  useScopedSettingsMixed,
  useUpdateScopedSettings,
} from "./useScopedSettings";

export function ContentTranslationSettings() {
  const gt = useGT();
  const locale = useLocale();
  const setting = useSearchableSetting();
  const { connectedEnvironments } = useSettingsScope();
  const settings = useScopedSettings();
  const mixedEnabled = useScopedSettingsMixed(["contentTranslationEnabled"]);
  const updateSettings = useUpdateScopedSettings();

  if (connectedEnvironments.length === 0) return null;
  const unsupported = connectedEnvironments.filter(
    (environment) => environment.serverConfig?.environment.capabilities.contentTranslation !== true,
  );
  if (unsupported.length > 0) {
    return (
      <SettingsSection id="translation" title={gt("Translation")}>
        <p className="px-4 py-3 text-xs text-muted-foreground">
          {gt("Update {environments} to translate pull requests and issues.", {
            environments: unsupported.map((environment) => environment.label).join(", "),
          })}
        </p>
      </SettingsSection>
    );
  }

  const language = settings.contentTranslationLanguage;
  const interfaceLabel = gt("Interface language ({language})", {
    language: translationLanguageLabel(readingLanguage(null, locale), locale),
  });
  const languages = [
    ...TRANSLATION_LANGUAGES,
    ...(language === null || TRANSLATION_LANGUAGES.includes(language) ? [] : [language]),
  ]
    .map((code) => ({ code, label: translationLanguageLabel(code, locale) }))
    .toSorted((left, right) => left.label.localeCompare(right.label, locale));

  return (
    <SettingsSection id="translation" title={gt("Translation")}>
      <SettingsRow
        serverScoped
        settingKeys={["contentTranslationEnabled"]}
        mixed={mixedEnabled}
        {...setting("content-translation")}
        description={gt(
          "Translate pull requests and issues into your language when you open them. Their text goes to the translation model's provider and uses your plan or credits there. When off, you can still translate one text at a time.",
        )}
        control={
          <Switch
            mixed={mixedEnabled}
            checked={mixedEnabled ? false : settings.contentTranslationEnabled}
            onCheckedChange={(checked) =>
              updateSettings({ contentTranslationEnabled: Boolean(checked) })
            }
            aria-label={gt("Translate automatically")}
          />
        }
      />
      <SettingsRow
        serverScoped
        settingKeys={["contentTranslationLanguage"]}
        {...setting("content-translation-language")}
        description={gt("Text already in this language stays as it is.")}
        control={
          <Select
            value={language ?? "interface"}
            onValueChange={(value) => {
              if (value) {
                updateSettings({
                  contentTranslationLanguage: value === "interface" ? null : value,
                });
              }
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-full sm:w-56"
              aria-label={gt("Translation language")}
            >
              <SelectValue>
                {language === null ? interfaceLabel : translationLanguageLabel(language, locale)}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              <SelectItem value="interface">{interfaceLabel}</SelectItem>
              {languages.map(({ code, label }) => (
                <SelectItem key={code} value={code}>
                  {label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />
      <OwnTextModelRow
        settingKey="contentTranslationModelSelection"
        searchId="content-translation-model"
        resolveSelection={resolveContentTranslationModelSelection}
        title={gt("Translation model")}
        description={gt("When off, uses the text generation model.")}
        switchLabel={gt("Use a separate translation model")}
        notSavedTitle={gt("Translation model not saved")}
      >
        {({ entries, own, choose }) => {
          const recommended = recommendedTranslationModels(entries);
          return (
            <div className="flex flex-wrap items-center gap-2 pb-3 text-xs text-muted-foreground">
              {recommended.length === 0 ? (
                <T>Translation does not need a large model. A smaller, cheaper one is enough.</T>
              ) : (
                <>
                  <T>Recommended:</T>
                  {recommended.map(({ name, selection }) => (
                    <Button
                      key={name}
                      size="xs"
                      variant="outline"
                      aria-pressed={own !== null && modelSelectionsEqual(own, selection)}
                      onClick={() => choose(selection)}
                    >
                      <T>
                        <Var>{name}</Var>, high effort
                      </T>
                    </Button>
                  ))}
                </>
              )}
            </div>
          );
        }}
      </OwnTextModelRow>
    </SettingsSection>
  );
}
