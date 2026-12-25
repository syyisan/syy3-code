import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  RunId,
  ThreadId,
  type OrchestrationV2Checkpoint,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { useMissingDiffBannerItem } from "./useMissingDiffBanner";

const failedTurn = (ordinal: number): OrchestrationV2Checkpoint => ({
  id: CheckpointId.make(`checkpoint-${ordinal}`),
  threadId: ThreadId.make("thread"),
  scopeId: CheckpointScopeId.make("scope"),
  runId: RunId.make(`run-${ordinal}`),
  nodeId: NodeId.make(`node-${ordinal}`),
  parentCheckpointId: null,
  ordinalWithinScope: ordinal,
  appRunOrdinal: ordinal,
  ref: CheckpointRef.make(`ref-${ordinal}`),
  status: "error",
  files: [],
  capturedAt: DateTime.makeUnsafe("2026-10-26T00:00:00.000Z"),
});

function Banner(props: {
  folderWithoutGit?: string;
  threadKey: string;
  checkpoints?: ReadonlyArray<OrchestrationV2Checkpoint>;
}) {
  const item = useMissingDiffBannerItem({
    folderWithoutGit: props.folderWithoutGit ?? null,
    environmentId: "laptop",
    threadKey: props.threadKey,
    checkpoints: props.checkpoints ?? [],
    checkpointScopes: [],
  });
  return <ComposerBannerStack items={item === null ? [] : [item]} />;
}

const dismissButton = { name: "Dismiss notice about missing diffs" };

it("says once per folder that a folder without Git has no diffs", async () => {
  await using screen = await render(<Banner folderWithoutGit="/notes" threadKey="a" />);
  await expect.element(screen.getByText("No diffs in this folder")).toBeVisible();
  await screen.getByRole("button", dismissButton).click();
  await expect.element(screen.getByText("No diffs in this folder")).not.toBeInTheDocument();

  await screen.rerender(<Banner folderWithoutGit="/notes" threadKey="b" />);
  await expect.element(screen.getByText("No diffs in this folder")).not.toBeInTheDocument();
  await screen.rerender(<Banner folderWithoutGit="/other" threadKey="b" />);
  await expect.element(screen.getByText("No diffs in this folder")).toBeVisible();
});

it("does not repeat a dismissed notice when the next turn is not recorded either", async () => {
  await using screen = await render(
    <Banner threadKey="unrecorded" checkpoints={[failedTurn(1)]} />,
  );
  await expect.element(screen.getByText("The last turn has no diff")).toBeVisible();
  await screen.getByRole("button", dismissButton).click();
  await screen.rerender(
    <Banner threadKey="unrecorded" checkpoints={[failedTurn(1), failedTurn(2)]} />,
  );
  await expect.element(screen.getByText("The last turn has no diff")).not.toBeInTheDocument();
});
