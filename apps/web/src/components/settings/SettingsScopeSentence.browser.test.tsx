import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { selectProjectGroupingSettings } from "@t3tools/client-runtime/state/project-grouping";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import appCss from "../../index.css?inline";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import type { SettingsScopeSearch } from "./settingsScope";

const state = vi.hoisted(() => ({
  search: {} as SettingsScopeSearch,
  groups: [] as ReadonlyArray<unknown>,
  environments: [] as ReadonlyArray<unknown>,
  selectScope: vi.fn(),
  setPinned: vi.fn(),
}));
vi.mock("./SettingsScopeContext", () => ({
  useOptionalSettingsScope: () => ({
    search: state.search,
    scope: { kind: "all" },
    singleEnvironment: false,
    groups: state.groups,
    selectScope: state.selectScope,
  }),
}));
vi.mock("./useRenderedSettingsPathname", () => ({
  useRenderedSettingsPathname: () => "/settings/projects",
}));
vi.mock("../../state/environments", async (original) => ({
  ...(await original<typeof import("../../state/environments")>()),
  useEnvironments: () => ({ environments: state.environments }),
}));
vi.mock("../../hooks/useEnvironmentPin", async (original) => ({
  ...(await original<typeof import("../../hooks/useEnvironmentPin")>()),
  useSetEnvironmentPinned: () => state.setPinned,
}));
vi.mock("../ProjectFavicon", () => ({ ProjectFavicon: () => null }));

import { SettingsScopeSentence } from "./SettingsScopeSentence";

it("opens a long project list at the selected project and picks a searched one", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  const groups = buildSidebarProjectSnapshots({
    projects: Array.from({ length: 80 }, (_, index) => {
      const id = `project-${String(index).padStart(2, "0")}`;
      return {
        id: ProjectId.make(id),
        environmentId: EnvironmentId.make("local"),
        title: id === "project-07" ? "Résumé" : id,
        workspaceRoot: `/projects/${id}`,
        repositoryIdentity: null,
        defaultModelSelection: null,
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
        scripts: [],
      };
    }),
    settings: selectProjectGroupingSettings(DEFAULT_CLIENT_SETTINGS),
    primaryEnvironmentId: null,
    resolveEnvironmentLabel: () => null,
  });
  const byRoot = (id: string) =>
    groups.find((group) => group.workspaceRoot === `/projects/${id}`)!.projectKey;
  state.groups = groups;
  state.search = { project: byRoot("project-60") };
  await using _screen = await render(<SettingsScopeSentence />, { router: false });

  await userEvent.click(page.getByRole("combobox", { name: "Project scope: project-60" }));
  await expect.element(page.getByRole("option", { name: "project-60" })).toBeInViewport();
  expect(page.getByRole("option").elements().length).toBeLessThan(40);

  await userEvent.type(page.getByRole("combobox", { name: "Search projects" }), "resume");
  await expect.element(page.getByRole("option", { name: "Résumé" })).toBeVisible();
  await expect.element(page.getByRole("option", { name: "project-60" })).not.toBeInTheDocument();
  await userEvent.keyboard("{Enter}");
  expect(state.selectScope).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ project: byRoot("project-07") }),
  );
  await expect.element(page.getByRole("option").first()).not.toBeInTheDocument();
});

it("pins an environment from the searchable list without choosing it", async () => {
  state.selectScope.mockClear();
  state.groups = [];
  state.search = {};
  state.environments = Array.from({ length: 8 }, (_, index) => ({
    environmentId: EnvironmentId.make(`env-${index}`),
    label: `Machine ${index}`,
    displayUrl: `http://machine-${index}:3773`,
    relayManaged: false,
    pinned: index === 0,
    entry: { target: { _tag: "PrimaryConnectionTarget" }, enabled: true },
    connection: { phase: "connected", error: null },
    serverConfig: null,
  }));
  await using _screen = await render(<SettingsScopeSentence />, { router: false });

  await userEvent.click(page.getByRole("combobox", { name: /^Environment scope/ }));
  const row = page.getByRole("option", { name: /Machine 3/ });
  await expect.element(row).toBeVisible();
  await userEvent.hover(row);
  await userEvent.click(row.getByTitle(/^Pin Machine 3/));
  expect(state.setPinned).toHaveBeenLastCalledWith("env-3", true);
  await userEvent.click(page.getByTitle(/^Unpin Machine 0/));
  expect(state.setPinned).toHaveBeenLastCalledWith("env-0", false);

  expect(state.selectScope).not.toHaveBeenCalled();
  await expect.element(row).toBeVisible();
});

it("keeps both scope menus readable inside a narrow settings page", async () => {
  using stack = new DisposableStack();
  const style = document.createElement("style");
  style.textContent = appCss;
  document.head.append(style);
  stack.defer(() => style.remove());
  state.groups = [];
  state.search = {};
  state.environments = [];
  const container = document.createElement("div");
  container.style.width = "200px";
  document.body.append(container);
  await using screen = await render(<SettingsScopeSentence />, { container, router: false });

  const right = container.getBoundingClientRect().right;
  for (const name of [/^Project scope/, /^Environment scope/]) {
    const menu = screen.getByLabelText(name);
    await expect.element(menu).toBeVisible();
    const label = menu.element().querySelector("span.truncate")!;
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
    expect(menu.element().getBoundingClientRect().right).toBeLessThanOrEqual(right);
  }
});
