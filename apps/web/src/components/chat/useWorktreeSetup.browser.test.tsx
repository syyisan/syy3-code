import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  RunId,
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
const { retryableRunIds } = vi.hoisted(() => ({ retryableRunIds: vi.fn(() => "") }));
vi.mock("../../state/vcs", async (importActual) => {
  const actual = await importActual<typeof import("../../state/vcs")>();
  return { ...actual, vcsEnvironment: { ...actual.vcsEnvironment, worktreeSetup } };
});
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock(import("./threadSelections"), async (importActual) => ({
  ...(await importActual()),
  selectRetryableWorkspacePreparationRunIds: retryableRunIds,
}));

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
      threadDetailRef: null,
      runs: [],
      activityRun: null,
      localPreparing: false,
      sendQueuesBehindSetup: false,
      userMessages: [],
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

it.each(["done", "failed"] as const)(
  "opens a %s setup from the cached subscription and keeps it after it drops",
  async (phase) => {
    const environmentId = EnvironmentId.make("setup-environment");
    const firstRef: ScopedThreadRef = { environmentId, threadId: ThreadId.make("setup-first") };
    const secondRef: ScopedThreadRef = { environmentId, threadId: ThreadId.make("setup-second") };
    const finished: WorktreeSetupSnapshot = {
      threadId: secondRef.threadId,
      sequence: 1,
      phase,
      startedAt: "2026-09-17T00:00:00.000Z",
      endedAt: "2026-09-17T00:00:05.000Z",
      branch: "feature",
      baseRef: "main",
      worktreePath: "/workspace/second",
      setupScript: null,
      stages: [],
      error: null,
    };
    const dropped = Promise.withResolvers<null>();
    const firstAtom = Atom.make(Stream.concat(Stream.make(null), Stream.never));
    const secondAtom = Atom.make(
      Stream.concat(
        Stream.make(finished),
        Stream.concat(Stream.fromEffect(Effect.promise(() => dropped.promise)), Stream.never),
      ),
    );
    worktreeSetup
      .mockReset()
      .mockImplementation(({ input }: { input: { threadId: ThreadId } }) =>
        input.threadId === secondRef.threadId ? secondAtom : firstAtom,
      );
    const registry = AtomRegistry.make();
    const release = registry.mount(secondAtom);
    if (phase === "failed") {
      retryableRunIds.mockReturnValue(RunId.make("retryable-checkout"));
    }
    using _restore = {
      [Symbol.dispose]: () => {
        retryableRunIds.mockReturnValue("");
      },
    };

    function Probe({ threadRef }: { threadRef: ScopedThreadRef }) {
      const { worktreeSetup: snapshot } = useWorktreeSetup({
        routeThreadRef: threadRef,
        ownerKey: threadRef.threadId,
        activeThread: {
          id: threadRef.threadId,
          worktreePath: phase === "failed" ? null : "/workspace/second",
        },
        threadRef,
        threadDetailRef: null,
        runs: [],
        activityRun: null,
        localPreparing: false,
        sendQueuesBehindSetup: false,
        userMessages: [],
      });
      return <div data-testid="phase">{snapshot?.phase ?? "absent"}</div>;
    }
    const probe = (threadRef: ScopedThreadRef) => (
      <RegistryContext.Provider value={registry}>
        <Probe threadRef={threadRef} />
      </RegistryContext.Provider>
    );

    await using screen = await render(probe(firstRef), { router: false });
    await expect.element(screen.getByTestId("phase")).toHaveTextContent("absent");
    await screen.rerender(probe(secondRef));
    expect(screen.getByTestId("phase").element()).toHaveTextContent(phase);

    // The server drops a finished setup after a while; the card must outlive that.
    await act(async () => {
      dropped.resolve(null);
    });
    expect(registry.get(secondAtom)).toMatchObject({ _tag: "Success", value: null });
    await expect.element(screen.getByTestId("phase")).toHaveTextContent(phase);
    release();
    registry.dispose();
  },
);
