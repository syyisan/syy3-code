import { RegistryContext } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionTransientError,
  serverKeyMismatchError,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../test/render";

const mocks = vi.hoisted(() => ({
  add: vi.fn(() => "toast-1"),
  close: vi.fn(),
}));

const environment = {
  environmentId: EnvironmentId.make("environment-1"),
  label: "Host",
  entry: { enabled: true, target: { _tag: "PrimaryConnectionTarget" }, profile: Option.none() },
  connection: { phase: "reconnecting" },
  serverConfig: null,
};

vi.mock("~/state/environments", () => ({
  usePrimaryEnvironment: () => environment,
  useRelayEnvironmentDiscovery: () => ({ environments: new Map() }),
}));
vi.mock("~/connection/catalog", () => ({
  environmentCatalog: { stateAtom: () => stateAtom },
}));
vi.mock("~/state/server", () => ({
  serverEnvironment: { updateStateAtom: () => updateAtom },
}));
vi.mock("./ui/toast", () => ({
  stackedThreadToast: vi.fn(),
  toastManager: { add: mocks.add, close: mocks.close },
}));

import { SavedKeyNotice } from "./SavedKeyNotice";
import { ConnectionDiagnosisHeadline } from "./settings/ConnectionDiagnosisDetails";

const silent = new ConnectionTransientError({
  reason: "transport",
  detail: "No answer.",
  hop: "server",
  savedKey: "browser",
});

const stateAtom = Atom.make<AsyncResult.AsyncResult<SupervisorConnectionState>>(
  AsyncResult.initial(),
);
const updateAtom = Atom.make<{ readonly status: string }>({ status: "idle" });
let registry = AtomRegistry.make();

const show = (state: Partial<SupervisorConnectionState>, updating = false) =>
  act(() => {
    registry.set(stateAtom, AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, ...state }));
    registry.set(updateAtom, { status: updating ? "running" : "idle" });
  });

const renderSurfaces = () => {
  mocks.add.mockClear();
  mocks.close.mockClear();
  registry = AtomRegistry.make();
  return render(
    <RegistryContext value={registry}>
      <SavedKeyNotice />
      <ConnectionDiagnosisHeadline environment={environment as never} />
    </RegistryContext>,
    { router: false },
  );
};

const HELP = "open it in this browser";
const retrying = (attempt: number) =>
  ({ phase: attempt % 2 ? "backoff" : "connecting", attempt, lastFailure: silent }) as const;

it("explains a saved key once the server has been away for a minute, until it connects", async () => {
  using _timers = fakeTimers();
  await using screen = await renderSurfaces();
  await show(retrying(1));
  await act(() => vi.advanceTimersByTime(59_000));
  await show(retrying(6));
  expect(mocks.add).not.toHaveBeenCalled();
  expect(screen.container.textContent).toContain("did not answer");
  expect(screen.container.textContent).not.toContain(HELP);

  await act(() => vi.advanceTimersByTime(1_000));
  await show(retrying(7));
  expect(mocks.add).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ description: expect.stringContaining(HELP) }),
  );
  expect(screen.container.textContent).toContain(HELP);
  expect(mocks.close).not.toHaveBeenCalled();

  await show({ phase: "connected" });
  expect(mocks.close).toHaveBeenCalledExactlyOnceWith("toast-1");
});

it("does not count the time an update from this app takes", async () => {
  using _timers = fakeTimers();
  await using screen = await renderSurfaces();
  await show(retrying(1), true);
  await act(() => vi.advanceTimersByTime(300_000));
  expect(mocks.add).not.toHaveBeenCalled();
  expect(screen.container.textContent).not.toContain(HELP);

  await show(retrying(9));
  expect(mocks.add).not.toHaveBeenCalled();
  await act(() => vi.advanceTimersByTime(60_000));
  expect(mocks.add).toHaveBeenCalledOnce();
});

it("explains a changed key at once", async () => {
  await using screen = await renderSurfaces();
  await show({
    phase: "blocked",
    attempt: 1,
    lastFailure: serverKeyMismatchError({ host: "Host", holder: "browser" }),
  });
  expect(mocks.add).toHaveBeenCalledOnce();
  expect(screen.container.textContent).toContain(HELP);
});
