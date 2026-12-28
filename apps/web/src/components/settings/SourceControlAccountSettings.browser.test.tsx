import { EnvironmentId } from "@t3tools/contracts";
import { getTranslationsSnapshot, GTProvider } from "gt-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const broadcast = vi.hoisted(() => ({ enabled: false }));
vi.mock(import("../../hooks/useBroadcastMode"), async (original) => ({
  ...(await original()),
  useBroadcastModeEnabled: () => broadcast.enabled,
}));

import { SourceControlAccountSettings } from "./SourceControlAccountSettings";
import { DiscoveryItemRow } from "./SourceControlSettings";

const account = "demo-user";
const label = "Toggle source control account visibility";

function renderAccount() {
  const definition = sourceControlClients.find("github");
  if (!definition?.credentials) throw new Error("GitHub credentials are required for this test");
  return render(
    <AppAtomRegistryProvider>
      <SourceControlAccountSettings
        environmentId={EnvironmentId.make("account-visibility-test")}
        definition={definition}
        credentials={definition.credentials}
        auth={{
          status: "authenticated",
          account: Option.some(account),
          host: Option.some("github.com"),
          detail: Option.none(),
          accounts: [{ host: "github.com", account, active: true, authenticated: true }],
        }}
        onSaved={vi.fn()}
      />
    </AppAtomRegistryProvider>,
  );
}

it("announces the account only while its name is revealed", async () => {
  broadcast.enabled = false;
  await using screen = await renderAccount();
  const toggle = screen.getByRole("button", { name: label, exact: true });
  await expect.element(toggle).toHaveAccessibleName(label);
  await userEvent.click(toggle);

  const revealed = screen.getByRole("button", { pressed: true }).last();
  await expect.element(revealed).toHaveAccessibleName(`${label}: ${account}`);
  await userEvent.click(revealed);

  await expect.element(toggle).toHaveAccessibleName(label);
  await expect.element(toggle).not.toHaveTextContent(account);
});

it("keeps the account hidden in Broadcast mode", async () => {
  broadcast.enabled = true;
  await using screen = await renderAccount();
  await userEvent.click(screen.getByRole("button", { name: "Reveal GitHub accounts" }));

  expect(document.body.innerHTML).not.toContain(account);
});

it("names the Git availability switch in the UI language", async () => {
  const translations = await getTranslationsSnapshot("de");
  await using screen = await render(
    <GTProvider locale="de" translations={translations}>
      <DiscoveryItemRow
        item={{
          kind: "git",
          implemented: true,
          label: "Git",
          status: "available",
          version: Option.some("2.47.0"),
          installHint: "Install Git",
          detail: Option.none(),
        }}
      />
    </GTProvider>,
  );
  await expect.element(screen.getByRole("switch")).toHaveAccessibleName("Verfügbarkeit von Git");
});
