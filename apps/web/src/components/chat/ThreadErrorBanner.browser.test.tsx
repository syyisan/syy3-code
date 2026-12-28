import { worktreePlaceTakenMessage } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { render } from "../../../test/render";
import { ThreadErrorBanner } from "./ThreadErrorBanner";

it("says how to clear a worktree's place only when files stand in it", async () => {
  await using screen = await render(
    <ThreadErrorBanner error={worktreePlaceTakenMessage("/worktrees/feature")} />,
  );
  const hint = screen.getByText("Move the files there to another location", { exact: false });
  await expect.element(hint).toBeVisible();

  await screen.rerender(<ThreadErrorBanner error="Turn failed" />);
  await expect.element(screen.getByText("Turn failed")).toBeVisible();
  await expect.element(hint).not.toBeInTheDocument();
});
