import { CALM_HOST_PRESSURE, EnvironmentId, type HostPressure, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { SidebarHostPressureWarning } from "./SidebarHostPressureWarning";

type Machine = {
  readonly environment: {
    readonly label: string;
    readonly capabilities: { readonly threadHandoffBlocked?: boolean };
  };
  hostPressure: HostPressure;
};
const state = vi.hoisted(() => ({
  configs: new Map<string, Machine>(),
  disconnected: new Set<string>(),
  presentationsAtom: Symbol("presentationsAtom"),
  hostPressureAtom: Symbol("hostPressureAtom"),
  shell: null as object | null,
  links: [] as ReadonlyArray<object>,
  openHandoff: vi.fn(),
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: state.presentationsAtom },
  environmentHostPressureAtom: state.hostPressureAtom,
}));
vi.mock("@effect/atom-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: unknown, ...rest: ReadonlyArray<unknown>) => {
      if (atom === state.presentationsAtom) {
        return new Map(
          [...state.configs.keys()].map((id) => [
            id,
            { connection: { phase: state.disconnected.has(id) ? "offline" : "connected" } },
          ]),
        );
      }
      if (atom === state.hostPressureAtom) {
        return new Map([...state.configs].map(([id, config]) => [id, config.hostPressure]));
      }
      return (actual.useAtomValue as (...args: ReadonlyArray<unknown>) => unknown)(atom, ...rest);
    },
  };
});
vi.mock("../../state/entities", () => ({
  useServerConfigs: () => state.configs,
  useQuietThreadShell: () => state.shell,
}));
vi.mock("../../state/threadHandoff", async () => {
  const { Atom } = await import("effect/reactivity");
  const canMove = Atom.make(true);
  return { canMoveThreadsAtom: () => canMove, openThreadHandoffDialog: state.openHandoff };
});
vi.mock("../../state/peerLinks", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    peerLinkEnvironment: {
      names: () => Atom.make(AsyncResult.success({ links: state.links })),
    },
  };
});
vi.mock("../chat/useForceStopThread", () => ({
  useForceStopThread: () => ({
    canForceStop: false,
    stoppingThreadId: null,
    forceStopThread: async () => {},
  }),
}));

function setup(machines: Record<string, Partial<HostPressure>>, disconnected: string[] = []) {
  state.disconnected = new Set(disconnected);
  state.configs = new Map(
    Object.entries(machines).map(([label, pressure]) => [
      EnvironmentId.make(label),
      {
        environment: { label, capabilities: { threadHandoffBlocked: true } },
        hostPressure: {
          ...CALM_HOST_PRESSURE,
          heaviestAgents: [
            {
              threadId: ThreadId.make(`${label}-thread`),
              agent: "codex",
              memoryBytes: 6_000_000_000,
              cpuCores: 2,
            },
          ],
          ...pressure,
        },
      },
    ]),
  );
}

const idleShell = {
  title: "Big build",
  handoff: null,
  runtime: null,
  archivedAt: null,
  pendingBackgroundTasks: [],
  source: {},
};
const linkedMachine = { environmentId: "vps", label: "vps" };
const moveButton = () => page.getByRole("button", { name: "Move", exact: true });

/** Shows `shell` as the heaviest agent's thread until disposed. */
function showThread(shell: object, links: ReadonlyArray<object> = [linkedMachine]) {
  state.shell = { ...idleShell, ...shell };
  state.links = links;
  return {
    [Symbol.dispose]: () => {
      state.shell = null;
      state.links = [];
      state.openHandoff.mockClear();
    },
  };
}

describe("SidebarHostPressureWarning", () => {
  it("names the machine when only one of several is strained", async () => {
    setup({ cups: { memory: "severe" }, nucbox: {} });
    await using screen = await render(<SidebarHostPressureWarning />);
    expect(screen.container.querySelectorAll("[data-host-pressure]")).toHaveLength(1);
    expect(screen.container.textContent).toBe("cups is low on memory");
  });

  it("reveals a truncated warning on hover and opens its details on click", async () => {
    const label = "Build MacBook Pro for the integration team";
    const warning = `${label} is overloaded`;
    setup({ [label]: { cpu: "severe" } });
    await using screen = await render(
      <SharedTooltipProvider>
        <div className="w-44">
          <SidebarHostPressureWarning />
        </div>
      </SharedTooltipProvider>,
    );
    const title = screen.getByText(warning, { exact: true }).element();
    expect(title.scrollWidth).toBeGreaterThan(title.clientWidth);

    const trigger = screen.getByRole("button", { name: warning });
    await userEvent.hover(trigger);
    await vi.waitFor(() =>
      expect(document.querySelector('[data-slot="tooltip-popup"][data-open]')?.textContent).toBe(
        warning,
      ),
    );

    await userEvent.click(trigger);
    await expect.element(page.getByRole("dialog")).toBeVisible();
  });

  it("collapses strained machines into one notice listing each", async () => {
    setup({ cups: { memory: "severe" }, nucbox: { memory: "severe" }, vps: {} });
    await using screen = await render(<SidebarHostPressureWarning />);
    const pills = screen.container.querySelectorAll<HTMLButtonElement>("[data-host-pressure]");
    expect(pills).toHaveLength(1);
    expect(pills[0]!.textContent).toBe("2 machines are low on memory");

    await act(() => pills[0]!.click());
    await vi.waitFor(() => {
      const popup = document.querySelector('[data-slot="popover-popup"]');
      expect(popup?.textContent).toContain("cups");
      expect(popup?.textContent).toContain("nucbox");
      expect(popup?.textContent).not.toContain("vps");
    });
  });

  it("falls back to a generic title when machines are strained differently", async () => {
    setup({ cups: { memory: "severe" }, nucbox: { disk: "severe", diskFreeBytes: 1_000_000 } });
    await using screen = await render(<SidebarHostPressureWarning />);
    expect(screen.container.textContent).toBe("2 machines need attention");
  });

  it("names disk waits apart from overload when a machine is short on both", async () => {
    setup({ A: { cpu: "severe", io: "severe" }, B: { memory: "severe" } });
    await using screen = await render(<SidebarHostPressureWarning />);
    await act(() =>
      screen.container.querySelector<HTMLButtonElement>("[data-host-pressure]")!.click(),
    );
    const popup = await vi.waitFor(() => {
      const element = document.querySelector('[data-slot="popover-popup"]');
      expect(element?.textContent).toContain("Some tasks are waiting for disk reads or writes.");
      return element!;
    });
    const machineA = [...popup.querySelectorAll("section")].find(
      (section) => section.querySelector("p")?.textContent === "A",
    );
    expect(machineA?.querySelectorAll("p")[1]?.textContent).toBe(
      "Machine overloaded · Disk I/O waits",
    );
    expect(popup.textContent?.match(/Machine overloaded/g)).toHaveLength(2);
  });

  it("says a machine waits on its disk instead of calling it overloaded", async () => {
    setup({ cups: { io: "severe" } });
    await using screen = await render(<SidebarHostPressureWarning />);
    expect(screen.container.textContent).toBe("Disk I/O waits on cups");
  });

  it("stays hidden until the problem clears, then shows its return", async () => {
    using _dismissals = { [Symbol.dispose]: () => localStorage.clear() };
    setup({ cups: { cpu: "severe", severeSince: { cpu: 1_000 } } });
    await using screen = await render(<SidebarHostPressureWarning />);
    await act(() =>
      screen.container.querySelector<HTMLButtonElement>("[data-host-pressure]")!.click(),
    );
    const untilClear = await vi.waitFor(() => {
      const button = [...document.querySelectorAll("button")].find(
        (candidate) => candidate.textContent === "Until it clears",
      );
      expect(button).toBeDefined();
      return button!;
    });
    await act(() => untilClear.click());
    expect(screen.container.textContent).toBe("");

    setup({ cups: { cpu: "severe", severeSince: { cpu: 90_000 } } });
    // The mocked configs are not reactive, so remount to read the new episode.
    await screen.rerender(<SidebarHostPressureWarning key="returned" />);
    expect(screen.container.textContent).toBe("cups is overloaded");
  });

  it("offers to move an idle heavy thread to another machine", async () => {
    using _thread = showThread({});
    setup({ cups: { memory: "severe" } });
    await using screen = await render(<SidebarHostPressureWarning />);
    await screen.getByRole("button", { name: "cups is low on memory" }).click();
    await moveButton().click();
    expect(state.openHandoff).toHaveBeenCalledWith({
      environmentId: "cups",
      threadId: "cups-thread",
    });
  });

  it.each([
    ["a turn runs", { runtime: { status: "running" } }],
    ["a follow-up is held after Stop", { source: { handoffBlocked: true } }],
    ["a subagent still works after the turn", { pendingBackgroundTasks: [{ kind: "subagent" }] }],
    ["it is archived", { archivedAt: "2026-01-01T00:00:00.000Z" }],
    ["a move is under way", { handoff: { state: "departing" } }],
    ["its link's limit still applies", { source: { linkOrigin: { access: "auto-edit" } } }],
  ])("does not offer Move while %s, which the server refuses", async (_, blocked) => {
    using _thread = showThread(blocked);
    setup({ cups: { memory: "severe" } });
    await using screen = await render(<SidebarHostPressureWarning />);
    await screen.getByRole("button", { name: "cups is low on memory" }).click();
    await expect.element(page.getByText("Big build")).toBeVisible();
    await expect.element(moveButton()).not.toBeInTheDocument();
  });

  it("does not offer Move without a linked machine to take the thread", async () => {
    using _thread = showThread({}, []);
    setup({ cups: { memory: "severe" } });
    await using screen = await render(<SidebarHostPressureWarning />);
    await screen.getByRole("button", { name: "cups is low on memory" }).click();
    await expect.element(page.getByText("Big build")).toBeVisible();
    await expect.element(moveButton()).not.toBeInTheDocument();
  });

  // An older host hides a held follow-up and never sends `handoffBlocked`.
  it("does not offer Move when the host does not report what blocks one", async () => {
    using _thread = showThread({});
    setup({ cups: { memory: "severe" } });
    const machine = state.configs.get("cups")!;
    state.configs.set("cups", {
      ...machine,
      environment: { ...machine.environment, capabilities: {} },
    });
    await using screen = await render(<SidebarHostPressureWarning />);
    await screen.getByRole("button", { name: "cups is low on memory" }).click();
    await expect.element(page.getByText("Big build")).toBeVisible();
    await expect.element(moveButton()).not.toBeInTheDocument();
  });

  it("leaves out a disconnected machine's last reading", async () => {
    setup({ cups: { memory: "severe" }, nucbox: { memory: "severe" } }, ["nucbox"]);
    await using screen = await render(<SidebarHostPressureWarning />);
    expect(screen.container.textContent).toBe("cups is low on memory");
  });
});
