import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { deriveProviderInstanceEntries } from "../../providerInstances";
import { recommendedTranslationModels } from "./recommendedTranslationModels";

const model = (slug: string, optionId: string, values: string[]): ServerProviderModel => ({
  slug,
  name: slug,
  isCustom: false,
  capabilities: {
    optionDescriptors: [
      {
        id: optionId,
        label: "Effort",
        type: "select",
        options: values.map((id) => ({ id, label: id })),
      },
    ],
  },
});
const provider = (
  instanceId: string,
  driver: string,
  models: ServerProviderModel[],
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-31T00:00:00.000Z",
  models,
  slashCommands: [],
  skills: [],
  ...overrides,
});
const haiku = model("claude-haiku-5-5", "effort", ["low", "high"]);
const luna = model("gpt-6-luna", "reasoningEffort", ["low", "high"]);
const recommended = (...providers: ServerProvider[]) =>
  recommendedTranslationModels(deriveProviderInstanceEntries(providers)).map(
    ({ selection }) => selection,
  );

it("offers each recommended model with its effort from a provider that is ready", () => {
  expect(
    recommended(
      provider("claude-off", "claudeAgent", [haiku], { enabled: false }),
      provider("claude-work", "claudeAgent", [haiku]),
      provider("codex", "codex", [luna]),
    ),
  ).toEqual([
    {
      instanceId: "claude-work",
      model: "claude-haiku-5-5",
      options: [{ id: "effort", value: "high" }],
    },
    {
      instanceId: "codex",
      model: "gpt-6-luna",
      options: [{ id: "reasoningEffort", value: "high" }],
    },
  ]);
});

it.each([
  ["signed out", provider("codex", "codex", [luna], { auth: { status: "unauthenticated" } })],
  ["without the model", provider("codex", "codex", [])],
  [
    "without the effort",
    provider("codex", "codex", [model("gpt-6-luna", "reasoningEffort", ["low"])]),
  ],
  ["another driver", provider("cursor", "cursor", [luna])],
])("leaves out a provider %s", (_name, entry) => {
  expect(recommended(entry)).toEqual([]);
});
