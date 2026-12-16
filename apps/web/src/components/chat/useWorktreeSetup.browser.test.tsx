import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ThreadId,
  type ScopedThreadRef,
  type WorktreeSetupSnapshot,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import * as Stream from "effect/Stream";
import { expect, it, vi } from "vite-plus/test";
import { act, render } from "../../../test/render";

const { worktreeSetup } = vi.hoisted(() => ({ worktreeSetup: vi.fn() }));
vi.mock("../../state/vcs", async (importActual) => {
  const actual = await importActual<typeof import("../../state/vcs")>();
  return { ...actual, vcsEnvironment: { ...actual.vcsEnvironment, worktreeSetup } };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));

import { useWorktreeSetup } from "./useWorktreeSetup";

it("clears held running setup when the open subscription emits null", async () => {
  const environmentId = EnvironmentId.make("setup-environment");
  const threadId = ThreadId.make("setup-thread");
  const routeThreadRef: ScopedThreadRef = { environmentId, threadId };
  const running: WorktreeSetupSnapshot = {
    threadId,
    sequence: 1,
    phase: "running",
    startedAt: "2026-09-17T00:00:00.000Z",
    endedAt: null,
    branch: "feature",
    baseRef: "main",
    worktreePath: null,
    setupScript: null,
    stages: [],
    error: null,
  };
  const cleared = Promise.withResolvers<null>();
  // Like the real subscription, this never closes, so the result stays `waiting`.
  const atom = Atom.make(
    Stream.concat(
      Stream.make(running),
      Stream.concat(Stream.fromEffect(Effect.promise(() => cleared.promise)), Stream.never),
    ),
  );
  worktreeSetup.mockReset().mockReturnValue(atom);
  const registry = AtomRegistry.make();

  function Probe() {
    const { worktreeSetup: snapshot } = useWorktreeSetup({
      routeThreadRef,
      ownerKey: "setup-owner",
      activeThread: { id: threadId, worktreePath: "/workspace/feature" },
      threadRef: routeThreadRef,
      serverProjection: null,
      activityRun: null,
      localPreparing: false,
      sendQueuesBehindSetup: false,
      followUpSent: false,
    });
    return <div data-testid="phase">{snapshot?.phase ?? "absent"}</div>;
  }

  // The hook probe does not navigate.
  await using screen = await render(
    <RegistryContext.Provider value={registry}>
      <Probe />
    </RegistryContext.Provider>,
    { router: false },
  );
  await expect.element(screen.getByTestId("phase")).toHaveTextContent("running");

  await act(async () => {
    cleared.resolve(null);
  });
  expect(registry.get(atom)).toMatchObject({ _tag: "Success", value: null, waiting: true });
  await expect.element(screen.getByTestId("phase")).toHaveTextContent("absent");
  registry.dispose();
});
