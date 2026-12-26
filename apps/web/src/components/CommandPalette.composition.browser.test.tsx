import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { act, render, stubGlobal } from "../../test/render";
import { CommandPalette } from "./CommandPalette";
import { toastManager } from "./ui/toast";
import { openCommandPalette } from "../commandPaletteBus";
import { dispatchCommandPalette } from "../commandPaletteStore";
import { primaryServerKeybindingsAtom } from "../state/server";
import { filesystemEnvironment } from "../state/filesystem";
import { projectEnvironment } from "../state/projects";
import { openThreadWorkspaceDialog } from "../state/threadWorkspace";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { makeThreadFixture } from "../test-fixtures";
import { usePluginManagerStore } from "./m3PluginManagerStore";
import { threadToolsDialog } from "./chat/threadToolsDialogState";
import { sourceControlEnvironment } from "../state/sourceControl";
import { AsyncResult } from "effect/reactivity";

const scopes = vi.hoisted(() => ({
  denied: undefined as string | undefined,
  sourceControl: undefined as unknown,
  hasRemote: false,
  localTarget: { _tag: "PrimaryConnectionTarget" } as unknown,
  projects: [] as EnvironmentProject[],
  browse: vi.fn().mockResolvedValue({ _tag: "Success", value: { entries: [], folders: [] } }),
  moveWorkspace: vi.fn().mockResolvedValue({ _tag: "Success" }),
  addProject: vi.fn(),
  startClone: vi.fn(),
  openThread: vi.fn(),
  activeThread: null as unknown,
  serverConfigs: new Map<string, unknown>(),
  isBrowsePending: false,
  lookupRepository: vi.fn(),
}));
const setup = (deniedScope?: string, sourceControl?: unknown, isBrowsePending = false) => {
  scopes.denied = deniedScope;
  scopes.sourceControl = sourceControl;
  scopes.hasRemote = false;
  scopes.localTarget = { _tag: "PrimaryConnectionTarget" };
  scopes.projects = [];
  scopes.browse.mockClear();
  scopes.moveWorkspace.mockClear();
  scopes.addProject.mockReset();
  scopes.startClone
    .mockReset()
    .mockResolvedValue({ _tag: "Success", value: { projectId: "project-cloned" } });
  scopes.openThread.mockReset();
  scopes.activeThread = null;
  scopes.serverConfigs = new Map();
  scopes.isBrowsePending = isBrowsePending;
};
const githubAvailable = {
  versionControlSystems: [],
  sourceControlProviders: [
    {
      kind: "github",
      label: "GitHub",
      status: "available",
      version: { _tag: "None" },
      installHint: "Install GitHub CLI",
      detail: { _tag: "None" },
      auth: {
        status: "authenticated",
        account: { _tag: "Some", value: "demo" },
        host: { _tag: "None" },
        detail: { _tag: "None" },
      },
    },
  ],
};

vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) =>
    atom === primaryServerKeybindingsAtom ? DEFAULT_RESOLVED_KEYBINDINGS : [],
}));
vi.mock("../state/environmentOrder", () => ({
  useInCatalogOrder: (environments: ReadonlyArray<unknown>) => environments,
}));
vi.mock("../remoteOpen", async (original) => ({
  ...(await original<typeof import("../remoteOpen")>()),
  useRemoteOpenState: () => ({ mode: "local-exec" }),
}));
vi.mock("../hooks/useTheme", () => ({
  useRenderedAppearance: () => "light",
  useTheme: () => ({ theme: "t3-chat", resolvedTheme: "light", appearanceMode: "light" }),
}));
vi.mock("../hooks/useCustomThemes", () => ({ useCustomThemes: () => [] }));
vi.mock("../hooks/useEnvironmentTheme", () => ({ useEnvironmentThemeDefinitions: () => [] }));
vi.mock("../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../hooks/useSettings")>()),
  useClientSettings: () => DEFAULT_CLIENT_SETTINGS,
  useUpdateEnvironmentSettings: () => () => undefined,
}));
vi.mock("../hooks/useScratchProject", () => ({
  useScratchProject: () => ({
    scratchEnvironmentId: () => null,
    scratchWorkspaceRootFor: () => null,
  }),
}));
vi.mock("../hooks/useNewProject", () => ({ useNewProject: () => async () => undefined }));
vi.mock("../hooks/useHandleNewThread", () => ({
  useHandleNewThread: () => ({
    activeDraftThread: null,
    activeThread: scopes.activeThread,
    defaultProjectRef: null,
    handleNewThread: async () => scopes.openThread(),
  }),
  useNewThreadHandler: () => async (ref: unknown) => scopes.openThread(ref),
}));
vi.mock("../hooks/useOpenPanelPullRequestUrl", () => ({ useOpenPanelPullRequestUrl: () => null }));
vi.mock("../connection/useDesktopLocalBootstraps", () => ({ useDesktopLocalBootstraps: () => [] }));
vi.mock("../state/use-atom-command", () => ({
  // The add-project destination step starts a clone and follows its project id.
  useAtomCommand: (command: unknown) =>
    command === projectEnvironment.moveThreadWorkspace
      ? scopes.moveWorkspace
      : command === sourceControlEnvironment.startProjectClone
        ? scopes.startClone
        : async (...args: ReadonlyArray<unknown>) => {
            if (command === projectEnvironment.create) await scopes.addProject(...args);
            return { _tag: "Success", value: { projectId: "project-cloned" } };
          },
}));
vi.mock("../state/use-atom-query-runner", () => ({
  // Doubles as the add-project folder scan, which finds nothing to track.
  useAtomQueryRunner: (family: unknown) =>
    family === sourceControlEnvironment.repository ? scopes.lookupRepository : scopes.browse,
}));
vi.mock("../state/environments", async (original) => ({
  ...(await original<typeof import("../state/environments")>()),
  useEnvironments: () => ({
    environments: [
      {
        environmentId: "local",
        label: "Local",
        connection: { phase: "connected" },
        entry: { target: scopes.localTarget },
        serverConfig: {
          environment: { platform: { os: "linux" }, capabilities: { projectCloneTracking: true } },
          settings: { addProjectBaseDirectory: "/workspace/", sourceControlHosts: {} },
          newProjectsRoot: "/workspace/",
        },
      },
      ...(scopes.hasRemote
        ? [
            {
              environmentId: "remote",
              label: "Build machine",
              connection: { phase: "connected" },
              entry: { target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" } },
              serverConfig: {
                environment: { platform: { os: "linux" }, capabilities: {} },
                settings: { addProjectBaseDirectory: "/remote/", sourceControlHosts: {} },
              },
            },
          ]
        : []),
    ],
  }),
  usePrimaryEnvironmentId: () => "local",
  useEnvironmentProvidersIgnoringCheckedAt: () => new Map(),
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => scopes.projects,
  useThreadShells: () => [],
  usePaletteThreadShells: () => [],
  readListedThreadShells: () => [],
  readVisibleThreadShells: () => [],
  useHiddenThreadKeys: () => new Set(),
  useAnyEnvironmentHiding: () => false,
  useEnvironmentThreadRefs: () => [],
  useServerConfigs: () => scopes.serverConfigs,
  waitForProject: async () => undefined,
  useProjectOrganizationEnvironmentIds: () => new Set(),
}));
vi.mock("../state/queries", async (original) => ({
  ...(await original<typeof import("../state/queries")>()),
  useThreadSearch: (_environmentIds: unknown, query: string) => ({
    matches: [],
    query,
    isPending: false,
    isSettled: true,
    failed: false,
  }),
}));
vi.mock("../state/session", async (original) => ({
  ...(await original<typeof import("../state/session")>()),
  useEnvironmentScope: (_environmentId: unknown, scope: string) => scope !== scopes.denied,
  readEnvironmentScope: () => true,
}));
vi.mock("../state/filesystem", async (original) => ({
  ...(await original<typeof import("../state/filesystem")>()),
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
}));
vi.mock("../state/query", async (original) => ({
  ...(await original<typeof import("../state/query")>()),
  useEnvironmentQuery: (atom: unknown) => {
    const remoteBrowse = (partialPath: string) =>
      filesystemEnvironment.browse({
        environmentId: EnvironmentId.make("remote"),
        input: { partialPath },
      });
    const data =
      scopes.hasRemote && atom === remoteBrowse("/remote/")
        ? { parentPath: "/remote", entries: [{ name: "app", fullPath: "/remote/app" }] }
        : scopes.hasRemote && atom === remoteBrowse("/remote/app/")
          ? { parentPath: "/remote/app", entries: [] }
          : scopes.sourceControl;
    return { data, isLoading: false, isPending: scopes.isBrowsePending };
  },
}));
vi.mock("./settings/useAvailableSettingsSearchItems", () => ({
  useAvailableSettingsSearchItems: () => [],
}));

it("browses and updates the project on the thread's remote machine", async () => {
  setup();
  scopes.hasRemote = true;
  const thread = scopeThreadRef(EnvironmentId.make("remote"), ThreadId.make("thread-to-repair"));
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openThreadWorkspaceDialog(thread, "project-directory"));
  const input = page.getByRole("combobox");
  await expect.element(input).toHaveValue("/remote/");
  await expect.element(page.getByRole("button", { name: /^Use folder/ })).toBeEnabled();
  await page.getByText("app", { exact: true }).click();
  await expect.element(input).toHaveValue("/remote/app/");
  expect(scopes.browse).toHaveBeenCalledWith({
    environmentId: thread.environmentId,
    input: { partialPath: "/remote/app/" },
  });
  await userEvent.keyboard("{Enter}");
  await expect.element(input).not.toBeInTheDocument();
  expect(scopes.moveWorkspace).toHaveBeenCalledExactlyOnceWith({
    environmentId: thread.environmentId,
    input: {
      threadId: thread.threadId,
      target: { type: "project-directory", path: "/remote/app" },
    },
  });
  expect(scopes.addProject).not.toHaveBeenCalled();
});

it.each([
  { host: "Linux", picked: "/workspace/demo " },
  { host: "WSL", picked: "\\\\wsl.localhost\\Ubuntu\\workspace\\demo " },
])(
  "does not move a thread to the sibling of a picked $host folder whose name ends in a space",
  async ({ picked }) => {
    setup();
    // A Windows client hides the picker for a Linux environment.
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    scopes.localTarget = {
      _tag: "BearerConnectionTarget",
      connectionId: "local:wsl:Ubuntu",
    };
    using _bridge = stubGlobal("desktopBridge", {
      getWslState: async () => null,
      getLocalEnvironmentBootstraps: () => [{ id: "primary", runningDistro: "Ubuntu" }],
      pickFolder: async () => picked,
    });
    const thread = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread-to-move"));
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    await act(() => openThreadWorkspaceDialog(thread, "project-directory"));
    await act(() =>
      (page.getByRole("button", { name: /Open in/ }).element() as HTMLButtonElement).click(),
    );
    await expect.element(page.getByText(/This folder's name ends in whitespace/)).toBeVisible();
    expect(scopes.moveWorkspace).not.toHaveBeenCalled();
  },
);

// The real palette and Base UI input must agree that confirming composition is typing.
describe.each(["repository", "folder", "destination"] as const)("add-project %s", (step) => {
  it.each([
    { isComposing: true, keyCode: 13 },
    { isComposing: false, keyCode: 229 },
  ])("keeps Enter in the input during composition: %j", async (composition) => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    await act(() => openCommandPalette({ open: "add-project" }));
    await page.getByText(step === "folder" ? "Local folder" : "Git URL", { exact: true }).click();
    const input = () => page.getByRole("combobox");
    if (step === "destination") {
      await input().fill("https://example.com/team/project.git");
      await userEvent.keyboard("{Enter}");
    }
    const value = step === "repository" ? "https://example.com/team/計画.git" : "/workspace/計画";
    await input().fill(value);
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      ...composition,
    });
    await act(() => input().element().dispatchEvent(event));
    expect(event.defaultPrevented).toBe(false);
    await expect.element(input()).toHaveValue(value);
    if (step === "repository") {
      await userEvent.keyboard("{Enter}");
      await expect.element(input()).toHaveValue("/workspace/計画");
    } else {
      await userEvent.keyboard("{Enter}");
      await expect.element(page.getByRole("combobox")).not.toBeInTheDocument();
    }
  });
});

const environmentId = EnvironmentId.make("local");

it("rejects a picked POSIX folder whose name ends in a space instead of adding its sibling", async () => {
  setup();
  scopes.projects = [
    {
      id: ProjectId.make("demo"),
      environmentId,
      title: "demo",
      workspaceRoot: "/workspace/demo",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-12-13T00:00:00.000Z",
      updatedAt: "2026-12-13T00:00:00.000Z",
    },
  ];
  using _bridge = stubGlobal("desktopBridge", {
    getWslState: async () => null,
    pickFolder: async () => "/workspace/demo ",
  });
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  using toast = vi.spyOn(toastManager, "add");
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("Local folder", { exact: true }).click();
  await act(() =>
    (page.getByRole("button", { name: /Open in/ }).element() as HTMLButtonElement).click(),
  );

  await vi.waitFor(() =>
    expect(toast).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "error",
        description:
          "This folder's name ends in whitespace, which project paths cannot keep. Rename the folder, then choose it again.",
      }),
    ),
  );
  expect(scopes.addProject).not.toHaveBeenCalled();
});

it.each([
  { isBrowsePending: false, leavesInput: true },
  { isBrowsePending: true, leavesInput: false },
])(
  "Tab with nothing to complete in the folder path: %j",
  async ({ isBrowsePending, leavesInput }) => {
    setup(undefined, undefined, isBrowsePending);
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    await act(() => openCommandPalette({ open: "add-project" }));
    await page.getByText("Local folder", { exact: true }).click();
    const input = page.getByRole("combobox");
    await input.fill("/workspace/zzz");
    await userEvent.keyboard("{Tab}");
    if (leavesInput) {
      await expect.element(input).not.toHaveFocus();
      expect(page.getByRole("dialog").element().contains(document.activeElement)).toBe(true);
    } else await expect.element(input).toHaveFocus();
    await expect.element(input).toHaveValue("/workspace/zzz");
  },
);

it.each([
  { step: "folder", source: "Local folder", keys: "", description: /^(?!.*(Ctrl|⌘)).*Add.*Enter/ },
  {
    step: "highlighted folder",
    source: "Local folder",
    keys: "{ArrowDown}",
    description: /Add.*(Ctrl|⌘) Enter/,
  },
  { step: "repository", source: "Git URL", keys: "", description: /Continue.*Enter/ },
  { step: "new project", source: "New project", keys: "", description: /Create.*Enter/ },
  {
    step: "permission-blocked folder",
    source: "Local folder",
    keys: "",
    deniedScope: AuthOrchestrationOperateScope,
    description: "This connection cannot add projects.",
  },
  {
    step: "permission-blocked destination",
    source: "Git URL",
    keys: "https://example.com/team/project.git{Enter}",
    deniedScope: AuthSourceControlWriteScope,
    description: "This connection needs permission to write source control and add projects.",
  },
])(
  "tells screen readers how to submit the $step step",
  async ({ source, keys, deniedScope, description }) => {
    setup(deniedScope);
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    await act(() => openCommandPalette({ open: "add-project" }));
    await page.getByText(source, { exact: true }).click();
    if (keys) await userEvent.keyboard(keys);
    await expect.element(page.getByRole("combobox")).toHaveAccessibleDescription(description);
  },
);

it("keeps the caret in place when an edit briefly makes the folder path not a path", async () => {
  setup();
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("Local folder", { exact: true }).click();
  const input = () => page.getByRole("combobox");
  await input().fill("/workspace/project");
  await userEvent.keyboard("{Home}{ArrowRight}{Backspace}");
  await expect.element(input()).toHaveValue("workspace/project");
  await userEvent.keyboard("/");
  await expect.element(input()).toHaveValue("/workspace/project");
  await userEvent.keyboard("w");
  await expect.element(input()).toHaveValue("/wworkspace/project");
});

it.each([
  { flow: "Git URL", value: "https://github.com/pingdotgg/t3code.git", submit: "Continue (Enter)" },
  { flow: "New project", value: "demo-tab-order", submit: /^Create \(/ },
])("moves focus from the $flow input to its enabled submit button on Tab", async (step) => {
  setup();
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText(step.flow, { exact: true }).click();
  const input = page.getByRole("combobox");
  await input.fill(step.value);
  const submit = page.getByRole("button", { name: step.submit });
  await expect.element(submit).toBeEnabled();
  await userEvent.keyboard("{Tab}");
  await expect.element(submit).toHaveFocus();
});

it("tells screen readers whether a new project will be published", async () => {
  setup(undefined, githubAvailable);
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("New project", { exact: true }).click();
  await page.getByRole("combobox").fill("demo-project");
  const option = page.getByRole("option", { name: /Create private repository/ });
  await expect.element(option).toHaveAttribute("aria-checked", "false");
  await option.click();
  await expect.element(option).toHaveAttribute("aria-checked", "true");
});

it("offers the plugin manager on the pages that can show it", async () => {
  setup();
  using _store = {
    [Symbol.dispose]: () => usePluginManagerStore.setState({ hosted: false, managerOpen: false }),
  };
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette());
  await page.getByRole("combobox").fill("plugins");
  const row = page.getByRole("option", { name: "Plugins", exact: true });
  await expect.element(row).not.toBeInTheDocument();
  await act(() => usePluginManagerStore.setState({ hosted: true }));
  await row.click();
  expect(usePluginManagerStore.getState().managerOpen).toBe(true);
});

describe("thread tools", () => {
  const thread = makeThreadFixture({
    environmentId: EnvironmentId.make("local"),
    id: ThreadId.make("tools-thread"),
  });
  const openWith = async (agentTools: boolean, deniedScope?: string) => {
    setup(deniedScope);
    scopes.activeThread = thread;
    scopes.serverConfigs = new Map([["local", { environment: { capabilities: { agentTools } } }]]);
    const screen = await render(<CommandPalette>{null}</CommandPalette>);
    await act(() => openCommandPalette());
    await page.getByRole("combobox").fill("thread");
    await expect
      .element(page.getByRole("option", { name: "Link pull request to thread" }))
      .toBeVisible();
    await expect.element(page.getByRole("option", { name: /Restart/ })).not.toBeInTheDocument();
    return screen;
  };
  const row = page.getByRole("option", { name: "Thread tools" });

  it("opens the dialog for the active thread", async () => {
    await using _screen = await openWith(true);
    await row.click();
    expect(appAtomRegistry.get(threadToolsDialog.atom)?.threadRef).toEqual(
      scopeThreadRef(thread.environmentId, thread.id),
    );
  });

  it.each([
    { reason: "the server does not support it", agentTools: false, denied: undefined },
    {
      reason: "the connection cannot operate threads",
      agentTools: true,
      denied: AuthOrchestrationOperateScope,
    },
  ])("is not offered when $reason", async ({ agentTools, denied }) => {
    await using _screen = await openWith(agentTools, denied);
    await expect.element(row).not.toBeInTheDocument();
  });
});

it("keeps the source list visible after a dismissed repository lookup succeeds", async () => {
  setup(undefined, githubAvailable);
  const repository = AsyncResult.success({
    provider: "github",
    nameWithOwner: "example/slow",
    url: "https://github.com/example/slow",
    sshUrl: "git@github.com:example/slow.git",
  });
  const lookup = Promise.withResolvers<typeof repository>();
  scopes.lookupRepository.mockReset().mockReturnValue(lookup.promise);
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByRole("option", { name: /^GitHub repository/ }).click();
  await page.getByRole("combobox").fill("example/slow");
  await userEvent.keyboard("{Enter}");
  expect(scopes.lookupRepository).toHaveBeenCalledOnce();
  await page.getByRole("combobox").fill("");
  await userEvent.keyboard("{Backspace}");
  const sources = page.getByText("Git URL", { exact: true });
  await expect.element(sources).toBeVisible();

  await act(async () => {
    lookup.resolve(repository);
    await lookup.promise;
  });
  expect(sources.element()).toBeVisible();
});

const startLateClone = async () => {
  const started = Promise.withResolvers<unknown>();
  scopes.startClone.mockReturnValue(started.promise);
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("Git URL", { exact: true }).click();
  await page.getByRole("combobox").fill("https://github.com/example/slow.git");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("combobox")).toHaveValue("/workspace/slow");
  await userEvent.keyboard("{Enter}");
  expect(scopes.startClone).toHaveBeenCalledOnce();
  return () =>
    act(async () => {
      started.resolve({ _tag: "Success", value: { projectId: "project-cloned" } });
      await started.promise;
    });
};

// What a press outside does; Escape would step back first.
const dismissPalette = async () => {
  await act(() => dispatchCommandPalette({ _tag: "SetOpen", open: false }));
  await expect.element(page.getByRole("combobox")).not.toBeInTheDocument();
};

it("keeps the step the user went back to when the clone starts late", async () => {
  setup();
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  const finish = await startLateClone();
  await userEvent.keyboard("{Escape}");
  const sources = page.getByText("Git URL", { exact: true });
  await expect.element(sources).toBeVisible();

  await finish();

  await expect.element(sources).toBeVisible();
  expect(scopes.openThread).not.toHaveBeenCalled();
});

it("keeps a palette reopened during a clone start open when the late reply arrives", async () => {
  setup();
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  const finish = await startLateClone();
  await dismissPalette();
  await act(() => openCommandPalette());
  await page.getByRole("combobox").fill("settings");

  await finish();

  await expect.element(page.getByRole("combobox")).toHaveValue("settings");
  expect(scopes.openThread).not.toHaveBeenCalled();
});

it("opens the cloned project after the palette was only dismissed", async () => {
  setup();
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  const finish = await startLateClone();
  await dismissPalette();

  await finish();

  await vi.waitFor(() => expect(scopes.openThread).toHaveBeenCalledOnce());
});

it("looks up a corrected repository name after the pending reply for the old one", async () => {
  setup(undefined, githubAvailable);
  const repository = AsyncResult.success({
    provider: "github",
    nameWithOwner: "example/slow",
    url: "https://github.com/example/slow",
    sshUrl: "git@github.com:example/slow.git",
  });
  const lookup = Promise.withResolvers<typeof repository>();
  scopes.lookupRepository
    .mockReset()
    .mockReturnValueOnce(lookup.promise)
    .mockReturnValueOnce(Promise.withResolvers<typeof repository>().promise);
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByRole("option", { name: /^GitHub repository/ }).click();
  const input = page.getByRole("combobox");
  await input.fill("example/slow");
  await userEvent.keyboard("{Enter}");
  expect(scopes.lookupRepository).toHaveBeenCalledOnce();
  await input.fill("example/corrected");

  await act(async () => {
    lookup.resolve(repository);
    await lookup.promise;
  });
  expect(input.element()).toHaveValue("example/corrected");
  await userEvent.keyboard("{Enter}");
  expect(scopes.lookupRepository).toHaveBeenLastCalledWith(
    expect.objectContaining({ input: { provider: "github", repository: "example/corrected" } }),
  );
});

it.each([
  { to: "/?panel=files", opened: 1 },
  { to: "/settings", opened: 0 },
])("opens the added folder $opened times once the user is at $to", async ({ to, opened }) => {
  setup();
  const added = Promise.withResolvers<void>();
  scopes.addProject.mockReturnValue(added.promise);
  await using screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("Local folder", { exact: true }).click();
  await page.getByRole("combobox").fill("/workspace/next");
  await userEvent.keyboard("{Enter}");
  expect(scopes.addProject).toHaveBeenCalledOnce();

  await act(() => screen.router!.navigate({ to }));
  await act(async () => {
    added.resolve();
    await added.promise;
  });

  await expect.element(page.getByRole("combobox")).not.toBeInTheDocument();
  expect(scopes.openThread).toHaveBeenCalledTimes(opened);
});

it.each([
  { submits: ["next", "right"], replies: ["next", "right"], opens: "right" },
  { submits: ["next", "right"], replies: ["right", "next"], opens: "right" },
  { submits: ["next", "right", "next"], replies: ["next", "right"], opens: "next" },
])("opens only the folder submitted last: %j", async ({ submits, replies, opens }) => {
  setup();
  const pending = new Map<string, { projectId: string; reply: PromiseWithResolvers<void> }>();
  scopes.addProject.mockImplementation(
    ({ input }: { input: { projectId: string; workspaceRoot: string } }) => {
      const reply = Promise.withResolvers<void>();
      pending.set(input.workspaceRoot, { projectId: input.projectId, reply });
      return reply.promise;
    },
  );
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("Local folder", { exact: true }).click();
  for (const folder of submits) {
    await page.getByRole("combobox").fill(`/workspace/${folder}`);
    await userEvent.keyboard("{Enter}");
  }
  expect(scopes.addProject).toHaveBeenCalledTimes(2);

  for (const folder of replies) {
    await act(async () => pending.get(`/workspace/${folder}`)!.reply.resolve());
  }

  await expect.element(page.getByRole("combobox")).not.toBeInTheDocument();
  expect(scopes.openThread).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ projectId: pending.get(`/workspace/${opens}`)!.projectId }),
  );
});

it("stays on the thread opened while a clone start was pending", async () => {
  setup();
  await using screen = await render(<CommandPalette>{null}</CommandPalette>);
  const finish = await startLateClone();
  await act(() => screen.router!.navigate({ to: "/settings" }));

  await finish();

  await expect.element(page.getByRole("combobox")).not.toBeInTheDocument();
  expect(scopes.openThread).not.toHaveBeenCalled();
});
