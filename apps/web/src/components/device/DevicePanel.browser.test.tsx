import {
  EnvironmentId,
  ThreadId,
  type DeviceServiceState,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import type { ReactNode } from "react";
import { page } from "vite-plus/test/browser";
import { describe, expect, it, vi } from "vite-plus/test";

import type { RightPanelSurface } from "~/rightPanelStore";

import { act, render } from "../../../test/render";

import { DevicePanel } from "./DevicePanel";
import "~/index.css";

type CommandResult =
  | { _tag: "Success"; value: { hostId: string; deviceId: string } }
  | { _tag: "Failure"; cause: unknown };
const mocks = vi.hoisted(() => ({
  open: vi.fn<(request: unknown) => Promise<CommandResult>>(),
  close: vi.fn<(request: unknown) => Promise<CommandResult>>(),
  list: vi.fn<(request: unknown) => Promise<CommandResult>>(),
  shutdown: vi.fn<(request: unknown) => Promise<CommandResult>>(),
  confirm: vi.fn<(message: string, options?: unknown) => Promise<boolean>>(),
  permission: { stop: true },
  openDevice: vi.fn(),
  closeSurface: vi.fn(),
  closeStoppedDevice: vi.fn(),
}));
const phone = {
  hostId: "local",
  id: "phone",
  name: "Phone",
  platform: "ios",
  version: "iOS 19",
  booted: false,
  physical: false,
} as const;
const deviceState: DeviceServiceState = {
  hosts: [
    {
      id: "local",
      kind: "local",
      label: "This Mac",
      platforms: [{ platform: "ios", available: true }],
      hubInstalled: true,
      agentDeviceInstalled: true,
    },
  ],
  hostStatus: "ready",
  hostStatuses: { local: { status: "ready" } },
  devices: [phone],
  sessions: [
    {
      threadId: ThreadId.make("thread-1"),
      hostId: "local",
      deviceId: "phone",
      platform: "ios",
      openedAt: "2026-01-01T00:00:00.000Z",
    },
  ],
  onboardingCompleted: true,
  agentAccessEnabled: true,
  hubBasePath: "/api/device-hub",
  revision: 1,
};
let currentState = deviceState;
// One probe per environment, however many views mount it; each probe sends one list.
vi.mock("~/state/device", async () => {
  const Effect = await import("effect/Effect");
  const { AsyncResult, Atom } = await import("effect/reactivity");
  const mayStop = Atom.make(true);
  const mayNotStop = Atom.make(false);
  return {
    deviceEnvironment: {
      list: "list",
      open: "open",
      close: "close",
      shutdown: {
        permissionAtom: () => (mocks.permission.stop ? mayStop : mayNotStop),
      },
    },
    deviceHostProbeAtom: Atom.family((environmentId: string) =>
      Atom.make(() => Effect.promise(() => mocks.list({ environmentId, input: {} }))),
    ),
    NO_DEVICE_PROBE_ATOM: Atom.make(AsyncResult.initial<void, never>()),
    useDeviceState: () => ({ state: currentState, loaded: true }),
  };
});
vi.mock("~/state/use-atom-command", () => ({
  useAtomCommand: (command: string | object) =>
    command === "open"
      ? mocks.open
      : command === "close"
        ? mocks.close
        : command === "list"
          ? mocks.list
          : typeof command === "object"
            ? mocks.shutdown
            : () => Promise.resolve({ _tag: "Success", value: {} }),
}));
vi.mock("~/localApi", () => ({
  ensureLocalApi: () => ({ dialogs: { confirm: mocks.confirm } }),
}));
vi.mock("~/state/query", () => ({ formatEnvironmentQueryError: () => "Device failed" }));
vi.mock("~/rightPanelStore", () => ({
  useRightPanelStore: {
    getState: () => ({
      byThreadKey: {},
      openDevice: mocks.openDevice,
      closeSurface: mocks.closeSurface,
      closeStoppedDevice: mocks.closeStoppedDevice,
    }),
    subscribe: () => () => undefined,
  },
  rightPanelHostRef: (ref: unknown) => ref,
  startPanelOpen: () => (open: () => void) => open(),
  selectThreadRightPanelState: () => ({
    isOpen: true,
    activeSurfaceId: "device",
    surfaces: [picker],
  }),
}));
vi.mock("~/components/preview/agentOpenedPreviews", () => ({
  trackUserDeviceOpen: () => () => undefined,
}));
vi.mock("~/components/device/DeviceHostUpdates", () => ({ DeviceHostUpdates: () => null }));
vi.mock("~/components/device/DeviceWorkspace", () => ({
  DeviceWorkspace: ({ onPowerOff }: { onPowerOff: () => void }) => (
    <button onClick={onPowerOff}>Power off</button>
  ),
}));
vi.mock("~/components/preview/PreviewPanelShell", () => ({
  PreviewPanelShell: ({ children }: { children: ReactNode }) => (
    <div className="flex h-full min-h-0 flex-col">{children}</div>
  ),
}));

const threadA = {
  environmentId: EnvironmentId.make("environment-a"),
  threadId: ThreadId.make("thread-1"),
};
// The panel stays mounted across both kinds of switch.
const switches = [
  ["another thread", { environmentId: threadA.environmentId, threadId: ThreadId.make("thread-2") }],
  [
    "the same thread id in another environment",
    { ...threadA, environmentId: EnvironmentId.make("environment-b") },
  ],
] as const;
const threadB = switches[0][1];
const picker: Extract<RightPanelSurface, { kind: "device" }> = { id: "device", kind: "device" };
const phoneTarget = { hostId: "local", deviceId: "phone", platform: "ios", name: "Phone" };
const opened = { _tag: "Success", value: { hostId: "local", deviceId: "phone" } } as const;
const failed = { _tag: "Failure", cause: new Error("boom") } as const;

const deferred = () => {
  let settle!: (result: CommandResult) => void;
  const promise = new Promise<CommandResult>((resolve) => (settle = resolve));
  return { promise, settle };
};

let container: HTMLDivElement;
// Fixed key and a changing threadRef, as RightPanelSurfaceContent mounts it.
const devicePanel = (threadRef: ScopedThreadRef, surface = picker) => (
  <DevicePanel
    key="device-panel"
    mode="embedded"
    threadRef={threadRef}
    surface={surface}
    visible
    onDismissSetup={() => undefined}
  />
);
const startButton = () => container.querySelector<HTMLButtonElement>('[aria-label="Start Phone"]');
const click = (button: HTMLButtonElement | null) =>
  act(async () => {
    button!.click();
  });
const errors = () => container.querySelectorAll('[role="alert"]');

function setup() {
  vi.resetAllMocks();
  mocks.list.mockResolvedValue({ _tag: "Success", value: { hostId: "local", deviceId: "" } });
  mocks.permission.stop = true;
  mocks.confirm.mockResolvedValue(true);
  currentState = deviceState;
  container = document.createElement("div");
  container.style.width = "480px";
  container.style.height = "800px";
}

describe("DevicePanel thread switches", () => {
  it("keeps the latest pick pending across switches away and back", async () => {
    setup();
    const first = deferred();
    const second = deferred();
    const latest = deferred();
    mocks.open
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise)
      .mockReturnValueOnce(latest.promise);
    await using screen = await render(devicePanel(threadA), { container });
    await click(startButton());
    await screen.rerender(devicePanel(threadB));
    await click(startButton());
    await screen.rerender(devicePanel(threadA));
    await click(startButton());

    await act(async () => first.settle(failed));

    expect(startButton()).toBeNull();
    expect(errors()).toHaveLength(0);
    expect(mocks.openDevice).not.toHaveBeenCalled();

    await act(async () => second.settle(opened));

    expect(startButton()).toBeNull();
    expect(mocks.openDevice.mock.calls).toEqual([[threadB, phoneTarget]]);

    await act(async () => latest.settle(opened));

    expect(startButton()?.disabled).toBe(false);
    expect(errors()).toHaveLength(0);
    expect(mocks.openDevice.mock.calls).toEqual([
      [threadB, phoneTarget],
      [threadA, phoneTarget],
    ]);
  });
});

describe("DevicePanel device headings", () => {
  it.each([
    { inventory: "without an emulator", withEmulator: false },
    { inventory: "alongside an emulator", withEmulator: true },
  ])("shows Android Devices above a phone $inventory", async ({ withEmulator }) => {
    setup();
    const emulator = { ...phone, platform: "android", version: "Android 15" } as const;
    const usbPhone = {
      ...emulator,
      id: "usb",
      name: "USB Phone",
      booted: false,
      physical: true,
    } as const;
    currentState = { ...deviceState, devices: withEmulator ? [emulator, usbPhone] : [usbPhone] };
    await using screen = await render(devicePanel(threadA), { container });

    const section = screen.getByText(usbPhone.name, { exact: true }).element().closest("section");
    expect(section).toBeInstanceOf(HTMLElement);
    await expect
      .element(
        page
          .elementLocator(section!)
          .getByRole("heading", { name: "Android Devices", exact: true }),
      )
      .toBeVisible();
  });
});

describe("DevicePanel host probe", () => {
  it("probes the hosts once while setup shows inside the panel", async () => {
    setup();
    currentState = { ...deviceState, onboardingCompleted: false };
    // An environment no other test probed, so its probe starts fresh.
    const threadRef = { ...threadA, environmentId: EnvironmentId.make("environment-setup") };
    await using _screen = await render(devicePanel(threadRef), { container });

    await vi.waitFor(() => expect(mocks.list).toHaveBeenCalled());
    expect(mocks.list.mock.calls).toEqual([
      [{ environmentId: threadRef.environmentId, input: {} }],
    ]);
  });
});

describe("DevicePanel discovery warning", () => {
  it("a dismissal hides only the cause it was made for", async () => {
    setup();
    const withCause = (detail: string): DeviceServiceState => ({
      ...deviceState,
      hostStatuses: { local: { status: "ready", detail, incompletePlatforms: ["ios"] } },
    });
    const warning = "iOS list on This Mac may be incomplete.";
    currentState = withCause("first cause");
    await using screen = await render(devicePanel(threadA), { container });

    await screen.getByRole("button", { name: "Dismiss device warning for This Mac" }).click();
    await screen.rerender(devicePanel(threadA));
    await expect.element(screen.getByText(warning)).not.toBeInTheDocument();

    currentState = withCause("second cause");
    await screen.rerender(devicePanel(threadA));
    await expect.element(screen.getByText(warning)).toBeVisible();
  });
});

describe("DevicePanel device list", () => {
  it.each([
    ["ios", "iOS Simulators", "iOS Devices"],
    ["android", "Android Emulators", "Android Devices"],
  ] as const)("does not call a real %s device a virtual one", async (platform, virtual, real) => {
    setup();
    currentState = { ...deviceState, devices: [{ ...phone, platform }] };
    await using screen = await render(devicePanel(threadA), { container });
    await expect.element(screen.getByRole("heading", { name: virtual })).toBeVisible();
    await expect.element(screen.getByText(/Physical/)).not.toBeInTheDocument();

    currentState = { ...deviceState, devices: [{ ...phone, platform, physical: true }] };
    await screen.rerender(devicePanel(threadA));
    await expect.element(screen.getByRole("heading", { name: real })).toBeVisible();
    await expect.element(screen.getByText(/Physical/)).toBeVisible();
  });
});

describe("DevicePanel stopping devices", () => {
  const tablet = { ...phone, id: "tablet", name: "Tablet", booted: true } as const;
  const usbPhone = {
    ...phone,
    id: "usb",
    name: "USB Phone",
    booted: true,
    physical: true,
  } as const;
  const shutdownOf = (device: { readonly id: string }) => [
    {
      environmentId: threadA.environmentId,
      input: { hostId: "local", deviceId: device.id, platform: "ios" },
    },
  ];

  it("stops one running device, and stop all stops every running simulator", async () => {
    setup();
    const runningPhone = { ...phone, booted: true };
    currentState = { ...deviceState, devices: [runningPhone, tablet, usbPhone] };
    mocks.shutdown.mockResolvedValue(opened);
    await using screen = await render(devicePanel(threadA), { container });

    await expect
      .element(screen.getByRole("button", { name: "Stop USB Phone" }))
      .not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Stop Tablet" }).click();
    await vi.waitFor(() => expect(mocks.shutdown.mock.calls).toEqual([shutdownOf(tablet)]));

    mocks.shutdown.mockClear();
    await screen.getByRole("button", { name: "Stop all devices" }).click();
    await vi.waitFor(() =>
      expect(mocks.shutdown.mock.calls).toEqual([shutdownOf(runningPhone), shutdownOf(tablet)]),
    );
  });

  it("confirms the number of devices before stop all and stops nothing when declined", async () => {
    setup();
    const runningPhone = { ...phone, booted: true };
    currentState = { ...deviceState, devices: [runningPhone, tablet, usbPhone] };
    mocks.shutdown.mockResolvedValue(opened);
    mocks.confirm.mockResolvedValue(false);
    await using screen = await render(devicePanel(threadA), { container });

    await screen.getByRole("button", { name: "Stop all devices" }).click();
    await vi.waitFor(() => expect(mocks.confirm).toHaveBeenCalledTimes(1));
    expect(mocks.confirm.mock.calls[0]?.[0]).toContain("2");
    expect(mocks.confirm.mock.calls[0]?.[1]).toEqual({ variant: "destructive" });
    expect(mocks.shutdown).not.toHaveBeenCalled();

    mocks.confirm.mockResolvedValue(true);
    await screen.getByRole("button", { name: "Stop all devices" }).click();
    await vi.waitFor(() => expect(mocks.shutdown).toHaveBeenCalledTimes(2));
  });

  it("offers no stop controls without permission to operate the environment", async () => {
    setup();
    mocks.permission.stop = false;
    currentState = { ...deviceState, devices: [{ ...phone, booted: true }, tablet] };
    await using screen = await render(devicePanel(threadA), { container });

    await expect.element(screen.getByText("Tablet")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Stop Tablet" }))
      .not.toBeInTheDocument();
    await expect
      .element(screen.getByRole("button", { name: "Stop all devices" }))
      .not.toBeInTheDocument();
  });

  it("hides stop all when nothing is running and reports a failed stop", async () => {
    setup();
    await using screen = await render(devicePanel(threadA), { container });
    await expect
      .element(screen.getByRole("button", { name: "Stop all devices" }))
      .not.toBeInTheDocument();

    currentState = { ...deviceState, devices: [tablet] };
    mocks.shutdown.mockResolvedValue(failed);
    await screen.rerender(devicePanel(threadA));
    await screen.getByRole("button", { name: "Stop Tablet" }).click();
    await expect.element(screen.getByRole("alert")).toHaveTextContent("Device failed");
    await expect.element(screen.getByRole("button", { name: "Stop Tablet" })).toBeEnabled();
  });
});
