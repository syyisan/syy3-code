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

import { render } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import type { NewProjectScriptInput } from "../projectScriptEditor";

const commands = vi.hoisted(() => ({
  updateSettings: vi.fn(),
  upsertKeybinding: vi.fn(),
  removeKeybinding: vi.fn(),
}));
const atoms = vi.hoisted(() => ({ settings: undefined as unknown, config: undefined as unknown }));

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
      settingsValueAtom: () => atoms.settings,
      configValueAtom: () => atoms.config,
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

import { useProjectScriptEditing } from "./useProjectScriptEditing";

const projectId = ProjectId.make("project");
const project = { id: projectId, workspaceRoot: "/work", scripts: [] as readonly ProjectScript[] };
const streamed = Atom.make<ServerSettings>(DEFAULT_SERVER_SETTINGS).pipe(Atom.keepAlive);

let server: ServerSettings;

type Editing = ReturnType<typeof useProjectScriptEditing>;

function Probe({ onResult }: { onResult: (editing: Editing) => void }) {
  const editing = useProjectScriptEditing({
    environmentId: EnvironmentId.make("remote"),
    project: project as never,
    settings: DEFAULT_SERVER_SETTINGS as never,
  });
  onResult(editing);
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
  atoms.settings = streamed;
  atoms.config = Atom.make({
    keybindings: [],
    environment: { capabilities: { projectSettingsOverrides: true } },
  });
  appAtomRegistry.set(streamed, DEFAULT_SERVER_SETTINGS);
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

  it("keeps a saved action while the config stream still shows the save before it", async () => {
    await using hook = await setup();
    const { editing } = hook;
    await editing.saveProjectScript(action("Build"));
    const afterBuild = structuredClone(server);
    await editing.saveProjectScript(action("Lint"));

    appAtomRegistry.set(streamed, afterBuild);
    await editing.saveProjectScript(action("Test"));

    expect(savedNames()).toEqual(["Build", "Lint", "Test"]);
  });

  it("starts from another client's change once the stream shows it", async () => {
    await using hook = await setup();
    const { editing } = hook;
    await editing.saveProjectScript(action("Build"));
    await editing.saveProjectScript(action("Lint"));

    server = applyServerSettingsPatch(server, {
      projectSettingsOverrides: { [projectId]: { defaultProjectScripts: [] } },
    });
    appAtomRegistry.set(streamed, structuredClone(server));
    await editing.saveProjectScript(action("Test"));

    expect(savedNames()).toEqual(["Test"]);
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
