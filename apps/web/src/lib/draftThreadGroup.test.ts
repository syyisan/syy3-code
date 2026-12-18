import type { EnvironmentId, ThreadGroup } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  live: false,
  shells: [] as Array<{ readonly group?: { readonly id: string; readonly name: string } }>,
}));

vi.mock(import("../state/entities"), () => ({
  readEnvironmentShellLive: () => state.live,
  readEnvironmentThreadGroupsEnabled: () => true,
  readThreadShells: () => state.shells as never,
}));

const { draftSendGroup } = await import("./draftThreadGroup");

const environmentId = "laptop" as EnvironmentId;
const release: ThreadGroup = { id: "group-release", name: "Release" };

describe("draftSendGroup", () => {
  beforeEach(() => {
    state.live = false;
    state.shells = [];
  });

  it("sends under the group's current name while it has members", () => {
    state.live = true;
    state.shells = [{ group: { id: release.id, name: "Shipping" } }];
    expect(draftSendGroup(release, environmentId)).toEqual({ id: release.id, name: "Shipping" });
  });

  it("keeps the draft's group while the machine's threads are still loading", () => {
    expect(draftSendGroup(release, environmentId)).toEqual(release);
  });

  it("drops a group that was dissolved while the draft was open", () => {
    state.live = true;
    state.shells = [{}];
    expect(draftSendGroup(release, environmentId)).toBeUndefined();
  });
});
