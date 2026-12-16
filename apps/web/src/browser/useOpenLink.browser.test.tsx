import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";

const remoteEnvironmentId = EnvironmentId.make("env-remote");
const localEnvironmentId = EnvironmentId.make("env-local");
const remoteThreadRef: ScopedThreadRef = {
  environmentId: remoteEnvironmentId,
  threadId: ThreadId.make("thread-remote"),
};
const localThreadRef: ScopedThreadRef = {
  environmentId: localEnvironmentId,
  threadId: ThreadId.make("thread-local"),
};

const remoteEnvironment = {
  connection: { phase: "connected" },
  entry: { target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" } },
  serverConfig: null,
};
const localEnvironment = {
  connection: { phase: "connected" },
  entry: { target: { _tag: "PrimaryConnectionTarget" } },
  serverConfig: null,
};

const state = vi.hoisted(() => ({
  openPreview: vi.fn(),
  openExternal: vi.fn(),
  useEnvironment: vi.fn(),
  readEnvironment: vi.fn(),
  useEnvironmentScope: vi.fn(),
  readEnvironmentScope: vi.fn(),
  useForwardLocality: vi.fn(),
  readForwardLocality: vi.fn(),
  forwardPort: vi.fn(),
}));

vi.mock(import("~/env"), async (original) => ({ ...(await original()), isElectron: true }));
vi.mock(import("~/localApi"), async (original) => ({
  ...(await original()),
  readLocalApi: () => ({ shell: { openExternal: state.openExternal } }) as never,
}));
vi.mock(import("~/hooks/useSettings"), async (original) => ({
  ...(await original()),
  ensureClientSettingsHydrated: async () => undefined,
  getClientSettings: () => ({ browserLinkTarget: "system" }) as never,
}));
vi.mock(import("~/state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.openPreview) as never,
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: state.useEnvironment as never,
  readEnvironment: state.readEnvironment as never,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: state.useEnvironmentScope as never,
  readEnvironmentScope: state.readEnvironmentScope as never,
}));
vi.mock(import("~/state/portForwards"), async (original) => ({
  ...(await original()),
  canForwardPorts: () => true,
  useForwardLocality: state.useForwardLocality as never,
  readForwardLocality: state.readForwardLocality as never,
  forwardPort: state.forwardPort as never,
}));

import { useOpenLink } from "./useOpenLink";

function environmentFor(environmentId: EnvironmentId | null) {
  if (environmentId === remoteEnvironmentId) return remoteEnvironment;
  if (environmentId === localEnvironmentId) return localEnvironment;
  return null;
}

function setup() {
  state.openPreview.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.openExternal.mockReset().mockResolvedValue(undefined);
  state.useEnvironment.mockReset().mockImplementation(environmentFor);
  state.readEnvironment.mockReset().mockImplementation(environmentFor);
  state.useEnvironmentScope.mockReset().mockReturnValue(true);
  state.readEnvironmentScope.mockReset().mockReturnValue(true);
  state.useForwardLocality.mockReset().mockReturnValue("remote");
  state.readForwardLocality.mockReset().mockReturnValue("remote");
  state.forwardPort
    .mockReset()
    .mockImplementation(async (environmentId: EnvironmentId, remotePort: number) => ({
      environmentId,
      remotePort,
      localPort: 45000,
    }));
}

function LinkHarness(props: {
  readonly threadRef: ScopedThreadRef | null | undefined;
  readonly url: string;
  readonly clickThreadRef?: ScopedThreadRef;
}) {
  const openLink = useOpenLink(props.threadRef);
  return (
    <button
      type="button"
      onClick={() => {
        void openLink(
          props.url,
          props.clickThreadRef ? { threadRef: props.clickThreadRef } : undefined,
        );
      }}
    >
      Open link
    </button>
  );
}

it("does not read or subscribe to environment state on render before a link is opened", async () => {
  setup();
  await using screen = await render(
    <LinkHarness threadRef={remoteThreadRef} url="http://localhost:3000/docs" />,
  );

  expect(state.useEnvironment).not.toHaveBeenCalled();
  expect(state.useEnvironmentScope).not.toHaveBeenCalled();
  expect(state.useForwardLocality).not.toHaveBeenCalled();
  expect(state.readEnvironment).not.toHaveBeenCalled();
  expect(state.readEnvironmentScope).not.toHaveBeenCalled();
  expect(state.readForwardLocality).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole("button", { name: "Open link" }));
  await vi.waitFor(() =>
    expect(state.openExternal).toHaveBeenCalledWith("http://localhost:45000/docs"),
  );
  expect(state.readEnvironment).toHaveBeenCalledWith(remoteEnvironmentId);
  expect(state.forwardPort).toHaveBeenCalledWith(remoteEnvironmentId, 3000);
});

it("uses the call-time options.threadRef environment when opening a remote localhost link", async () => {
  setup();
  await using screen = await render(
    <LinkHarness
      threadRef={undefined}
      clickThreadRef={remoteThreadRef}
      url="http://localhost:3000/docs?x=1#top"
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: "Open link" }));
  await vi.waitFor(() =>
    expect(state.openExternal).toHaveBeenCalledWith("http://localhost:45000/docs?x=1#top"),
  );
  expect(state.forwardPort).toHaveBeenCalledWith(remoteEnvironmentId, 3000);
  expect(state.openExternal).not.toHaveBeenCalledWith("http://localhost:3000/docs?x=1#top");
});

it("prefers call-time options.threadRef over the hook-time threadRef", async () => {
  setup();
  await using screen = await render(
    <LinkHarness
      threadRef={localThreadRef}
      clickThreadRef={remoteThreadRef}
      url="http://localhost:3000/app"
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: "Open link" }));
  await vi.waitFor(() =>
    expect(state.openExternal).toHaveBeenCalledWith("http://localhost:45000/app"),
  );
  expect(state.forwardPort).toHaveBeenCalledWith(remoteEnvironmentId, 3000);
});
