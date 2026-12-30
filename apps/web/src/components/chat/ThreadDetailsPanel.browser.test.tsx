import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  UsageLimitSourceId,
  type ScopedThreadRef,
  ThreadIssueLink,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import type { ComponentProps } from "react";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const decodeIssueLink = Schema.decodeUnknownSync(ThreadIssueLink);
const SCRATCH_ROOT = "/home/user/.t3/scratch";

const state = vi.hoisted(() => ({
  workspaceRoot: "",
  folder: "",
  pullRequests: [] as unknown[],
  issues: [] as unknown[],
  configLoaded: true,
  configAtom: null as unknown,
  statusAtom: null as unknown,
}));

// The read of t3.json is a cache: a re-read is the only way to see what is on disk now.
const t3File = vi.hoisted(() => ({
  disk: "",
  cached: "",
  listeners: new Set<() => void>(),
}));

vi.mock(import("~/components/files/projectFilesQueryState"), async (importOriginal) => {
  const actual = await importOriginal();
  const { useSyncExternalStore } = await import("react");
  return {
    ...actual,
    useProjectFileQuery: ((_environmentId: unknown, _cwd: string, relativePath: string | null) => {
      const contents = useSyncExternalStore(
        (listener) => {
          t3File.listeners.add(listener);
          return () => t3File.listeners.delete(listener);
        },
        () => t3File.cached,
      );
      const refresh = () => {
        t3File.cached = t3File.disk;
        for (const listener of t3File.listeners) listener();
      };
      const data =
        relativePath === "t3.json" && contents !== ""
          ? { relativePath, contents, byteLength: contents.length, truncated: false }
          : null;
      return {
        data,
        error: null,
        isPending: false,
        readError: null,
        isNotFile: false,
        isFile: data !== null,
        refresh,
      };
    }) as never,
  };
});

vi.mock(import("~/state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useProject: ((ref: unknown) =>
    ref === null
      ? null
      : {
          id: "project",
          environmentId: "environment",
          title: state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain",
          workspaceRoot: state.workspaceRoot,
          scripts: [],
        }) as never,
  useProjects: (() => []) as never,
  useQuietThreadShell: ((ref: unknown) =>
    ref === null
      ? null
      : {
          id: "thread",
          environmentId: "environment",
          projectId: "project",
          worktreePath: state.folder,
          branch: null,
          pullRequests: state.pullRequests,
          issues: state.issues,
        }) as never,
  useServerConfigs: (() =>
    new Map(
      state.configLoaded
        ? [
            [
              EnvironmentId.make("environment"),
              {
                scratchWorkspaceRoot: SCRATCH_ROOT,
                environment: { capabilities: { pullRequests: true } },
              },
            ],
          ]
        : [],
    )) as never,
  useServerConfigEnvironmentIds: () =>
    new Set(state.configLoaded ? [EnvironmentId.make("environment")] : []),
}));
vi.mock(import("~/state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: (() => state.configAtom) as never,
    },
  };
});
vi.mock(import("~/state/session"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentScope: () => true,
}));
// Neither folder is a repository, which is what the server reports for both.
vi.mock(import("~/state/vcs"), async (importOriginal) => {
  const actual = await importOriginal();
  const notARepo = Atom.make(
    AsyncResult.success({
      isRepo: false,
      hasPrimaryRemote: false,
      isDefaultRef: false,
      refName: null,
      hasWorkingTreeChanges: false,
      workingTree: { files: [], insertions: 0, deletions: 0 },
      hasUpstream: false,
      aheadCount: 0,
      behindCount: 0,
      aheadOfDefaultCount: 0,
      pr: null,
    }),
  );
  return {
    ...actual,
    vcsEnvironment: {
      ...actual.vcsEnvironment,
      status: (() => state.statusAtom ?? notARepo) as never,
    },
  };
});

import { act, render } from "../../../test/render";
import { useRightPanelStore } from "../../rightPanelStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { PopoverCreateHandle } from "../ui/popover";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadDetailsPanel } from "./ThreadDetailsPanel";
import { ThreadDetailsContext, ThreadDetailsUsage } from "./ThreadDetailsUsage";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
const configAtom = Atom.make<{ scratchWorkspaceRoot: string; settings: object } | null>(null);
state.configAtom = configAtom;
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;
const linkedPullRequest: ThreadPullRequestLink = {
  host: "github.com",
  repository: "pingdotgg/t3code",
  number: 27513,
  url: "https://github.com/pingdotgg/t3code/pull/27513",
  source: "manual",
  linkedAt: "2026-10-30T00:00:00.000Z",
  snapshot: null,
  stack: null,
};

function setup(input: {
  workspaceRoot: string;
  folder: string;
  pullRequests?: ThreadPullRequestLink[];
  issues?: ThreadIssueLink[];
  configLoaded?: boolean;
  repo?: { currentBranch: string };
  workingTree?: { insertions: number; deletions: number };
}) {
  state.configLoaded = input.configLoaded ?? true;
  appAtomRegistry.set(
    configAtom,
    state.configLoaded ? { scratchWorkspaceRoot: SCRATCH_ROOT, settings: {} } : null,
  );
  state.workspaceRoot = input.workspaceRoot;
  state.folder = input.folder;
  state.pullRequests = input.pullRequests ?? [];
  state.issues = input.issues ?? [];
  state.statusAtom = input.repo
    ? Atom.make(
        AsyncResult.success({
          isRepo: true,
          hasPrimaryRemote: true,
          isDefaultRef: false,
          refName: input.repo.currentBranch,
          hasWorkingTreeChanges: input.workingTree !== undefined,
          workingTree: {
            rootPath: input.workspaceRoot,
            files: [],
            insertions: input.workingTree?.insertions ?? 0,
            deletions: input.workingTree?.deletions ?? 0,
          },
          hasUpstream: false,
          aheadCount: 0,
          behindCount: 0,
          aheadOfDefaultCount: 0,
          pr: null,
        }),
      )
    : null;
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => anchor.remove(),
  };
}

const machines = (["This Mac", "Server"] as const).map((label, index) => ({
  environmentId: EnvironmentId.make(index === 0 ? "environment" : "other"),
  projectId: ProjectId.make("project"),
  label,
  isPrimary: index === 0,
  machine: "server" as const,
}));

function PanelContent({
  fixture,
  draftEnvMode,
  onMachines = false,
  isGitRepo = false,
  popover = false,
  offersWorkspaceModes = false,
  withScripts = false,
  cardHeight = placement.height,
  openIn = false,
}: {
  fixture: ReturnType<typeof setup>;
  /** Renders an unsent draft in this mode instead of a started thread. */
  draftEnvMode?: "local" | "worktree";
  onMachines?: boolean;
  isGitRepo?: boolean;
  /** Too narrow for the card beside the chat, so it opens as a popover. */
  popover?: boolean;
  offersWorkspaceModes?: boolean;
  withScripts?: boolean;
  cardHeight?: number;
  openIn?: boolean;
}) {
  const noop = () => {};
  const scriptResult = async () => ({ ok: true }) as never;
  return (
    <ChatCanvasContext
      value={{
        container,
        lane: { padding: 48, minChatWidth: 640 },
        layout: resolveChatCanvasLayout({ container, preview: null }),
        previewKey: null,
        measureDetailsCard: noop,
        detailsCardTopInset: 0,
        detailsCardWidth: 280,
        preferredDetailsCard: placement,
        detailsCardPlacement: popover ? null : { ...placement, height: cardHeight },
      }}
    >
      <ThreadDetailsPanel
        anchor={fixture.anchor}
        handle={fixture.handle}
        environmentId={threadRef.environmentId}
        threadId={threadRef.threadId}
        projectId={ProjectId.make("project")}
        composerDraftTarget={threadRef}
        worktreePath={draftEnvMode === undefined ? state.folder : null}
        isServerThread={draftEnvMode === undefined}
        activeProjectName={state.workspaceRoot === SCRATCH_ROOT ? "No project" : "plain"}
        activeProjectScripts={withScripts ? [] : undefined}
        preferredScriptId={null}
        keybindings={[]}
        availableEditors={openIn ? ["vscode"] : []}
        showOpenInPicker={openIn}
        openInShortcutEnabled={false}
        gitCwd={state.folder}
        workspaceMutationId={null}
        isGitRepo={isGitRepo}
        offersWorkspaceModes={offersWorkspaceModes}
        envLocked={draftEnvMode === undefined}
        availableEnvironments={onMachines ? machines : []}
        {...(onMachines ? { onEnvironmentChange: noop } : {})}
        onEnvModeChange={noop}
        envMode={draftEnvMode ?? "local"}
        startFromOrigin={false}
        onStartFromOriginChange={noop}
        onComposerFocusRequest={noop}
        onRunProjectScript={noop}
        onAddProjectScript={scriptResult}
        onUpdateProjectScript={scriptResult}
        onDeleteProjectScript={scriptResult}
        usage={{} as never}
        taskList={null}
      />
    </ChatCanvasContext>
  );
}

function Panel(props: ComponentProps<typeof PanelContent>) {
  return (
    <RegistryContext.Provider value={appAtomRegistry}>
      <PanelContent {...props} />
    </RegistryContext.Provider>
  );
}

it("offers no git controls in a No project thread, but shows its linked pull request", async () => {
  using fixture = setup({
    workspaceRoot: SCRATCH_ROOT,
    folder: `${SCRATCH_ROOT}/thread`,
    pullRequests: [linkedPullRequest],
  });
  await using _screen = await render(<Panel fixture={fixture} />);
  await expect.element(page.getByText("#27513")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Initialize Git" }))
    .not.toBeInTheDocument();
});

it("shows Current checkout where no worktree can come from, even when New worktree is the default", async () => {
  using fixture = setup({ workspaceRoot: SCRATCH_ROOT, folder: SCRATCH_ROOT });
  await using _screen = await render(<Panel fixture={fixture} draftEnvMode="worktree" />);
  await expect.element(page.getByLabelText("Run context: Current checkout")).toBeVisible();
  await expect.element(page.getByRole("button", { name: /Run context/ })).not.toBeInTheDocument();
});

it("offers only machines where no worktree can come from and several machines exist", async () => {
  using fixture = setup({ workspaceRoot: SCRATCH_ROOT, folder: SCRATCH_ROOT });
  await using _screen = await render(
    <Panel fixture={fixture} draftEnvMode="worktree" onMachines />,
  );
  await page.getByRole("button", { name: "Run context: This Mac" }).click();
  await expect.element(page.getByText("Run on")).toBeVisible();
  await expect.element(page.getByText("New worktree")).not.toBeInTheDocument();
});

it("shows a linked pull request in a folder that is not a git repository", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    pullRequests: [linkedPullRequest],
  });
  await using _screen = await render(<Panel fixture={fixture} />);
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
  await expect.element(page.getByText("#27513")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Initialize Git" })).toBeVisible();
});

it("offers no Initialize Git before the server config says where No project lives", async () => {
  using fixture = setup({
    workspaceRoot: SCRATCH_ROOT,
    folder: `${SCRATCH_ROOT}/thread`,
    configLoaded: false,
  });
  await using _screen = await render(<Panel fixture={fixture} />);
  await expect.element(page.getByRole("region", { name: "Workspace" })).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Initialize Git" }))
    .not.toBeInTheDocument();
});

it("names the Changes row's line counts in words for screen readers", async () => {
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: "/work/repo",
    repo: { currentBranch: "feature" },
    workingTree: { insertions: 84, deletions: 2 },
  });

  await using _screen = await render(<Panel fixture={fixture} isGitRepo />);

  const changes = page.getByRole("button", { name: /^Changes/ });
  await expect.element(changes).toHaveAccessibleName(/84 additions, 2 deletions/);
});

it("leaves out the main checkout's changes on a draft that gets a new worktree", async () => {
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: "/work/repo",
    repo: { currentBranch: "main" },
    workingTree: { insertions: 84, deletions: 2 },
  });
  const draft = (draftEnvMode: "local" | "worktree") => (
    <Panel fixture={fixture} isGitRepo offersWorkspaceModes draftEnvMode={draftEnvMode} />
  );

  await using screen = await render(draft("local"));
  const changes = page.getByRole("button", { name: /^Changes/ });
  await expect.element(changes).toBeVisible();

  await screen.rerender(draft("worktree"));
  await expect.element(changes).not.toBeInTheDocument();
});

it("keeps a commit message being written when the card switches between popover and inline", async () => {
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: "/work/repo",
    repo: { currentBranch: "feature" },
    workingTree: { insertions: 1, deletions: 0 },
  });
  useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", true);

  await using screen = await render(<Panel fixture={fixture} isGitRepo popover />);
  await page.getByRole("button", { name: "Git action options" }).click();
  await page.getByRole("menuitem", { name: "Commit", exact: true }).click();
  const message = page.getByPlaceholder("Leave empty to auto-generate");
  await message.fill("half-written message");

  await screen.rerender(<Panel fixture={fixture} isGitRepo />);
  await vi.waitFor(() =>
    expect(document.querySelector('[data-thread-details-panel="popover"]')).toBeNull(),
  );
  await expect.element(message).toHaveValue("half-written message");
});

it("drops a commit message once another folder was shown, every time", async () => {
  using fixture = setup({
    workspaceRoot: "/work/first",
    folder: "/work/first",
    repo: { currentBranch: "feature" },
    workingTree: { insertions: 1, deletions: 0 },
  });
  useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", true);
  await using screen = await render(<Panel fixture={fixture} isGitRepo popover />);
  const showFolder = async (folder: string) => {
    state.workspaceRoot = folder;
    state.folder = folder;
    await screen.rerender(<Panel fixture={fixture} isGitRepo popover />);
  };
  const message = page.getByPlaceholder("Leave empty to auto-generate");
  const openCommit = async () => {
    await page.getByRole("button", { name: "Git action options" }).click();
    await page.getByRole("menuitem", { name: "Commit", exact: true }).click();
    await expect.element(message).toBeVisible();
  };

  await showFolder("/work/second");
  await openCommit();
  await message.fill("message for the second folder");
  await showFolder("/work/third");
  await expect.element(message).not.toBeInTheDocument();

  await showFolder("/work/second");
  await openCommit();
  await expect.element(message).toHaveValue("");
});

it("closes the commit dialog with the card, and keeps its message", async () => {
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: "/work/repo",
    repo: { currentBranch: "feature" },
    workingTree: { insertions: 1, deletions: 0 },
  });
  const showCard = (open: boolean) =>
    act(() => useRightPanelStore.getState().setThreadPanelOpen(threadRef, "popover", open));
  await using _screen = await render(<Panel fixture={fixture} isGitRepo popover />);
  await showCard(true);
  const openCommit = async () => {
    await page.getByRole("button", { name: "Git action options" }).click();
    await page.getByRole("menuitem", { name: "Commit", exact: true }).click();
  };
  await openCommit();
  const message = page.getByPlaceholder("Leave empty to auto-generate");
  await message.fill("half-written message");

  await showCard(false);
  await expect.element(message).not.toBeInTheDocument();
  await showCard(true);
  await expect.element(page.getByRole("button", { name: "Git action options" })).toBeVisible();
  await expect.element(message).not.toBeInTheDocument();
  await openCommit();
  await expect.element(message).toHaveValue("half-written message");
});

it("shortens a very large change total in the Changes row", async () => {
  using fixture = setup({
    workspaceRoot: "/work/repo",
    folder: "/work/repo",
    repo: { currentBranch: "feature" },
    workingTree: { insertions: 2_345_678, deletions: 99_999 },
  });

  await using _screen = await render(<Panel fixture={fixture} isGitRepo />);

  const changes = page.getByRole("button", { name: /^Changes/ });
  await expect.element(changes.getByText("+2.3m", { exact: true })).toBeVisible();
  await expect.element(changes.getByText("-99,999", { exact: true })).toBeVisible();
});

it("lists a linked issue when the project root is not a repository", async () => {
  using fixture = setup({
    workspaceRoot: "/work/plain",
    folder: "/work/plain",
    issues: [
      decodeIssueLink({
        tracker: "jira",
        host: "example.atlassian.net",
        scope: "PROJ",
        key: "PROJ-7",
        projectId: "project",
        url: "https://example.atlassian.net/browse/PROJ-7",
        source: "agent",
        linkedAt: "2026-12-10T00:00:00.000Z",
        displayKey: "PROJ-7",
        title: "Linked from a plain folder",
      }),
    ],
  });

  await using _screen = await render(<Panel fixture={fixture} />);

  await expect
    .element(page.getByRole("link", { name: "Issue PROJ-7: Linked from a plain folder" }))
    .toBeInTheDocument();
});

it("gives screen readers the context row's details in its name, on an element with a role", async () => {
  await using _screen = await render(
    <ThreadDetailsContext
      usage={{
        usedTokens: 91_325,
        maxTokens: 1_000_000,
        usedPercentage: 9.1325,
        remainingTokens: 908_675,
        remainingPercentage: 90.8675,
        inputTokens: 91_273,
        cachedInputTokens: 90_810,
        outputTokens: 52,
        autoCompactThreshold: 967_000,
        updatedAt: "2026-12-24T00:00:00.000Z",
      }}
    />,
  );

  const row = page.getByLabelText(/^Context: 9% used/);
  // NVDA browse mode ignores the name of an element without a role.
  await expect.element(row).toHaveAttribute("role");
  await expect.element(row).toHaveAccessibleName(/91\.?\d*k of 1m tokens.*compacts/i);
});

it("gives screen readers a usage row's reset time and account in its name", async () => {
  const instanceId = ProviderInstanceId.make("codex");
  vi.setSystemTime("2026-12-24T09:00:00.000Z");
  onTestFinished(() => void vi.useRealTimers());
  const resetsAt = "2026-12-24T12:00:00.000Z";
  await using _screen = await render(
    <ThreadDetailsUsage
      environmentId={EnvironmentId.make("environment")}
      providerInstanceId={instanceId}
      model={null}
      cwd={null}
      sources={[
        {
          id: UsageLimitSourceId.make("quota"),
          kind: "http",
          label: "Quota server",
          checkedAt: "2026-12-24T09:00:00.000Z",
          accounts: [],
          quotaAccounts: [
            {
              id: "bound",
              label: "Work plan",
              providerInstanceId: instanceId,
              windows: [{ id: "5h", kind: "session", label: "5h", usedPercent: 40, resetsAt }],
            },
          ],
        },
      ]}
    />,
  );

  await expect
    .element(page.getByRole("link", { name: /^5h: 60% left/ }))
    .toHaveAccessibleName(/Resets in .*\. Work plan$/);
});

it("lists the t3.json actions on disk when the actions menu opens again after the file changed", async () => {
  using fixture = setup({ workspaceRoot: "/work/plain", folder: "/work/plain" });
  const t3Json = (name: string) =>
    JSON.stringify({ scripts: [{ name, command: `npm run dev -- --port ${name.slice(-4)}` }] });
  t3File.disk = t3Json("Dev 4100");
  t3File.cached = t3File.disk;
  await using _screen = await render(<Panel fixture={fixture} withScripts />);

  const chooser = page.getByRole("button", { name: "Choose project action" });
  await chooser.click();
  await expect.element(page.getByRole("menuitem", { name: /Dev 4100/ })).toBeVisible();
  await chooser.click();
  await expect.element(page.getByRole("menu")).not.toBeInTheDocument();

  // A setup hook rewrites this checkout's t3.json outside T3 Code.
  t3File.disk = t3Json("Dev 4200");

  await chooser.click();
  await expect.element(page.getByRole("menuitem", { name: /Dev 4200/ })).toBeVisible();
});

it.for([
  { density: "compact", cardHeight: 200 },
  { density: "essential", cardHeight: 100 },
])(
  "keeps the machine, folder and Open in rows when the card has little height ($density)",
  async ({ density, cardHeight }) => {
    // Density comes from the styled heights. Loaded here, as the tests above run without it.
    await import("~/index.css");
    using fixture = setup({
      workspaceRoot: "/work/plain",
      folder: "/work/plain",
      repo: { currentBranch: "main" },
      workingTree: { insertions: 1, deletions: 1 },
    });
    await using _screen = await render(
      <Panel
        fixture={fixture}
        onMachines
        offersWorkspaceModes
        isGitRepo
        withScripts
        openIn
        cardHeight={cardHeight}
      />,
    );
    const card = page.getByRole("region", { name: "Thread details" });
    await expect.element(card).toHaveAttribute("data-density", density);
    for (const row of [
      card.getByLabelText("Run context: This Mac"),
      card.getByLabelText("Run context: plain"),
      card.getByRole("button", { name: "Open in VS Code" }),
    ]) {
      await expect.element(row).toBeInTheDocument();
      row.element().scrollIntoView();
      await expect.element(row).toBeInViewport();
    }
  },
);
