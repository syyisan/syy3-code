import { RunId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { ThreadDetailsTasks } from "./ThreadDetailsTasks";

it("scrolls a long expanded list by itself, without lengthening the panel around it", async () => {
  const steps = Array.from({ length: 60 }, (_, index) => ({
    id: `step-${index}`,
    text: `Step ${index}`,
    status: "pending" as const,
  }));
  await using screen = await render(
    <div data-testid="panel" className="relative h-72 overflow-y-auto">
      <ThreadDetailsTasks plan={{ runId: RunId.make("run"), steps } as never} compact={false} />
    </div>,
  );
  await screen.getByRole("button", { name: "Expand tasks, 0 of 60 completed" }).click();
  await expect.element(screen.getByText("Step 59", { exact: false })).toBeInTheDocument();

  const list = screen.container.querySelector("[data-thread-details-task-list]")!;
  expect(list.scrollHeight).toBeGreaterThan(list.clientHeight);
  const panel = screen.getByTestId("panel").element();
  expect(panel.scrollHeight).toBe(panel.clientHeight);
});
