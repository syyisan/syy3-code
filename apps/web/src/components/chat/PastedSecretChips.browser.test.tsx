import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { SecretDestination } from "./PastedSecretChips";

const local = EnvironmentId.make("environment-local");
const remote = EnvironmentId.make("environment-remote");

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  usePrimaryEnvironmentId: () => local,
  useEnvironmentLabel: (id) => (id === remote ? "Build server" : "This computer"),
}));

it("names the machine a key goes to only when it is another one", async () => {
  await using screen = await render(<SecretDestination environmentId={remote} />);
  expect(screen.container.textContent).toBe("The key is saved on Build server.");
  await screen.rerender(<SecretDestination environmentId={local} />);
  expect(screen.container.textContent).toBe("");
});
