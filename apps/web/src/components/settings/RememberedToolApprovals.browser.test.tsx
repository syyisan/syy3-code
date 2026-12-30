import {
  type CodexMcpToolApproval,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";

const environmentId = EnvironmentId.make("approval-settings");
const state = vi.hoisted(() => ({
  canWrite: true,
  settings: null as unknown,
  updateSettings: vi.fn(),
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => state.canWrite,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [{ environmentId, id: "first", title: "First project" }] as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom: () => Atom.make(() => state.settings),
    } as never,
  };
});
vi.mock(import("../../state/use-atom-command"), () => ({
  useAtomCommand: (() => state.updateSettings) as never,
}));

import { RememberedToolApprovals } from "./RememberedToolApprovals";

const first = {
  projectId: ProjectId.make("first"),
  instanceId: ProviderInstanceId.make("codex"),
  server: "t3-code-direct",
  tool: "delegate_task",
} as const;
const renamed = { ...first, tool: "notify_user" };
const second = { ...first, projectId: ProjectId.make("second") };

function renderApprovals(
  projectIds: readonly ProjectId[],
  canWrite = true,
  approvals: readonly CodexMcpToolApproval[] = [first, second],
) {
  state.canWrite = canWrite;
  state.updateSettings.mockReset();
  state.settings = { ...DEFAULT_SERVER_SETTINGS, codexMcpToolApprovals: approvals };
  return render(<RememberedToolApprovals environmentId={environmentId} projectIds={projectIds} />, {
    router: false,
  });
}

it("revokes one approval, or every approval shown", async () => {
  await using screen = await renderApprovals([]);
  await screen.getByRole("button", { name: /2 always allowed/ }).click();
  await screen
    .getByRole("button", { name: "Revoke approval for delegate_task · First project · Codex" })
    .click();
  await screen.getByRole("button", { name: "Reset all" }).click();
  expect(state.updateSettings.mock.calls.map(([call]) => call)).toEqual([
    { environmentId, input: { patch: { revokeCodexMcpToolApprovals: [first] } } },
    { environmentId, input: { patch: { revokeCodexMcpToolApprovals: [first, second] } } },
  ]);
});

it("resets only the approvals of the project in view", async () => {
  await using screen = await renderApprovals([second.projectId]);
  await screen.getByRole("button", { name: /1 always allowed/ }).click();
  await screen.getByRole("button", { name: "Reset all" }).click();
  expect(state.updateSettings).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { patch: { revokeCodexMcpToolApprovals: [second] } },
  });
});

it("shows the approvals but revokes none without permission to change settings", async () => {
  await using screen = await renderApprovals([], false);
  await screen.getByRole("button", { name: /2 always allowed/ }).click();
  await expect.element(screen.getByRole("button", { name: "Reset all" })).toBeDisabled();
});

it("shows an approval saved before the tool's rename under its name now", async () => {
  await using screen = await renderApprovals([], true, [renamed]);
  await screen.getByRole("button", { name: /1 always allowed/ }).click();
  await screen
    .getByRole("button", {
      name: "Revoke approval for syy3_notify_user · First project · Codex",
    })
    .click();
  expect(state.updateSettings).toHaveBeenCalledExactlyOnceWith({
    environmentId,
    input: { patch: { revokeCodexMcpToolApprovals: [renamed] } },
  });
});
