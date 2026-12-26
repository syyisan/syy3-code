import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "./rpc/atomRegistry";

const mocks = vi.hoisted(() => ({
  addToast: vi.fn(),
  presentation: undefined as unknown,
  unreachable: undefined as unknown,
}));
vi.mock("./components/ui/toast", () => ({ toastManager: { add: mocks.addToast } }));
vi.mock("./state/server", () => ({ serverEnvironment: {} }));
vi.mock("./state/presentation", () => ({
  environmentPresentations: { presentationAtom: () => mocks.presentation },
  environmentUnreachableAtom: () => mocks.unreachable,
}));

import { startProviderAuthDelivery } from "./providerAuthDelivery";

it("reports a ChatGPT sign-in whose environment turns out not to be on this device", () => {
  const unreachable = Atom.make(false);
  mocks.presentation = Atom.make(null);
  mocks.unreachable = unreachable;
  const delivery = {
    environmentId: "environment-elsewhere",
    instanceId: "codex",
    flowId: "flow",
    callbackUrl: "http://127.0.0.1:1455/auth/callback?code=code",
    returnHash: "",
  };
  const href = `http://localhost:3773/settings/providers#codex-auth=${encodeURIComponent(JSON.stringify(delivery))}`;
  const replaceState = vi.fn();
  vi.stubGlobal("window", { location: new URL(href), history: { state: null, replaceState } });
  using _window = { [Symbol.dispose]: () => vi.unstubAllGlobals() };

  startProviderAuthDelivery();
  expect(replaceState).toHaveBeenCalledWith(null, "", "http://localhost:3773/settings/providers");
  expect(mocks.addToast).not.toHaveBeenCalled();

  appAtomRegistry.set(unreachable, true);
  expect(mocks.addToast).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ type: "error", title: "ChatGPT sign-in couldn't finish" }),
  );
});
