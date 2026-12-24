import {
  type AgentToolsList,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type ThreadToolOverrides,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "../../index.css";
import { act, render } from "../../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";

const threadRef = {
  environmentId: EnvironmentId.make("thread-tools"),
  threadId: ThreadId.make("thread-tools"),
};
const state = vi.hoisted(() => ({
  agentTools: true,
  provider: undefined as unknown,
  setOverrides: vi.fn(async (): Promise<unknown> => ({ _tag: "Success" })),
}));
const list = (): AgentToolsList => ({
  provider: {
    instanceId: ProviderInstanceId.make("claudeAgent"),
    mcpServers: true,
    skills: true,
    ...(state.provider as object | undefined),
  },
  mcpServers: [
    {
      name: "tracker",
      summary: "tracker-mcp",
      definedBy: "settings",
      settingsEnabled: true,
      enabled: true,
    },
  ],
  skills: [{ name: "review", providers: [], settingsEnabled: true, enabled: true }],
});

// The thread's provider instance, as another tab or device may change it.
const instanceAtom = Atom.make("claudeAgent");
// The thread's switches as the shell stream last sent them.
const overridesAtom = Atom.keepAlive(Atom.make<ThreadToolOverrides | undefined>(undefined));
// One atom, as the real query family hands out per thread.
const toolsListAtom = Atom.make(() => AsyncResult.success(list()));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadShell: (() => ({
    toolOverrides: useAtomValue(overridesAtom),
    modelSelection: { instanceId: useAtomValue(instanceAtom) },
  })) as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      toolsList: () => toolsListAtom,
      configValueAtom: () =>
        Atom.make(() => ({ environment: { capabilities: { agentTools: state.agentTools } } })),
    } as never,
  };
});
vi.mock(import("../../state/use-orchestration-command"), async (original) => ({
  ...(await original()),
  useOrchestrationCommand: (() => state.setOverrides) as never,
}));

import { ThreadToolsButton, ThreadToolsDialogHost } from "./ThreadToolsDialog";

const ui = (
  <AppAtomRegistryProvider>
    <ThreadToolsButton threadRef={threadRef} />
    <ThreadToolsDialogHost />
  </AppAtomRegistryProvider>
);
const open = () => page.getByRole("button", { name: "Thread tools" }).click();
const setting = (name: string) => page.getByRole("combobox", { name: `Setting for ${name}` });

function renderTools(options: {
  readonly agentTools?: boolean;
  readonly provider?: object;
  readonly overrides?: ThreadToolOverrides;
}) {
  state.agentTools = options.agentTools ?? true;
  state.provider = options.provider;
  appAtomRegistry.set(overridesAtom, options.overrides);
  state.setOverrides.mockClear();
  return render(ui);
}

it("switches a server off for the thread and keeps its other switches", async () => {
  await using _screen = await renderTools({ overrides: { skills: { review: false } } });
  await open();
  await expect.element(setting("review")).toHaveTextContent("Off");
  await expect.element(setting("tracker")).toHaveTextContent("Default (On)");
  await setting("tracker").click();
  await page.getByRole("option", { name: "Off", exact: true }).click();

  expect(state.setOverrides).toHaveBeenCalledWith({
    environmentId: threadRef.environmentId,
    input: {
      threadId: threadRef.threadId,
      toolOverrides: { skills: { review: false }, mcpServers: { tracker: false } },
    },
  });
  await page.getByRole("button", { name: "Close" }).click();
  await expect.element(setting("tracker")).not.toBeInTheDocument();
});

it("goes back to the default by dropping the thread's switch", async () => {
  await using _screen = await renderTools({ overrides: { mcpServers: { tracker: false } } });
  await open();
  await setting("tracker").click();
  await page.getByRole("option", { name: "Default (On)" }).click();

  expect(state.setOverrides).toHaveBeenCalledWith(
    expect.objectContaining({
      input: { threadId: threadRef.threadId, toolOverrides: { mcpServers: {} } },
    }),
  );
  await page.getByRole("button", { name: "Close" }).click();
});

it("says why the server refused a switch and leaves it as it was", async () => {
  await using _screen = await renderTools({});
  state.setOverrides.mockResolvedValueOnce(
    AsyncResult.failure(
      Cause.fail(new Error("Tools can change once the thread's current work finishes.")),
    ),
  );
  await open();
  await setting("tracker").click();
  await page.getByRole("option", { name: "Off", exact: true }).click();

  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("Tools can change once the thread's current work finishes.");
  await expect.element(setting("tracker")).toHaveTextContent("Default (On)");
  await page.getByRole("button", { name: "Close" }).click();
});

it("keeps a saved switch when the next one follows before the thread's update arrives", async () => {
  await using _screen = await renderTools({});
  await open();
  await setting("tracker").click();
  await page.getByRole("option", { name: "Off", exact: true }).click();
  expect(state.setOverrides).toHaveBeenCalledTimes(1);

  await expect.element(setting("tracker")).toHaveTextContent("Off");
  await expect.element(setting("review")).toBeDisabled();
  await act(() => appAtomRegistry.set(overridesAtom, { mcpServers: { tracker: false } }));
  await setting("review").click();
  await page.getByRole("option", { name: "Off", exact: true }).click();
  expect(state.setOverrides).toHaveBeenLastCalledWith(
    expect.objectContaining({
      input: {
        threadId: threadRef.threadId,
        toolOverrides: { mcpServers: { tracker: false }, skills: { review: false } },
      },
    }),
  );

  // Another device undoing both reads as its change, not as this save still on its way.
  await act(() =>
    appAtomRegistry.set(overridesAtom, {
      mcpServers: { tracker: false },
      skills: { review: false },
    }),
  );
  await act(() => appAtomRegistry.set(overridesAtom, { mcpServers: { tracker: false } }));
  await expect.element(setting("review")).toHaveTextContent("Default (On)");
  await expect.element(setting("review")).toBeEnabled();
  await page.getByRole("button", { name: "Close" }).click();
});

it("disables the switches this thread's provider ignores and says why", async () => {
  await using _screen = await renderTools({ provider: { skills: false } });
  await open();
  await expect.element(setting("review")).toBeDisabled();
  await expect.element(page.getByText("This thread's agent can't turn skills off.")).toBeVisible();
  await expect.element(setting("tracker")).toBeEnabled();
  await page.getByRole("button", { name: "Close" }).click();
});

it("asks again when the thread's provider changes while open", async () => {
  await using _screen = await renderTools({});
  await open();
  await expect.element(setting("review")).toBeEnabled();
  state.provider = { skills: false };
  await act(() => appAtomRegistry.set(instanceAtom, "codex"));
  await expect.element(setting("review")).toBeDisabled();
  await page.getByRole("button", { name: "Close" }).click();
});

it("has no button on an environment without thread tools", async () => {
  await using _screen = await renderTools({ agentTools: false });
  await expect.element(page.getByRole("button", { name: "Thread tools" })).not.toBeInTheDocument();
});
