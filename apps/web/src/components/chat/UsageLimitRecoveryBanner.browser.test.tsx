import { RunId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { ComposerBannerStack } from "./ComposerBannerStack";
import { usageLimitRecoveryBannerItem } from "./UsageLimitRecoveryBanner";

const runId = RunId.make("refused-run");
const stoppedAt = new Date("2026-10-20T12:00:00.000Z");
// The server's retry time for a refused continuation, which has already passed.
const retryAt = new Date(stoppedAt.getTime() + 2 * 60_000);

it("shows a refused resume that is waiting for its next retry, with the way to cancel it", async () => {
  using _now = vi.spyOn(Date, "now").mockReturnValue(stoppedAt.getTime() + 3 * 60_000);
  await using screen = await render(
    <ComposerBannerStack
      items={[
        usageLimitRecoveryBannerItem({
          runId,
          errorCode: null,
          resetAt: retryAt.toISOString(),
          isRetry: true,
          stoppedAt: stoppedAt.toISOString(),
          settled: false,
          requestPending: false,
          snoozedUntil: null,
          recovery: { runId, resetAt: retryAt.toISOString(), autoResume: true },
          timestampFormat: "24-hour",
          onChange: async () => {},
        }),
      ]}
    />,
  );

  await expect.element(screen.getByText("Waiting to retry")).toBeVisible();
  await expect.element(screen.getByText("Cancel auto-resume")).toBeVisible();
});
