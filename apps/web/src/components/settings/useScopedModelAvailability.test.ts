import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import type { ScopedSettingsTarget } from "./scopedSettings";
import { targetsLackingModel } from "./useScopedModelAvailability";

const codex = ProviderInstanceId.make("codex");
const provider = (models: readonly string[]): ServerProvider => ({
  instanceId: codex,
  driver: ProviderDriverKind.make("codex"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-26T00:00:00.000Z",
  models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
  slashCommands: [],
  skills: [],
});
const target = (id: string): ScopedSettingsTarget => ({
  environmentId: EnvironmentId.make(id),
  label: id,
  projectId: null,
  settings: DEFAULT_SERVER_SETTINGS,
  sources: {} as ScopedSettingsTarget["sources"],
});

it("finds the environments without the picked model, and lets a reset reach all of them", () => {
  const providers = new Map([
    ["full", [provider(["gpt-small", "gpt-big"])]],
    ["limited", [provider(["gpt-small"])]],
  ]);
  const targets = [target("full"), target("limited")];
  const lacking = (selection: { instanceId: ProviderInstanceId; model: string } | null) =>
    targetsLackingModel(targets, targets[0]!, { defaultModelSelection: selection }, (id) =>
      providers.get(id),
    ).map(({ label }) => label);

  expect(lacking({ instanceId: codex, model: "gpt-big" })).toEqual(["limited"]);
  expect(lacking({ instanceId: codex, model: "gpt-small" })).toEqual([]);
  expect(lacking(null)).toEqual([]);
});
