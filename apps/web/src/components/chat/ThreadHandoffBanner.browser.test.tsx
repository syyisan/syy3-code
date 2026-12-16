import { RegistryContext } from "@effect/atom-react";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { useThreadHandoffBannerItem } from "./ThreadHandoffBanner";

const environmentId = EnvironmentId.make("laptop");

// Linked environments are off on this machine, and the user may still cancel a move.
vi.mock(import("~/state/threadHandoff"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const off = Atom.make(false);
  const allowed = Atom.make(true);
  return {
    ...actual,
    canMoveThreadsAtom: (() => off) as never,
    threadHandoffEnvironment: {
      ...actual.threadHandoffEnvironment,
      start: { ...actual.threadHandoffEnvironment.start, permissionAtom: () => off },
      cancel: { ...actual.threadHandoffEnvironment.cancel, permissionAtom: () => allowed },
    },
  };
});

function Banner() {
  const item = useThreadHandoffBannerItem({
    environmentId,
    id: ThreadId.make("thread-moving"),
    handoff: {
      state: "departing",
      handoffId: "handoff-1",
      environmentId: EnvironmentId.make("box"),
      label: "Box",
      confirmingImport: true,
    },
  });
  return <div>{item?.actions}</div>;
}

describe("ThreadHandoffBanner", () => {
  it("lets the user keep a thread here while linked environments are off", async () => {
    const registry = AtomRegistry.make();
    using _registry = { [Symbol.dispose]: () => registry.dispose() };
    await using screen = await render(
      <RegistryContext.Provider value={registry}>
        <Banner />
      </RegistryContext.Provider>,
    );

    await expect.element(screen.getByRole("button", { name: "Keep it here" })).toBeEnabled();
  });
});
