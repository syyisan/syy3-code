import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { AnchoredToastProvider } from "../ui/toast";
import { CommandOutputNotice } from "./CommandOutputPanel";

it("marks truncated command output and copies the path of the full log", async () => {
  await using screen = await render(
    <AnchoredToastProvider timeout={0}>
      <SharedTooltipProvider>
        <CommandOutputNotice path="/logs/build.txt" />
      </SharedTooltipProvider>
    </AnchoredToastProvider>,
  );
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);

  await expect.element(screen.getByText("Output truncated", { exact: false })).toBeVisible();
  await screen.getByRole("button", { name: "Copy log path" }).click();

  await vi.waitFor(() => expect(write).toHaveBeenCalledWith("/logs/build.txt"));
  await expect.element(screen.getByRole("button", { name: "Copied" })).toBeVisible();
});

it("marks truncated command output without a copy button when the log path is unavailable", async () => {
  await using screen = await render(<CommandOutputNotice path={null} />, { router: false });
  await expect.element(screen.getByText("Output truncated")).toBeVisible();
  await expect.element(screen.getByRole("button")).not.toBeInTheDocument();
});
