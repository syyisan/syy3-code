import {
  AuthDiagnosticsReadScope,
  EnvironmentId,
  USAGE_CONTRACT_VERSION,
  UsageDay,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../test/render";
import type { UsageView } from "./usage";

const mocks = vi.hoisted(() => ({
  presentationsAtom: undefined as unknown,
  usageAtom: undefined as unknown,
  filterAtom: undefined as unknown,
  sessionAtom: undefined as unknown,
}));

vi.mock("./presentation", () => ({
  environmentPresentations: {
    get presentationsAtom() {
      return mocks.presentationsAtom;
    },
  },
}));
vi.mock("./server", () => ({
  serverEnvironment: {
    usageSummary: () => mocks.usageAtom,
    usageModelFilterAtom: () => mocks.filterAtom,
  },
}));
vi.mock("./session", () => ({
  environmentSession: { sessionStateAtom: () => mocks.sessionAtom },
  readEnvironmentScope: () => true,
}));

import { useUsage } from "./usage";

const environmentId = EnvironmentId.make("environment:usage");
const savedSummary = {
  contractVersion: USAGE_CONTRACT_VERSION,
  buckets: [],
  sources: [],
} as unknown as UsageSummary;

it.each<[EnvironmentConnectionPhase, string | null]>([
  ["connected", null],
  ["connecting", null],
  ["reconnecting", null],
  ["available", "This environment is not connected."],
  ["offline", "This environment is not connected."],
  ["error", "This environment is not connected."],
  ["unsupported", "This environment is not connected."],
])("keeps saved usage while %s and reports %s", async (phase, error) => {
  mocks.presentationsAtom = Atom.make(
    new Map([
      [
        environmentId,
        { connection: { phase }, entry: { target: { label: "Harbor" }, pinned: false } },
      ],
    ]),
  );
  mocks.usageAtom = Atom.make(AsyncResult.success(savedSummary));
  mocks.filterAtom = Atom.make(undefined);
  mocks.sessionAtom = Atom.make(
    AsyncResult.success({ authenticated: true, scopes: [AuthDiagnosticsReadScope] }),
  );

  // A window per phase: the atoms behind useUsage are cached by window.
  const window: UsageSummaryInput = {
    sinceDay: UsageDay.make("2026-01-01"),
    untilDay: UsageDay.make("2026-01-02"),
    timeZone: `Etc/${phase}`,
  };
  let view: UsageView | undefined;
  function Probe() {
    view = useUsage(window);
    return null;
  }
  await using _screen = await render(<Probe />);

  expect(view?.environments).toHaveLength(1);
  expect(view?.environments[0]).toMatchObject({ error, summary: savedSummary });
});
