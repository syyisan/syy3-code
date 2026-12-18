import type { EnvironmentId, ThreadGroup } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  shells: [] as Array<{ readonly group?: { readonly id: string; readonly name: string } }>,
}));

vi.mock(import("../composerDraftStore"), () => ({ useComposerDraftStore: {} as never }));
vi.mock(import("../state/entities"), () => ({
  readEnvironmentThreadGroupsEnabled: () => true,
  readThreadShells: () => state.shells as never,
}));

const { draftSendGroup } = await import("./draftThreadGroup");

const environmentId = "laptop" as EnvironmentId;
const release: ThreadGroup = { id: "group-release", name: "Release" };

describe("draftSendGroup", () => {
  beforeEach(() => {
    state.shells = [];
  });

  it("sends under the group's current name while it has members", () => {
    state.shells = [{ group: { id: release.id, name: "Shipping" } }];
    expect(draftSendGroup(release, environmentId)).toEqual({ id: release.id, name: "Shipping" });
  });

  // Its members may sit in an unloaded page of settled threads or on a machine still loading.
  it("keeps the draft's group when no loaded thread holds it", () => {
    state.shells = [{}];
    expect(draftSendGroup(release, environmentId)).toEqual(release);
  });
});
