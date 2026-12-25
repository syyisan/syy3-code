import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { AgentElapsed } from "./AgentElapsed";

it.each([
  ["2026-01-01T00:59:59.000Z", "59m"],
  ["2026-01-01T01:35:20.000Z", "1h 35m"],
  ["2026-01-01T12:35:20.000Z", "12h"],
])("shows a compact time that ended at %s as %s", async (completedAt, expected) => {
  await using screen = await render(
    <AgentElapsed
      agent={{ status: "completed", startedAt: "2026-01-01T00:00:00.000Z", completedAt }}
      compact
    />,
  );
  await expect.element(screen.getByText(expected, { exact: true })).toBeVisible();
});
