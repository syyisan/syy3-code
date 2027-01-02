import { rankComposerModelMentions } from "@t3tools/client-runtime/composer-model-mentions";
import type { ModelSelection, ProviderInstanceId } from "@t3tools/contracts";
import { isLineReferenceQuery } from "@t3tools/shared/composerTrigger";
import { createModelSelection } from "@t3tools/shared/model";

import { isProviderInstancePickerReady, type ProviderInstanceEntry } from "../../providerInstances";
import type { ComposerCommandItem } from "./ComposerCommandMenu";
import { getDisplayModelName, type ModelEsque } from "./providerIconUtils";

type ComposerModelItem = Extract<ComposerCommandItem, { type: "model" }>;

export function matchComposerModelItems(input: {
  readonly instanceEntries: ReadonlyArray<ProviderInstanceEntry>;
  readonly modelOptionsByInstance: ReadonlyMap<ProviderInstanceId, ReadonlyArray<ModelEsque>>;
  readonly query: string;
}): ComposerModelItem[] {
  const candidates: Array<{ entry: ProviderInstanceEntry; option: ModelEsque }> = [];
  for (const entry of input.instanceEntries) {
    if (!isProviderInstancePickerReady(entry)) continue;
    for (const option of input.modelOptionsByInstance.get(entry.instanceId) ?? []) {
      // The picker hides legacy models by default; skip them so they don't fill the result cap.
      // It also keeps the thread's own model listed after the user hides it.
      if (option.isLegacy || option.isUnavailable || option.isHidden) continue;
      candidates.push({ entry, option });
    }
  }

  return rankComposerModelMentions(candidates, input.query, ({ entry, option }) => ({
    name: option.name,
    slug: option.slug,
    ...(option.shortName ? { shortName: option.shortName } : {}),
    ...(option.subProvider ? { subProvider: option.subProvider } : {}),
    driverKind: entry.driverKind,
    providerDisplayName: entry.displayName,
  })).map(({ candidate: { entry, option }, searchText }) => ({
    id: `model:${entry.instanceId}:${option.slug}`,
    type: "model",
    instanceId: entry.instanceId,
    model: option.slug,
    driverKind: entry.driverKind,
    providerDisplayName: entry.displayName,
    acpRegistryAgentId: entry.acpRegistryAgentId,
    acpRegistryIconUrl: entry.acpRegistryIconUrl,
    label: getDisplayModelName(option),
    description: option.subProvider ?? entry.displayName,
    modelSearchText: searchText,
  }));
}

// `src/app.ts`, `README.md` and `table.tsx:12`, but not a version such as `gpt-5.4`.
const namesPath = (query: string) =>
  /[\\/]|\.[a-z]\w*\W*$/iu.test(query) || isLineReferenceQuery(query);

/**
 * The one model a typed `@` name stands for; undefined when it reads as a file instead. A full
 * model name that several accounts offer means the one the chat already uses.
 */
export function resolveTypedModelMention(
  input: Parameters<typeof matchComposerModelItems>[0] & {
    readonly currentInstanceId: ProviderInstanceId;
  },
): ModelSelection | "ambiguous" | "unavailable" | undefined {
  const matches = matchComposerModelItems(input);
  const exact = matches.filter((item) => item.model.toLowerCase() === input.query.toLowerCase());
  const current = exact.filter((item) => item.instanceId === input.currentInstanceId);
  const [match, ...others] = current.length > 0 ? current : exact.length > 0 ? exact : matches;
  if (!match) return namesPath(input.query) ? undefined : "unavailable";
  return others.length > 0 ? "ambiguous" : createModelSelection(match.instanceId, match.model);
}
