import { EnvironmentId } from "@t3tools/contracts";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { SourceControlTokenSettings } from "./SourceControlTokenSettings";

it("does not take an inherited property for a token saved for the typed host", async () => {
  const definition = sourceControlClients.find("github");
  if (!definition?.credentials) throw new Error("GitHub credentials are required for this test");
  await using screen = await render(
    <AppAtomRegistryProvider>
      <SourceControlTokenSettings
        environmentId={EnvironmentId.make("token-host-test")}
        definition={definition}
        credentials={definition.credentials}
        onSaved={vi.fn()}
      />
    </AppAtomRegistryProvider>,
  );
  const host = screen.getByLabelText("Host");
  await userEvent.fill(host, "constructor");

  await expect.element(host).toHaveValue("constructor");
  await expect.element(screen.getByRole("button", { name: "Remove" })).not.toBeInTheDocument();
});
