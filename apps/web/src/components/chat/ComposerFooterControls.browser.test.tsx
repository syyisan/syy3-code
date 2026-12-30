import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { useComposerDraftStore } from "../../composerDraftStore";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { ComposerModelPicker } from "./ComposerFooterControls";

it("adds a model to a multi-model send with the options last chosen for it", async () => {
  const instanceId = ProviderInstanceId.make("codex");
  const models = ["first", "second"].map((slug) => ({
    slug,
    name: `${slug} model`,
    isCustom: false,
    capabilities: {},
  }));
  const entries = deriveProviderInstanceEntries([
    {
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00.000Z",
      models,
      slashCommands: [],
      skills: [],
    },
  ]);
  const options = [{ id: "reasoningEffort", value: "high" }];
  const before = useComposerDraftStore.getState();
  using _store = { [Symbol.dispose]: () => useComposerDraftStore.setState(before, true) };
  useComposerDraftStore.setState({
    stickyOptionsByModelByProvider: { [instanceId]: { second: options } },
  });
  const onMultipleModelSelectionsChange = vi.fn();
  const first = { instanceId, model: "first" };
  await using screen = await render(
    <ComposerModelPicker
      environmentId={null}
      activeInstanceId={instanceId}
      model="first"
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={new Map([[instanceId, models]])}
      multipleModelsEnabled
      multipleModelSelections={null}
      onMultipleModelSelectionsChange={onMultipleModelSelectionsChange}
      selectedModelSelection={first}
      onProviderModelSelect={() => {}}
    />,
  );
  await screen.getByRole("button", { name: "first model", exact: true }).click();
  await userEvent.keyboard("{Shift>}");
  try {
    await page.getByRole("option", { name: /second model/ }).click();
  } finally {
    await userEvent.keyboard("{/Shift}");
  }
  expect(onMultipleModelSelectionsChange).toHaveBeenCalledWith([
    first,
    { instanceId, model: "second", options },
  ]);
});
