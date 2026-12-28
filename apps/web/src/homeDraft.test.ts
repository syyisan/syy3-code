import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { AnyRouter } from "@tanstack/react-router";
import { expect, it, vi } from "vite-plus/test";

const environmentId = EnvironmentId.make("primary");
const projectId = ProjectId.make("project");
const project = {
  id: projectId,
  environmentId,
  title: "Project",
  workspaceRoot: "/work/project",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

vi.mock("./state/entities", () => ({
  readProjects: () => [project],
  readVisibleThreadShells: () => [],
  readThreadShell: () => null,
}));
vi.mock("./state/environments", () => ({
  readPrimaryEnvironmentId: () => null,
  readEnvironment: () => null,
}));
vi.mock("./state/presentation", () => ({
  environmentSummaries: { connectedEnvironmentIdsAtom: "connected" },
}));
vi.mock("./rpc/atomRegistry", () => ({ appAtomRegistry: { get: () => [environmentId] } }));
vi.mock("./hooks/useSettings", () => ({
  getClientSettings: () => ({
    sidebarProjectGroupingMode: "repository",
    sidebarProjectGroupingOverrides: {},
  }),
}));

import {
  addPreparingComposerImages,
  cancelPreparingComposerImages,
} from "./components/chat/preparingComposerImages";
import { DraftId, useComposerDraftStore } from "./composerDraftStore";
import { isHomeDraftOpen } from "./homeDraft";

it("does not treat a draft whose image is still loading as the empty home draft", () => {
  const draftId = DraftId.make("home-draft");
  const threadId = ThreadId.make("home-thread");
  using _session = vi
    .spyOn(useComposerDraftStore.getState(), "getDraftSessionByLogicalProjectKey")
    .mockReturnValue({ draftId, threadId, environmentId, projectId, promotedTo: null } as never);
  const router = {
    state: { matches: [{ params: { draftId } }] },
  } as unknown as AnyRouter;
  expect(isHomeDraftOpen(router)).toBe(true);

  const file = new File(["image"], "screenshot.png", { type: "image/png" });
  addPreparingComposerImages(draftId, [{ id: "image", name: file.name, file, hidden: false }]);
  try {
    expect(isHomeDraftOpen(router)).toBe(false);
  } finally {
    cancelPreparingComposerImages(draftId);
  }
});
