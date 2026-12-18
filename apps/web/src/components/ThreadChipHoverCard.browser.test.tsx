import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, type ServerProvider } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { Profiler } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";

const environmentId = EnvironmentId.make("studio");
const state = vi.hoisted(() => ({
  providersAtom: null as never as Atom.Writable<ReadonlyArray<ServerProvider> | null>,
}));

vi.mock("../hooks/useSupportsMultiplePullRequests", () => ({
  useSupportsMultiplePullRequests: () => false,
}));
vi.mock("./ThreadHoverCard", () => ({
  ThreadHoverCard: (props: { children: React.ReactNode }) => <div>{props.children}</div>,
}));
vi.mock("../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../state/server")>();
  const { Atom } = await import("effect/reactivity");
  const { Option } = await import("effect");
  const { reuseProvidersIgnoringCheckedAt } = await import("../state/serverProviders.logic");
  state.providersAtom = Atom.make<ReadonlyArray<ServerProvider> | null>(
    null,
  ) as typeof state.providersAtom;
  const derived = Atom.make((get): ReadonlyArray<ServerProvider> =>
    reuseProvidersIgnoringCheckedAt(
      Option.getOrNull(get.self<ReadonlyArray<ServerProvider>>()),
      get(state.providersAtom) ?? actual.EMPTY_SERVER_PROVIDERS,
    ),
  );
  return { ...actual, providersIgnoringCheckedAtAtom: () => derived };
});

import { ThreadChipHoverCard } from "./ThreadChipHoverCard";

// Nested values keep their identity across pushes, as the config projection guarantees.
const models = {
  Alpha: [{ slug: "gpt", name: "Alpha", shortName: "Alpha" }],
  Beta: [{ slug: "gpt", name: "Beta", shortName: "Beta" }],
};
const provider = (checkedAt: string, modelName: keyof typeof models) =>
  ({
    instanceId: "codex",
    driver: "codex",
    checkedAt,
    models: models[modelName],
  }) as unknown as ServerProvider;

const shell = {
  environmentId,
  branch: null,
  pullRequests: [],
  runtime: null,
  modelSelection: { instanceId: "codex", model: "gpt" },
} as unknown as EnvironmentThreadShell;

describe("ThreadChipHoverCard", () => {
  it("skips renders when only provider check times change", async () => {
    let commits = 0;
    await using screen = await render(
      <AppAtomRegistryProvider>
        <Profiler id="chip" onRender={() => commits++}>
          <ThreadChipHoverCard title="t" project={null} shell={shell} unreadable={false} />
        </Profiler>
      </AppAtomRegistryProvider>,
    );
    await act(async () => {
      appAtomRegistry.set(state.providersAtom, [provider("2026-01-01T00:00:00Z", "Alpha")]);
    });
    expect(screen.container.textContent).toContain("Alpha");
    const before = commits;

    await act(async () => {
      appAtomRegistry.set(state.providersAtom, [provider("2026-01-01T00:00:30Z", "Alpha")]);
    });
    expect(commits).toBe(before);

    await act(async () => {
      appAtomRegistry.set(state.providersAtom, [provider("2026-01-01T00:01:00Z", "Beta")]);
    });
    expect(commits).toBeGreaterThan(before);
  });
});
