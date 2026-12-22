import { ThreadId, type WorktreeSetupSnapshot } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";
import { WorktreeSetupCard } from "./WorktreeSetupCard";

const NOW = new Date("2026-10-26T12:00:10.000Z");

function snapshot(overrides: Partial<WorktreeSetupSnapshot>): WorktreeSetupSnapshot {
  return {
    threadId: ThreadId.make("thread-1"),
    phase: "running",
    startedAt: "2026-10-26T12:00:00.000Z",
    endedAt: null,
    branch: "t3/feature",
    baseRef: "main",
    worktreePath: "/repo/.t3/worktrees/feature",
    setupScript: null,
    stages: [
      {
        id: "fetch",
        status: "done",
        startedAt: "2026-10-26T12:00:00.000Z",
        endedAt: "2026-10-26T12:00:03.000Z",
        percent: null,
        detail: null,
        tail: [],
      },
      {
        id: "checkout",
        status: "running",
        startedAt: "2026-10-26T12:00:03.000Z",
        endedAt: null,
        percent: null,
        detail: null,
        tail: [],
      },
    ],
    error: null,
    sequence: 1,
    ...overrides,
  };
}

const card = (value: WorktreeSetupSnapshot) => (
  <WorktreeSetupCard snapshot={value} onCancel={null} onWorkLocally={null} onOpenTerminal={null} />
);

it("ticks the running stage while finished stages keep their duration", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(NOW);
  await using screen = await render(card(snapshot({})));
  // Assert synchronously: expect.element polls on timers these tests fake.
  const section = screen.getByRole("region", { name: "Worktree setup" });

  expect(section.element().textContent).toContain("Fetch base branch3s");
  expect(section.element().textContent).toContain("Check out files7.0s");

  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000);
  });
  expect(section.element().textContent).toContain("Fetch base branch3s");
  expect(section.element().textContent).toContain("Check out files12s");
});

it("stops a stage interrupted by the setup ending at the setup's end", async () => {
  using _timers = fakeTimers();
  vi.setSystemTime(NOW);
  const failed = snapshot({ phase: "failed", endedAt: "2026-10-26T12:00:05.000Z" });
  await using screen = await render(card(failed));
  const section = screen.getByRole("region", { name: "Worktree setup" });

  expect(section.element().textContent).toContain("Check out files2s");
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5_000);
  });
  expect(section.element().textContent).toContain("Check out files2s");
});

it("shows a failed setup script's exit status and output in the collapsed card's details", async () => {
  const failedScript = snapshot({
    phase: "done",
    endedAt: "2026-10-26T12:00:05.000Z",
    setupScript: { name: "Setup", command: "pnpm install", terminalId: "setup" },
    stages: [
      {
        id: "setup-script",
        status: "failed",
        startedAt: "2026-10-26T12:00:03.000Z",
        endedAt: "2026-10-26T12:00:05.000Z",
        percent: null,
        detail: "exit 7",
        tail: ["ERR_PNPM_NO_LOCKFILE"],
      },
    ],
  });
  await using screen = await render(
    <WorktreeSetupCard
      snapshot={failedScript}
      onCancel={null}
      onWorkLocally={null}
      onOpenTerminal={null}
      embedded
    />,
  );
  const section = screen.getByRole("region", { name: "Worktree setup" });
  expect(section.element().textContent).not.toContain("ERR_PNPM_NO_LOCKFILE");
  await screen.getByRole("button", { name: "Details" }).click();
  await expect.element(screen.getByText("exit 7")).toBeVisible();
  await expect.element(screen.getByText("ERR_PNPM_NO_LOCKFILE")).toBeVisible();
});
