import { EnvironmentId } from "@t3tools/contracts";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const command = vi.hoisted(() => vi.fn());

vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => command) as never,
}));
vi.mock(import("../../state/sourceControl"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    sourceControlEnvironment: {
      ...actual.sourceControlEnvironment,
      startSignIn: { permissionAtom: () => Atom.make(true) } as never,
    },
  };
});
vi.mock(import("../../hooks/useSettings"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useClientSettings: ((select: (settings: { timestampFormat: string }) => unknown) =>
      select({ timestampFormat: "24-hour" })) as never,
  };
});

import { SourceControlAppSignInSettings } from "./SourceControlAppSignInSettings";

it("shows when the sign-in code expires in the Time format setting", async () => {
  const definition = sourceControlClients.find("github")!;
  command.mockResolvedValueOnce(
    AsyncResult.success({
      userCode: "ABCD-1234",
      verificationUri: "https://example.test/device",
      expiresAt: new Date(2026, 0, 2, 13, 5).getTime(),
    }),
  );
  command.mockReturnValue(new Promise(() => {}));
  await using screen = await render(
    <SourceControlAppSignInSettings
      environmentId={EnvironmentId.make("local")}
      definition={definition}
      appSignIn={definition.credentials!.appSignIn!}
      account={null}
      onChanged={() => {}}
    />,
  );

  await screen.getByRole("button", { name: "Sign in with GitHub" }).click();

  await expect.element(screen.getByText(/code expires at 13:05/)).toBeVisible();
});
