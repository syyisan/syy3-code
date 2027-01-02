import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS, DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it } from "vite-plus/test";

import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { matchComposerModelItems, resolveTypedModelMention } from "./composerModelMentions";

const provider = (instanceId: string): ServerProvider => ({
  instanceId: ProviderInstanceId.make(instanceId),
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
});

const work = ProviderInstanceId.make("codex_work");
const home = ProviderInstanceId.make("codex_home");
const models = [
  { slug: "gpt-5.4", name: "GPT-5.4" },
  { slug: "gpt-5.5", name: "GPT-5.5" },
];

const resolve = (query: string, currentInstanceId: string) =>
  resolveTypedModelMention({
    instanceEntries: deriveProviderInstanceEntries([provider(work), provider(home)]),
    modelOptionsByInstance: new Map([
      [work, models],
      [home, models],
    ]),
    query,
    currentInstanceId: ProviderInstanceId.make(currentInstanceId),
  });

it("takes a full model name that two accounts offer from the account the chat uses", () => {
  expect(resolve("gpt-5.4", home)).toMatchObject({ instanceId: home, model: "gpt-5.4" });
  expect(resolve("gpt-5.4", work)).toMatchObject({ instanceId: work, model: "gpt-5.4" });
});

it("does not guess between accounts the chat does not use, or from part of a name", () => {
  expect(resolve("gpt-5.4", "claudeAgent")).toBe("ambiguous");
  expect(resolve("gpt", home)).toBe("ambiguous");
});

it("excludes a thread's hidden model from @ suggestions while keeping it in picker options", () => {
  const workProvider: ServerProvider = {
    ...provider(work),
    models: [
      { slug: "gpt-5.4", name: "GPT-5.4", isCustom: false, capabilities: null },
      { slug: "gpt-5.5", name: "GPT-5.5", isCustom: false, capabilities: null },
    ],
  };
  const settings = {
    ...DEFAULT_CLIENT_SETTINGS,
    ...DEFAULT_SERVER_SETTINGS,
    providerModelPreferences: {
      [work]: { hiddenModels: ["gpt-5.4"], modelOrder: [] },
    },
  };
  const modelOptionsByInstance = getCustomModelOptionsByInstance(
    settings,
    [workProvider],
    work,
    "gpt-5.4",
    { keepHiddenSelection: true },
  );
  expect(modelOptionsByInstance.get(work)?.map((option) => option.slug)).toEqual([
    "gpt-5.4",
    "gpt-5.5",
  ]);
  const items = matchComposerModelItems({
    instanceEntries: deriveProviderInstanceEntries([workProvider]),
    modelOptionsByInstance,
    query: "gpt",
  });
  expect(items.map((item) => item.model)).toEqual(["gpt-5.5"]);
});
