import { type ModelSelection, RECOMMENDED_TRANSLATION_MODELS } from "@t3tools/contracts";
import { createModelSelection, selectableProviderOptionChoices } from "@t3tools/shared/model";

import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";

/** The recommended models a ready instance offers with the recommended option, one per model. */
export function recommendedTranslationModels(
  entries: ReadonlyArray<ProviderInstanceEntry>,
): ReadonlyArray<{ readonly name: string; readonly selection: ModelSelection }> {
  return RECOMMENDED_TRANSLATION_MODELS.flatMap(({ driver, model, name, option }) => {
    const entry = entries.find(
      (candidate) =>
        candidate.driverKind === driver &&
        isProviderInstancePickerReady(candidate) &&
        candidate.snapshot.auth.status !== "unauthenticated" &&
        candidate.models
          .find((offered) => offered.slug === model)
          ?.capabilities?.optionDescriptors?.some(
            (descriptor) =>
              descriptor.type === "select" &&
              descriptor.id === option.id &&
              selectableProviderOptionChoices(descriptor).some(({ id }) => id === option.value),
          ) === true,
    );
    return entry === undefined
      ? []
      : [{ name, selection: createModelSelection(entry.instanceId, model, [option]) }];
  });
}
