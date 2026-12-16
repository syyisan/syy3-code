import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("./session", () => ({
  environmentSession: {
    transportSessionAtom: () => Atom.make(AsyncResult.success(Option.some({}))),
  },
}));

const { forwardLocalitiesAtom, forwardPort, SameMachinePortForwardError } =
  await import("./portForwards");

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("forwardPort", () => {
  const environmentId = EnvironmentId.make("env-LoopbackTunnelSameMachineError");
  const remotePort = 3000;
  const ipcPrefix = "Error invoking remote method 'desktop:port-forward-start': ";

  it("preserves a forwarding error whose message mentions the same-machine tag", async () => {
    const message = `Failed to forward port ${remotePort} of environment "${environmentId}".`;
    const error = new Error(`${ipcPrefix}LoopbackTunnelForwardError: ${message}`);
    vi.stubGlobal("window", {
      desktopBridge: { preview: { forwardPort: vi.fn().mockRejectedValue(error) } },
    });

    await expect(forwardPort(environmentId, remotePort)).rejects.toMatchObject({
      message,
      cause: error,
    });
  });

  it("preserves a forwarding error whose message mentions the unavailable tag", async () => {
    const unavailableId = EnvironmentId.make("env-LoopbackTunnelUnavailableError");
    const message = `Failed to forward port ${remotePort} of environment "${unavailableId}".`;
    const error = new Error(`${ipcPrefix}LoopbackTunnelForwardError: ${message}`);
    vi.stubGlobal("window", {
      desktopBridge: { preview: { forwardPort: vi.fn().mockRejectedValue(error) } },
    });

    await expect(forwardPort(unavailableId, remotePort)).rejects.toMatchObject({
      message,
      cause: error,
    });
  });

  it("reports an unavailable environment from Electron IPC as unreachable", async () => {
    const error = new Error(
      `${ipcPrefix}LoopbackTunnelUnavailableError: Environment "${environmentId}" is not connected.`,
    );
    vi.stubGlobal("window", {
      desktopBridge: { preview: { forwardPort: vi.fn().mockRejectedValue(error) } },
    });

    await expect(forwardPort(environmentId, remotePort)).rejects.toMatchObject({
      message: "This environment can't be reached right now. Try again once it reconnects.",
      cause: error,
    });
  });

  it("recognizes the same-machine error from Electron IPC", async () => {
    const error = new Error(
      `${ipcPrefix}LoopbackTunnelSameMachineError: This environment runs on this computer, so localhost:${remotePort} already reaches it.`,
    );
    vi.stubGlobal("window", {
      desktopBridge: { preview: { forwardPort: vi.fn().mockRejectedValue(error) } },
    });

    await expect(forwardPort(environmentId, remotePort)).rejects.toBeInstanceOf(
      SameMachinePortForwardError,
    );
  });
});

describe("forward locality", () => {
  it("probes again after a failed probe instead of staying unknown", async () => {
    vi.useFakeTimers();
    const sharesLoopback = vi
      .fn<() => Promise<boolean>>()
      .mockRejectedValueOnce(new Error("tunnel dial refused"))
      .mockResolvedValue(false);
    vi.stubGlobal("window", { desktopBridge: { preview: { sharesLoopback } } });
    const registry = AtomRegistry.make();
    const environmentId = EnvironmentId.make("env-remote");
    const atom = forwardLocalitiesAtom(JSON.stringify([environmentId]));
    const unmount = registry.mount(atom);

    await vi.advanceTimersByTimeAsync(0);
    expect(sharesLoopback).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(sharesLoopback).toHaveBeenCalledTimes(2);
    expect(registry.get(atom)).toEqual(["remote"]);
    unmount();
  });
});
