import { act, render } from "../../../test/render";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type ProjectScript,
  type ResolvedKeybindingsConfig,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import type { NewProjectScriptInput } from "../projectScriptEditor";

const commands = vi.hoisted(() => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  upsertKeybinding: vi.fn(),
  removeKeybinding: vi.fn(),
}));
const mocked = vi.hoisted(() => ({
  projects: [] as readonly {
    environmentId: EnvironmentId;
    id: ProjectId;
    scripts: readonly ProjectScript[];
  }[],
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => mocked.projects as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      getSettings: "getSettings",
      updateSettings: "updateSettings",
      upsertKeybinding: "upsertKeybinding",
      removeKeybinding: "removeKeybinding",
    } as unknown as typeof actual.serverEnvironment,
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((command: keyof typeof commands) => commands[command]) as never,
}));

import { useProjectScriptSettings } from "./useProjectScriptSettings";

const environmentId = EnvironmentId.make("remote");
const lint: ProjectScript = {
  id: "lint",
  name: "Lint",
  command: "vp lint",
  icon: "lint",
  runOnWorktreeCreate: false,
};
const lintBinding: ResolvedKeybindingsConfig = [
  {
    command: "script.lint.run",
    shortcut: {
      key: "k",
      metaKey: false,
      ctrlKey: false,
      shiftKey: true,
      altKey: false,
      modKey: true,
    },
  },
];
const input: NewProjectScriptInput = {
  name: lint.name,
  command: lint.command,
  icon: lint.icon,
  runOnWorktreeCreate: false,
  waitForSetup: false,
  runOnSettle: false,
  previewUrl: null,
  autoOpenPreview: false,
};

let server: ServerSettings;

type ProjectScriptSettings = ReturnType<typeof useProjectScriptSettings>;

function Probe(props: {
  targets: Parameters<typeof useProjectScriptSettings>[0];
  onResult: (settings: ProjectScriptSettings) => void;
}) {
  props.onResult(useProjectScriptSettings(props.targets));
  return null;
}

async function renderSettings(
  keybindings: ResolvedKeybindingsConfig,
  scope: "project" | "environment" = "project",
  scripts: readonly ProjectScript[] = [lint],
) {
  server = {
    ...DEFAULT_SERVER_SETTINGS,
    defaultProjectScripts: scope === "environment" ? scripts : [],
  };
  let settings: ProjectScriptSettings | undefined;
  const screen = await render(
    <Probe
      targets={[
        {
          environmentId,
          keybindings,
          ...(scope === "project" ? { project: { id: ProjectId.make("project"), scripts } } : {}),
        },
      ]}
      onResult={(next) => (settings = next)}
    />,
  );
  return {
    ...screen,
    get settings() {
      return settings!;
    },
  };
}

async function submitInAct(
  submit: ProjectScriptSettings["submit"],
  changes: Partial<NewProjectScriptInput>,
) {
  let result: Awaited<ReturnType<typeof submit>> | undefined;
  await act(async () => {
    result = await submit(lint.id, { ...input, ...changes });
  });
  return result!;
}
function setup(settings: ServerSettings = DEFAULT_SERVER_SETTINGS) {
  vi.clearAllMocks();
  mocked.projects = [];
  server = settings;
  for (const command of Object.values(commands))
    command.mockResolvedValue(AsyncResult.success(undefined));
  commands.getSettings.mockImplementation(async () => AsyncResult.success(server));
  commands.updateSettings.mockImplementation(
    async ({ input }: { input: { patch: ServerSettingsPatch } }) =>
      AsyncResult.success((server = applyServerSettingsPatch(server, input.patch))),
  );
}

describe("useProjectScriptSettings", () => {
  it.each(["project", "environment"] as const)(
    "builds each %s change on the last one before the page shows it",
    async (scope) => {
      setup();
      await using screen = await renderSettings([], scope, []);
      const names = () =>
        (scope === "project"
          ? server.projectSettingsOverrides[ProjectId.make("project")]?.defaultProjectScripts
          : server.defaultProjectScripts
        )?.map(({ id, name }) => [id, name]);
      const submit = async (id: string | null, name: string) => {
        await act(async () => {
          expect((await screen.settings.submit(id, { ...input, name }))._tag).toBe("Success");
        });
      };

      await submit(null, "Build");
      await submit(null, "Test");
      await submit(null, "Build");
      expect(names()).toEqual([
        ["build", "Build"],
        ["test", "Test"],
        ["build-2", "Build"],
      ]);

      await submit("test", "Unit tests");
      await act(async () => {
        await screen.settings.persist(
          (current) => current.filter(({ id }) => id !== "build"),
          "build",
          null,
        );
      });
      expect(names()).toEqual([
        ["test", "Unit tests"],
        ["build-2", "Build"],
      ]);
    },
  );

  it("retries a creation whose shortcut failed without duplicating the action", async () => {
    setup();
    commands.upsertKeybinding.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Temporary shortcut failure"))),
    );
    const projects = [ProjectId.make("first"), ProjectId.make("second")];
    let settings: ProjectScriptSettings | undefined;
    const renderTargets = (firstScripts: readonly ProjectScript[]) => (
      <Probe
        targets={projects.map((id, index) => ({
          environmentId,
          keybindings: [],
          project: { id, scripts: index === 0 ? firstScripts : [] },
        }))}
        onResult={(next) => (settings = next)}
      />
    );
    await using screen = await render(renderTargets([]));
    const draft = { ...input, keybinding: "mod+shift+k" };
    const onActionCreated = vi.fn<(scriptId: string) => void>();

    await act(async () => {
      expect((await settings!.submit(null, draft, onActionCreated))._tag).toBe("Failure");
    });
    expect(onActionCreated).toHaveBeenCalledExactlyOnceWith(lint.id);
    expect(commands.updateSettings).toHaveBeenCalledTimes(1);

    // The first project now has the action; the second was never written.
    await screen.rerender(renderTargets([lint]));
    await act(async () => {
      expect((await settings!.submit(lint.id, draft, onActionCreated, true))._tag).toBe("Success");
    });
    for (const [index, id] of projects.entries()) {
      expect(commands.updateSettings).toHaveBeenNthCalledWith(index + 2, {
        environmentId,
        input: {
          patch: {
            projectSettingsOverrides: {
              [id]: { defaultProjectScripts: [expect.objectContaining({ id: lint.id })] },
            },
          },
        },
      });
    }
  });

  it.each(["project", "environment"] as const)(
    "preserves the shortcut for %s action name and command edits",
    async (scope) => {
      setup();
      await using screen = await renderSettings(lintBinding, scope);
      const { submit } = screen.settings;
      const changes = { name: "Lint and fix", command: "vp lint --fix" };

      const result = await submitInAct(submit, changes);

      expect(result._tag).toBe("Success");
      const scripts = [expect.objectContaining({ id: lint.id, ...changes })];
      expect(commands.updateSettings).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: {
          patch:
            scope === "project"
              ? { projectSettingsOverrides: { project: { defaultProjectScripts: scripts } } }
              : { defaultProjectScripts: scripts },
        },
      });
      expect(commands.removeKeybinding).not.toHaveBeenCalled();
      expect(commands.upsertKeybinding).not.toHaveBeenCalled();
    },
  );

  it.each([
    { name: "a folded project's stale scripts", folded: true, removesShortcut: true },
    { name: "an unfolded legacy project's scripts", folded: false, removesShortcut: false },
  ])(
    "deleting a default action checks $name for its shortcut",
    async ({ folded, removesShortcut }) => {
      setup();
      const otherProjectId = ProjectId.make("other");
      mocked.projects = [{ environmentId, id: otherProjectId, scripts: [lint] }];
      const settings: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        defaultProjectScripts: [lint],
        projectSettingsFolded: folded,
      };
      server = settings;
      let hook: ProjectScriptSettings | undefined;
      await using _screen = await render(
        <Probe
          targets={[{ environmentId, keybindings: lintBinding }]}
          onResult={(next) => (hook = next)}
        />,
      );

      await act(async () => {
        await hook!.persist((current) => current.filter(({ id }) => id !== lint.id), lint.id, null);
      });

      expect(commands.updateSettings).toHaveBeenCalledTimes(1);
      if (removesShortcut) {
        expect(commands.removeKeybinding).toHaveBeenCalledExactlyOnceWith({
          environmentId,
          input: expect.objectContaining({ command: "script.lint.run" }),
        });
      } else {
        expect(commands.removeKeybinding).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["delete", "reset"] as const)(
    "removes the shortcut once when %s clears the action from every checkout",
    async (change) => {
      setup();
      const checkouts = [ProjectId.make("checkout-a"), ProjectId.make("checkout-b")];
      const settings = {
        ...DEFAULT_SERVER_SETTINGS,
        projectSettingsOverrides: Object.fromEntries(
          checkouts.map((id) => [id, { defaultProjectScripts: [lint] }]),
        ),
      };
      server = settings;
      let hook: ProjectScriptSettings | undefined;
      await using _screen = await render(
        <Probe
          targets={checkouts.map((id) => ({
            environmentId,
            keybindings: lintBinding,
            project: { id, scripts: [] },
          }))}
          onResult={(next) => (hook = next)}
        />,
      );

      await act(async () => {
        await (change === "delete"
          ? hook!.persist((current) => current.filter(({ id }) => id !== lint.id), lint.id, null)
          : hook!.persist(() => null));
      });

      expect(commands.updateSettings).toHaveBeenCalledTimes(2);
      expect(commands.removeKeybinding).toHaveBeenCalledExactlyOnceWith({
        environmentId,
        input: expect.objectContaining({ command: "script.lint.run" }),
      });
    },
  );

  it("refuses to save an edit to an action another window already deleted", async () => {
    setup();
    await using screen = await renderSettings([], "project", []);

    const result = await submitInAct(screen.settings.submit, { keybinding: "mod+shift+k" });

    expect(result._tag).toBe("Failure");
    expect(commands.updateSettings).not.toHaveBeenCalled();
    expect(commands.upsertKeybinding).not.toHaveBeenCalled();
  });
});
