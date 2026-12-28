import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { type Atom, AtomRegistry } from "effect/reactivity";
import { Profiler } from "react";
import { expect, it, vi } from "vite-plus/test";

type Answer = Atom.Writable<unknown>;
const state = vi.hoisted(() => ({ atoms: new Map<string, Answer>() }));
vi.mock(import("~/state/pullRequests"), async (original) => {
  const actual = await original();
  const { Atom: EffectAtom } = await import("effect/reactivity");
  const answer = (kind: string) => (target: unknown) => {
    // Query atoms key on JSON order.
    const key = `${kind} ${JSON.stringify(target)}`;
    const atom = state.atoms.get(key) ?? EffectAtom.make<unknown>(null);
    state.atoms.set(key, atom);
    return atom;
  };
  return {
    ...actual,
    pullRequestEnvironment: {
      ...actual.pullRequestEnvironment,
      detail: answer("detail") as never,
      activity: answer("activity") as never,
    },
  };
});

import { act, fakeTimers, render } from "../../../test/render";
import { usePullRequestIntentPrefetch } from "./usePullRequestIntentPrefetch";

const environmentId = EnvironmentId.make("environment");
const row = {
  environmentId,
  projectId: ProjectId.make("project"),
  host: "GitHub.com",
  repository: "owner/repo",
  number: 7,
};

function Rows() {
  const prefetch = usePullRequestIntentPrefetch(() => true);
  return (
    <>
      <button type="button" onClick={() => prefetch(row)}>
        rest
      </button>
      <button type="button" onClick={() => prefetch(null)}>
        leave
      </button>
    </>
  );
}

it("reads the panel's detail and activity once intent rests on a row for 150 ms, without re-rendering for the answers", async () => {
  state.atoms.clear();
  let renders = 0;
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  await using screen = await render(
    <RegistryContext value={registry}>
      <Profiler id="rows" onRender={() => (renders += 1)}>
        <Rows />
      </Profiler>
    </RegistryContext>,
    // A bare hook probe; nothing here navigates.
    { router: false },
  );
  using _timers = fakeTimers({ now: 0 });
  const rest = screen.getByRole("button", { name: "rest" }).element() as HTMLElement;
  const leave = screen.getByRole("button", { name: "leave" }).element() as HTMLElement;
  const mounted = () =>
    [...state.atoms].flatMap(([key, atom]) => (registry.getNodes().has(atom) ? [key] : []));

  await act(() => {
    rest.click();
    leave.click();
  });
  await act(() => vi.advanceTimersByTime(1_000));
  expect(mounted()).toEqual([]);

  await act(() => rest.click());
  await act(() => vi.advanceTimersByTime(149));
  expect(mounted()).toEqual([]);
  await act(() => vi.advanceTimersByTime(1));
  // This is the key order the PRs page panel reads.
  const reference = {
    projectId: row.projectId,
    repository: "owner/repo",
    number: 7,
    host: "github.com",
  };
  expect(mounted()).toEqual([
    `detail ${JSON.stringify({ environmentId, input: { ...reference, allowStale: false } })}`,
    `activity ${JSON.stringify({ environmentId, input: reference })}`,
  ]);

  const settled = renders;
  await act(() => {
    for (const atom of state.atoms.values()) registry.set(atom, "answer");
  });
  expect(renders).toBe(settled);

  await act(() => leave.click());
  await act(() => vi.advanceTimersByTime(1_000));
  expect(mounted()).toEqual([]);
});
