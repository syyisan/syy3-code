import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  connect: vi.fn(),
  submit: vi.fn(),
  token: null as string | null,
  dropsSavedKey: false,
}));

vi.mock("../../connection/onboarding", () => ({ connectPairing: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => state.connect }));
vi.mock("../../environments/primary", () => ({
  pairingLinkDropsSavedKey: () => state.dropsSavedKey,
  peekPairingTokenFromUrl: () => state.token,
  stripPairingTokenFromUrl: () => undefined,
  submitServerAuthCredential: state.submit,
}));
vi.mock("../../hostedPairing", () => ({
  readHostedPairingRequest: () => ({
    host: "backend.example.com",
    token: "one-time",
    label: "",
    serverIdentityKey: "server-key",
  }),
}));

import { HostedPairingRouteSurface, PairingRouteSurface } from "./PairingRouteSurface";

it.each([false, true])(
  "submits a link by itself unless it would stop encrypting this browser (%s)",
  async (dropsSavedKey) => {
    state.submit.mockReset();
    state.submit.mockResolvedValue(undefined);
    state.token = "one-time";
    state.dropsSavedKey = dropsSavedKey;
    const onAuthenticated = vi.fn();
    await using screen = await render(
      <PairingRouteSurface
        auth={{
          policy: "loopback-browser",
          bootstrapMethods: ["one-time-token"],
          sessionMethods: ["browser-session-cookie"],
          sessionCookieName: "t3_session",
        }}
        onAuthenticated={onAuthenticated}
      />,
    );

    if (dropsSavedKey) {
      await expect.element(screen.getByText(/this link has no encryption key/)).toBeVisible();
      expect(state.submit).not.toHaveBeenCalled();
      await screen.getByRole("button", { name: "Continue" }).click();
    }
    await vi.waitFor(() => expect(onAuthenticated).toHaveBeenCalledOnce());
    expect(state.submit).toHaveBeenCalledExactlyOnceWith("one-time");
  },
);

it("sends a link's pairing token only after the user confirms the backend", async () => {
  state.connect.mockReset();
  state.connect.mockResolvedValue(AsyncResult.success(undefined));
  await using screen = await render(<HostedPairingRouteSurface />);

  await expect.element(screen.getByText("https://backend.example.com")).toBeVisible();
  expect(state.connect).not.toHaveBeenCalled();

  await screen.getByRole("button", { name: "Add backend" }).click();
  await vi.waitFor(() =>
    expect(state.connect).toHaveBeenCalledExactlyOnceWith({
      host: "backend.example.com",
      pairingCode: "one-time",
      serverIdentityKey: "server-key",
    }),
  );
});
