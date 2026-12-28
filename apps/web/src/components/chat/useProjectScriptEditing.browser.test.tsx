import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type ProjectScript,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import type { NewProjectScriptInput } from "../projectScriptEditor";

const commands = vi.hoisted(() => ({
  getSettings: vi.fn(),
  updateSettings: vi.fn(),
  upsertKeybinding: vi.fn(),
  removeKeybinding: vi.fn(),
}));
const atoms = vi.hoisted(() => ({ config: undefined as unknown }));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      configValueAtom: () => atoms.config,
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

import { useProjectScriptSettings } from "../settings/useProjectScriptSettings";
import { useProjectScriptEditing } from "./useProjectScriptEditing";

const projectId = ProjectId.make("project");
const project = { id: projectId, workspaceRoot: "/work", scripts: [] as readonly ProjectScript[] };

let server: ServerSettings;

type Editing = ReturnType<typeof useProjectScriptEditing>;

function Probe({ onResult }: { onResult: (editing: Editing) => void }) {
  const editing = useProjectScriptEditing({
    environmentId: EnvironmentId.make("remote"),
    project: project as never,
  });
  onResult(editing);
  return null;
}

type Settings = ReturnType<typeof useProjectScriptSettings>;

function SettingsProbe({ onResult }: { onResult: (settings: Settings) => void }) {
  onResult(
    useProjectScriptSettings([
      { environmentId: EnvironmentId.make("remote"), keybindings: [], project },
    ]),
  );
  return null;
}

const action = (name: string, keybinding?: string): NewProjectScriptInput => ({
  name,
  command: `echo ${name}`,
  icon: "play",
  runOnWorktreeCreate: false,
  waitForSetup: false,
  runOnSettle: false,
  previewUrl: null,
  autoOpenPreview: false,
  ...(keybinding ? { keybinding } : {}),
});
const savedNames = () =>
  server.projectSettingsOverrides[projectId]?.defaultProjectScripts?.map(({ name }) => name);

async function setup() {
  vi.clearAllMocks();
  server = DEFAULT_SERVER_SETTINGS;
  atoms.config = Atom.make({
    keybindings: [],
    environment: { capabilities: { projectSettingsOverrides: true } },
  });
  commands.getSettings.mockImplementation(async () => AsyncResult.success(server));
  commands.updateSettings.mockImplementation(
    async ({ input }: { input: { patch: ServerSettingsPatch } }) =>
      AsyncResult.success((server = applyServerSettingsPatch(server, input.patch))),
  );
  commands.upsertKeybinding.mockResolvedValue(AsyncResult.success(undefined));
  let editing: Editing | undefined;
  const screen = await render(<Probe onResult={(next) => (editing = next)} />);
  return { editing: editing!, [Symbol.asyncDispose]: () => screen[Symbol.asyncDispose]() };
}

describe("useProjectScriptEditing", () => {
  it("keeps both actions when two saves overlap", async () => {
    await using hook = await setup();
    const { editing } = hook;

    await Promise.all([
      editing.saveProjectScript(action("Build")),
      editing.saveProjectScript(action("Lint")),
    ]);

    expect(savedNames()).toEqual(["Build", "Lint"]);
  });

  it("starts each save from the server's settings, including another client's change", async () => {
    await using hook = await setup();
    const { editing } = hook;
    await editing.saveProjectScript(action("Build"));
    await editing.saveProjectScript(action("Lint"));
    expect(savedNames()).toEqual(["Build", "Lint"]);

    server = applyServerSettingsPatch(server, {
      projectSettingsOverrides: { [projectId]: { defaultProjectScripts: [] } },
    });
    await editing.saveProjectScript(action("Test"));

    expect(savedNames()).toEqual(["Test"]);
  });

  it("writes nothing when the server's settings cannot be read", async () => {
    await using hook = await setup();
    commands.getSettings.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Settings read failed"))),
    );

    expect((await hook.editing.saveProjectScript(action("Build")))._tag).toBe("Failure");
    expect(commands.updateSettings).not.toHaveBeenCalled();
  });

  it("keeps both actions when a Settings save overlaps one from the thread", async () => {
    await using hook = await setup();
    let settings: Settings | undefined;
    await using _screen = await render(<SettingsProbe onResult={(next) => (settings = next)} />);

    await act(async () => {
      await Promise.all([
        hook.editing.saveProjectScript(action("Build")),
        settings!.submit(null, action("Lint")),
      ]);
    });

    expect(savedNames()).toEqual(["Build", "Lint"]);
  });

  it("saves the next action after one fails", async () => {
    await using hook = await setup();
    const { editing } = hook;
    commands.updateSettings.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Settings write failed"))),
    );

    const [failed, saved] = await Promise.all([
      editing.saveProjectScript(action("Build")),
      editing.saveProjectScript(action("Lint")),
    ]);

    expect([failed._tag, saved._tag]).toEqual(["Failure", "Success"]);
    expect(savedNames()).toEqual(["Lint"]);
  });

  it("retries a failed shortcut on the action it already created", async () => {
    await using hook = await setup();
    const { editing } = hook;
    commands.upsertKeybinding.mockResolvedValueOnce(
      AsyncResult.failure(Cause.fail(new Error("Shortcut write failed"))),
    );
    const draft = action("Build", "mod+shift+k");
    const onActionCreated = vi.fn<(scriptId: string) => void>();

    expect((await editing.saveProjectScript(draft, onActionCreated))._tag).toBe("Failure");
    expect(onActionCreated).toHaveBeenCalledExactlyOnceWith("build");
    expect((await editing.updateProjectScript("build", draft, true))._tag).toBe("Success");

    expect(savedNames()).toEqual(["Build"]);
    expect(commands.upsertKeybinding).toHaveBeenLastCalledWith(
      expect.objectContaining({ input: expect.objectContaining({ command: "script.build.run" }) }),
    );
  });
});
