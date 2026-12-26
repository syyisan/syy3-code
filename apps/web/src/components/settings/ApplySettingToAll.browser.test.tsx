import {
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../../index.css";
import { render } from "../../../test/render";

const state = vi.hoisted(() => ({
  environments: [] as Record<string, unknown>[],
  readOnly: "read-only",
  save: vi.fn(),
  toast: vi.fn(),
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => ({ environments: state.environments })) as never,
  readEnvironment: ((id: string) =>
    state.environments.find((entry) => entry.environmentId === id) ?? null) as never,
  useEnvironmentProvidersIgnoringCheckedAt: () => new Map(),
}));
vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentsWithScope: (environments, scope) =>
    new Set(
      environments
        .map(({ environmentId }) => environmentId)
        .filter((id) => scope === AuthSettingsWriteScope && id !== state.readOnly),
    ),
  readEnvironmentScope: (id) => id !== state.readOnly,
}));
vi.mock(import("../../state/environmentOrder"), async (original) => ({
  ...(await original()),
  useInCatalogOrder: ((environments: unknown) => environments) as never,
}));
vi.mock(import("./useSettingsProjectGroups"), async (original) => ({
  ...(await original()),
  useSettingsProjectGroups: () => [],
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => state.save) as never,
}));
vi.mock(import("../ui/toast"), async (original) => {
  const actual = await original();
  return { ...actual, toastManager: { ...actual.toastManager, add: state.toast } };
});

import { SettingsRow } from "./settingsLayout";
import { SettingsScopeProvider } from "./SettingsScopeContext";

const environment = (id: string, label: string, settings: Partial<ServerSettings> | null) => ({
  environmentId: EnvironmentId.make(id),
  label,
  displayUrl: `https://${id}.example.test`,
  connection: { phase: settings === null ? "offline" : "connected" },
  serverConfig:
    settings === null
      ? null
      : {
          settings: { ...DEFAULT_SERVER_SETTINGS, ...settings },
          environment: { capabilities: {}, platform: { os: "linux" } },
        },
});

const content = (keys: (keyof ServerSettings)[] = ["branchNamePrefix"]) => (
  <SettingsScopeProvider search={{}} onChange={() => {}}>
    <SettingsRow serverScoped title="Branch prefix" settingKeys={keys} />
  </SettingsScopeProvider>
);

function setup() {
  state.environments = [
    environment("laptop", "Laptop", { branchNamePrefix: "team/" }),
    environment("server", "Build server", { branchNamePrefix: "old/" }),
    environment("mini", "Mac mini", { branchNamePrefix: "" }),
    environment("read-only", "Shared box", { branchNamePrefix: "shared/" }),
    environment("away", "Away", null),
  ];
  state.toast.mockReset();
  state.save
    .mockReset()
    .mockImplementation(
      async ({
        environmentId,
        input,
      }: {
        environmentId: string;
        input: { patch: ServerSettingsPatch };
      }) =>
        environmentId === "mini"
          ? AsyncResult.failure(Cause.fail(new Error("Disk full")))
          : AsyncResult.success(
              applyServerSettingsPatch(
                (
                  state.environments.find((entry) => entry.environmentId === environmentId)!
                    .serverConfig as { settings: ServerSettings }
                ).settings,
                input.patch,
              ),
            ),
    );
}

const layers = () => page.getByRole("button", { name: /Show where this value comes from/ });
const section = (name: string) =>
  page.getByRole("heading", { name, exact: true }).element().parentElement!;

it("previews one value on every environment, writes it by keyboard and reports each result", async () => {
  setup();
  await using _screen = await render(content());
  await userEvent.click(layers());
  await userEvent.click(page.getByRole("button", { name: "Apply to all" }).first());

  await expect.element(page.getByRole("heading", { name: "Will change" })).toBeVisible();
  expect(section("New value")).toHaveTextContent("New valueteam/");
  expect(section("Will change")).toHaveTextContent(
    "Will changeBuild serverNow: old/Mac miniNow: Empty",
  );
  expect(section("Will be skipped")).toHaveTextContent(
    "Will be skippedShared boxNo permission to change its settingsAwayNot connected",
  );
  expect(state.save).not.toHaveBeenCalled();

  const apply = page.getByRole("button", { name: "Apply", exact: true });
  (apply.element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(state.toast).toHaveBeenCalledTimes(1));
  expect(state.save.mock.calls.map(([request]) => request)).toEqual([
    { environmentId: "server", input: { patch: { branchNamePrefix: "team/" } } },
    { environmentId: "mini", input: { patch: { branchNamePrefix: "team/" } } },
  ]);
  const { title, description } = state.toast.mock.calls[0]![0];
  expect(title).toBe("Setting saved on some environments");
  expect(description).toContain("Could not save on Mac mini");
  expect(description).toContain("Saved on Build server.");
  expect(description).toContain("Skipped Shared box: No permission to change its settings");
  expect(description).toContain("Skipped Away: Not connected");
  await expect.element(layers()).toHaveFocus();
});

it("does not offer a machine's own folder to the other environments", async () => {
  setup();
  state.environments = [
    environment("laptop", "Laptop", { worktreesDirectory: "/home/a" }),
    environment("server", "Build server", { worktreesDirectory: "/srv/b" }),
  ];
  await using _screen = await render(content(["worktreesDirectory"]));
  await userEvent.click(layers());
  await expect.element(page.getByText("Build server")).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Apply to all" })).not.toBeInTheDocument();
});
