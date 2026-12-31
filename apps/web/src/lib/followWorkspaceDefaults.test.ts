import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  type ServerSettings,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { startFollowingWorkspaceDefaults } from "./followWorkspaceDefaults";

const destinationWorkspace = vi.hoisted(() => ({
  read: null as Promise<{ envMode?: "local" | "worktree" }> | null,
}));
vi.mock("./retargetDraftWorkspace", () => ({
  retargetDraftWorkspace: () => destinationWorkspace.read ?? Promise.resolve({}),
}));

const environmentId = EnvironmentId.make("environment-local");

it("moves only drafts without their own workspace onto a changed default", async () => {
  const subscribe = vi.spyOn(appAtomRegistry, "subscribe");
  const stopFollowing = startFollowingWorkspaceDefaults();
  const publish = subscribe.mock.lastCall![1] as (environments: unknown) => void;
  subscribe.mockRestore();
  stopFollowing();
  const store = useComposerDraftStore.getState();
  const open = (
    name: string,
    projectRef = scopeProjectRef(environmentId, ProjectId.make(name)),
  ) => {
    const id = DraftId.make(name);
    store.setLogicalProjectDraftThreadId(name, projectRef, id, { envMode: "local" });
    return id;
  };
  const untouched = open("untouched");
  const picked = open("picked");
  store.setDraftThreadContext(picked, { workspaceExplicit: true });
  const pullRequest = open("pull-request");
  store.setDraftThreadContext(pullRequest, {
    checkoutPullRequest: { url: "https://github.com/acme/app/pull/1", branch: "fix" },
  });
  const ownSetting = open("own-setting");
  const otherMachine = open(
    "other-machine",
    scopeProjectRef(EnvironmentId.make("environment-remote"), ProjectId.make("added")),
  );
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    defaultThreadEnvMode: "local",
    projectSettingsOverrides: {
      [ProjectId.make("own-setting")]: { defaultThreadEnvMode: "local" },
    },
  };
  const environments = (localSettings: ServerSettings) =>
    new Map([
      [environmentId, { serverConfig: { settings: localSettings } }],
      [EnvironmentId.make("environment-remote"), { serverConfig: { settings } }],
    ]);
  destinationWorkspace.read = Promise.resolve({ envMode: "worktree" });

  publish(environments(settings));
  expect(readPendingWorkspaceDefault(untouched)).toBeNull();
  publish(environments({ ...settings, defaultThreadEnvMode: "worktree" }));
  await readPendingWorkspaceDefault(untouched);

  const envModes = [untouched, picked, pullRequest, ownSetting, otherMachine].map(
    (id) => store.getDraftSession(id)?.envMode,
  );
  expect(envModes).toEqual(["worktree", "local", "local", "local", "local"]);

  publish(environments({ ...settings, defaultThreadEnvMode: null }));
  const sentIn = readPendingWorkspaceDefault(untouched)?.then(
    () => store.getDraftSession(untouched)?.envMode,
  );
  const newest = Promise.withResolvers<{ envMode?: "local" | "worktree" }>();
  destinationWorkspace.read = newest.promise;
  publish(environments(settings));
  vi.useFakeTimers();
  await vi.advanceTimersByTimeAsync(0);
  vi.useRealTimers();
  newest.resolve({ envMode: "local" });
  expect(await sentIn).toBe("local");
});
