import { EnvironmentId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const env = vi.hoisted(() => ({ isElectron: true }));
const state = vi.hoisted(() => ({
  openExternal: vi.fn(),
  readEnvironment: vi.fn(),
  readEnvironmentScope: vi.fn(),
  readForwardLocality: vi.fn(),
  canForwardPorts: vi.fn(),
  forwardPort: vi.fn(),
  resolveReachableExternalServerUrl: vi.fn(),
  tunnelsEnvironmentLoopback: vi.fn(),
}));

vi.mock("~/env", () => env);
vi.mock("~/localApi", () => ({
  readLocalApi: () => ({ shell: { openExternal: state.openExternal } }),
}));
vi.mock("~/state/environments", () => ({
  readEnvironment: state.readEnvironment,
}));
vi.mock("~/state/session", () => ({
  readEnvironmentScope: state.readEnvironmentScope,
}));
vi.mock("~/state/portForwards", async (original) => ({
  ...(await original()),
  canForwardPorts: state.canForwardPorts,
  readForwardLocality: state.readForwardLocality,
  forwardPort: state.forwardPort,
}));
vi.mock("./browserTargetResolver", () => ({
  resolveReachableExternalServerUrl: state.resolveReachableExternalServerUrl,
  tunnelsEnvironmentLoopback: state.tunnelsEnvironmentLoopback,
}));

const { SameMachinePortForwardError } = await import("~/state/portForwards");
const { openInSystemBrowser } = await import("./openInSystemBrowser");

const remoteEnvironmentId = EnvironmentId.make("env-remote");
const connectedRemoteEnvironment = {
  connection: { phase: "connected" },
  entry: { target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" } },
  serverConfig: null,
};

describe("openInSystemBrowser", () => {
  beforeEach(() => {
    env.isElectron = true;
    state.openExternal.mockReset().mockResolvedValue(undefined);
    state.readEnvironment.mockReset().mockReturnValue(connectedRemoteEnvironment);
    state.readEnvironmentScope.mockReset().mockReturnValue(true);
    state.readForwardLocality.mockReset().mockReturnValue("pending");
    state.canForwardPorts.mockReset().mockReturnValue(true);
    state.forwardPort
      .mockReset()
      .mockImplementation(async (environmentId: EnvironmentId, remotePort: number) => ({
        environmentId,
        remotePort,
        localPort: 45000,
      }));
    state.resolveReachableExternalServerUrl.mockReset();
    state.tunnelsEnvironmentLoopback.mockReset().mockReturnValue(true);
  });

  it("opens directly when a cold-probe forward reveals the environment shares loopback", async () => {
    state.forwardPort.mockRejectedValueOnce(
      new SameMachinePortForwardError({ remotePort: 3000, cause: new Error("same machine") }),
    );

    await openInSystemBrowser("http://localhost:3000/app", remoteEnvironmentId);

    expect(state.forwardPort).toHaveBeenCalledWith(remoteEnvironmentId, 3000);
    expect(state.openExternal).toHaveBeenCalledExactlyOnceWith("http://localhost:3000/app");
  });

  it("opens directly without forwarding when locality is already known to be local", async () => {
    state.readForwardLocality.mockReturnValue("local");

    await openInSystemBrowser("http://localhost:3000/app", remoteEnvironmentId);

    expect(state.forwardPort).not.toHaveBeenCalled();
    expect(state.openExternal).toHaveBeenCalledExactlyOnceWith("http://localhost:3000/app");
  });

  it("refuses a remote localhost URL when port forwarding is unavailable", async () => {
    state.canForwardPorts.mockReturnValue(false);

    await expect(
      openInSystemBrowser("http://localhost:3000/app", remoteEnvironmentId),
    ).rejects.toThrow("localhost:3000");

    expect(state.openExternal).not.toHaveBeenCalled();
    expect(state.readForwardLocality).not.toHaveBeenCalled();
  });

  it.each(["http://[::]:8000/docs", "http://app.localhost:8000/docs"])(
    "forwards %s, which a remote server printed",
    async (url) => {
      await openInSystemBrowser(url, remoteEnvironmentId);

      expect(state.forwardPort).toHaveBeenCalledWith(remoteEnvironmentId, 8000);
      expect(state.openExternal).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/^http:\/\/(?:localhost|127\.0\.0\.1):45000\/docs$/),
      );
    },
  );

  it("skips reading environment state for non-loopback URLs", async () => {
    await openInSystemBrowser("https://example.com/docs", remoteEnvironmentId);

    expect(state.readEnvironment).not.toHaveBeenCalled();
    expect(state.readEnvironmentScope).not.toHaveBeenCalled();
    expect(state.readForwardLocality).not.toHaveBeenCalled();
    expect(state.openExternal).toHaveBeenCalledExactlyOnceWith("https://example.com/docs");
  });
});
