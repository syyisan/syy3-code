import "~/index.css";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { threadKey } from "@t3tools/client-runtime/state/entities";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

interface World {
  readonly status: string;
  /** Threads the lists hold, by id. */
  readonly listed: Readonly<Record<string, unknown>>;
  readonly hidden: ReadonlySet<string>;
  readonly family: unknown;
  readonly detail: unknown;
}

const h = await vi.hoisted(async () => {
  const { Atom } = await import("effect/reactivity");
  const worldAtom = Atom.make({} as World);
  return {
    worldAtom,
    hiddenThreadKeysAtom: Atom.make((get) => get(worldAtom).hidden),
    familyAtom: Atom.make((get) => get(worldAtom).family),
    unreachableAtom: Atom.make(false),
  };
});

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  Navigate: (() => <p>Redirected home</p>) as never,
}));
vi.mock(import("./ChatView"), () => ({ default: (() => <p>Chat</p>) as never }));
vi.mock(import("./ThreadPopoutHost"), () => ({ PoppedOutThreadState: (() => null) as never }));
vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  useAnyEnvironmentHiding: () => true,
  useQuietThreadShell: ((ref: { threadId: string } | null) => {
    const { listed } = useAtomValue(h.worldAtom);
    return ref === null ? null : (listed[ref.threadId] ?? null);
  }) as never,
}));
vi.mock(import("../state/shell"), async (original) => ({
  ...(await original()),
  useEnvironmentShellStatus: (() => useAtomValue(h.worldAtom).status) as never,
}));
vi.mock(import("../state/presentation"), async (original) => ({
  ...(await original()),
  environmentUnreachableAtom: (() => h.unreachableAtom) as never,
}));
vi.mock(import("../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      hiddenThreadKeysAtom: h.hiddenThreadKeysAtom as never,
    },
    threadFamilies: {
      ...actual.threadFamilies,
      mount: () => () => {},
      familyAtom: (() => h.familyAtom) as never,
    },
    useEnvironmentThread: (() => useAtomValue(h.worldAtom).detail) as never,
  };
});

import { act, fakeTimers, render } from "../../test/render";
import { SidebarProvider } from "./ui/sidebar";
import { ThreadRouteView } from "./ThreadRouteView";

const environmentId = EnvironmentId.make("environment");
const childRef = { environmentId, threadId: ThreadId.make("child") };
const childLineage = {
  rootThreadId: "parent",
  parentThreadId: "parent",
  relationshipToParent: "subagent",
};
const child = { id: "child", lineage: childLineage, deletedAt: null, archivedAt: null };
const parent = {
  id: "parent",
  lineage: { rootThreadId: "parent", parentThreadId: null, relationshipToParent: null },
  deletedAt: null,
};
const hiddenChild = new Set([threadKey(childRef)]);
const PENDING = AsyncResult.initial(true);
const SETTLED = AsyncResult.success({ snapshotSequence: 1, threads: [] });
const NO_DETAIL = { status: "live", data: Option.none(), error: Option.none() };

/** A list saved before the reload holds the subagent, but not its older settled parent. */
const LISTED_WITHOUT_PARENT: World = {
  status: "synchronizing",
  listed: { child },
  hidden: hiddenChild,
  family: PENDING,
  detail: NO_DETAIL,
};
/** The lists leave the finished subagent out too, so its own saved detail names the parent. */
const UNLISTED: World = {
  ...LISTED_WITHOUT_PARENT,
  listed: {},
  hidden: new Set(),
  detail: { ...NO_DETAIL, data: Option.some({ thread: child }) },
};

async function open(initial: World) {
  const registry = AtomRegistry.make({ initialValues: [[h.worldAtom, initial]] });
  let world = initial;
  const screen = await render(
    <RegistryContext value={registry}>
      <SidebarProvider>
        <ThreadRouteView target={{ kind: "server", threadRef: childRef }} />
      </SidebarProvider>
    </RegistryContext>,
  );
  return {
    text: () => screen.container.textContent,
    change: (next: Partial<World>) =>
      act(() => registry.set(h.worldAtom, (world = { ...world, ...next }))),
    [Symbol.asyncDispose]: async () => {
      await screen[Symbol.asyncDispose]();
      registry.dispose();
    },
  };
}

it.each([
  ["listed without its parent", LISTED_WITHOUT_PARENT],
  ["left out of the lists", UNLISTED],
])("keeps a reloaded subagent chat open while its family loads, when it is %s", async (_, from) => {
  await using view = await open(from);
  expect(view.text()).toBe("");
  await view.change({ status: "live" });
  expect(view.text()).toBe("");
  await view.change({ family: SETTLED, listed: { child, parent }, hidden: new Set() });
  expect(view.text()).toBe("Chat");
});

it("leaves a subagent chat whose parent the family shows to be hidden", async () => {
  await using view = await open({ ...LISTED_WITHOUT_PARENT, status: "live" });
  expect(view.text()).toBe("");
  await view.change({ family: SETTLED, listed: { child, parent } });
  expect(view.text()).toBe("Redirected home");
});

it("says the chat could not load when the family never answers, and still takes a late answer", async () => {
  using _timers = fakeTimers();
  await using view = await open({ ...LISTED_WITHOUT_PARENT, status: "live" });
  await act(() => vi.advanceTimersByTimeAsync(5_100));
  expect(view.text()).toContain("Could not load this thread");
  await view.change({ family: SETTLED, listed: { child, parent }, hidden: new Set() });
  expect(view.text()).toBe("Chat");
});
