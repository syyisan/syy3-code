import { EnvironmentId } from "@t3tools/contracts";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import { readLinkedThreadOpen } from "./linkedThreadView";

const state = vi.hoisted(() => ({
  phases: {} as Record<string, string>,
  names: null as unknown,
}));

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (importOriginal) => ({
  ...(await importOriginal()),
  executeAtomQuery: (async () => state.names) as never,
}));
vi.mock("../connection/onboarding", () => ({}));
vi.mock("./peerLinks", () => ({
  peerLinkEnvironment: { refreshNamesLacking: vi.fn(), names: vi.fn() },
}));
vi.mock("./use-atom-command", () => ({}));
vi.mock("./environments", () => ({
  readEnvironment: (id: string) =>
    state.phases[id] === undefined ? null : { connection: { phase: state.phases[id] } },
}));
vi.mock("./query", () => ({}));
vi.mock("../lib/sideChatPane", () => ({}));

const via = EnvironmentId.make("via");
const there = EnvironmentId.make("there");
const links = (...ids: string[]) => ({
  _tag: "Success",
  value: { links: ids.map((environmentId) => ({ environmentId })) },
});

beforeEach(() => {
  state.phases = { via: "connected" };
  state.names = links();
});

it("opens directly where this client is connected, and in the same environment", async () => {
  state.phases.there = "connected";
  state.names = links("there");
  expect(await readLinkedThreadOpen(via, there)).toBe("direct");
  expect(await readLinkedThreadOpen(via, via)).toBe("direct");
});

it("opens read-only through a link", async () => {
  state.names = links("there");
  expect(await readLinkedThreadOpen(via, there)).toBe("linked");
  state.phases.there = "offline";
  expect(await readLinkedThreadOpen(via, there)).toBe("linked");
});

it("says neither way is there when no link answers for an environment this client never saved", async () => {
  expect(await readLinkedThreadOpen(via, there)).toBe("unavailable");
  state.phases.there = "offline";
  expect(await readLinkedThreadOpen(via, there)).toBe("direct");
});

it("does not take an unanswered question for a missing link", async () => {
  state.names = { _tag: "Failure" };
  expect(await readLinkedThreadOpen(via, there)).toBe("linked");
  state.names = links();
  state.phases.via = "offline";
  expect(await readLinkedThreadOpen(via, there)).toBe("linked");
});
