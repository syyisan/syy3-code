import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { replaceHiddenModel } from "./listedModels.ts";

const instanceId = ProviderInstanceId.make("codex");
const provider: ServerProvider = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  status: "ready",
  version: null,
  auth: { status: "authenticated" },
  checkedAt: "2026-01-01T00:00:00Z",
  models: ["hidden", "shown"].map((slug) => ({
    slug,
    name: slug,
    isCustom: false,
    capabilities: null,
  })),
  slashCommands: [],
  skills: [],
};
const settings = (customModels: ReadonlyArray<string> = []): ServerSettings => ({
  ...DEFAULT_SERVER_SETTINGS,
  providerModelPreferences: { [instanceId]: { hiddenModels: ["hidden", "typed"], modelOrder: [] } },
  providerInstances: {
    [instanceId]: {
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      config: { customModels },
    },
  },
});
const replace = (source: ServerSettings, model: string) =>
  replaceHiddenModel({ settings: source, providers: [provider] }, null, { instanceId, model })
    ?.model;

it("replaces a hidden default with a model that is still shown", () => {
  expect(replace(settings(), "hidden")).toBe("shown");
  expect(replace(settings(), "shown")).toBe("shown");
});

it("keeps a hidden default saved as a custom model before the provider reports it", () => {
  expect(replace(settings(["typed"]), "typed")).toBe("typed");
  expect(replace(settings(), "typed")).toBe("shown");
});
