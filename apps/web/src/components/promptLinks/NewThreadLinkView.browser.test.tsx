import { RegistryContext } from "@effect/atom-react";
import {
  AVAILABLE_CONNECTION_STATE,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  type SupervisorConnectionPhase,
} from "@t3tools/client-runtime/connection";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EMPTY_SHELL_STATE } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { NewThreadLink } from "@t3tools/shared/promptLinks";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, fakeTimers, render } from "../../../test/render";

const state = vi.hoisted(() => ({
  navigate: vi.fn(async () => undefined),
  openDraft: vi.fn(async (_projectRef: unknown) => null),
  openScratchProject: vi.fn(async (_environmentId: string) => null),
}));

vi.mock(import("@tanstack/react-router"), async (original) => ({
  ...(await original()),
  useNavigate: (() => state.navigate) as never,
}));
vi.mock(import("~/hooks/useHandleNewThread"), async (original) => ({
  ...(await original()),
  useNewThreadHandler: (() => state.openDraft) as never,
}));
vi.mock(import("~/hooks/useScratchProject"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useScratchProject: (() => ({
      ...actual.useScratchProject(),
      openScratchProject: state.openScratchProject,
    })) as never,
  };
});

import { environmentCatalog } from "~/connection/catalog";
import { serverEnvironment } from "~/state/server";
import { environmentShell } from "~/state/shell";
import { NewThreadLinkView } from "./NewThreadLinkView";

const LAPTOP = EnvironmentId.make("laptop");
const SERVER = EnvironmentId.make("server");
const PROJECT = ProjectId.make("app");
const THREAD = ThreadId.make("review");
const repository = {
  host: "github.com",
  path: "acme/app",
  url: "https://github.com/acme/app",
};
const NOW = DateTime.makeUnsafe("2026-08-01T00:00:00.000Z");
const pullRequest = { repository, number: 7, url: `${repository.url}/pull/7` };
const prompt = { text: "Look at this", hiddenCharacters: 0 };

/** A live server beside a laptop that is on its first connection attempt. */
function machines(primary: EnvironmentId) {
  const target = (environmentId: EnvironmentId) =>
    environmentId === primary
      ? new PrimaryConnectionTarget({
          environmentId,
          label: environmentId,
          httpBaseUrl: `https://${environmentId}.example.test`,
          wsBaseUrl: `wss://${environmentId}.example.test`,
        })
      : new BearerConnectionTarget({
          environmentId,
          connectionId: environmentId,
          label: environmentId,
        });
  const connection = (phase: SupervisorConnectionPhase) =>
    AsyncResult.success({ ...AVAILABLE_CONNECTION_STATE, desired: true, phase, attempt: 1 });
  const config = (alwaysOn: boolean) =>
    ({
      environment: { alwaysOn, capabilities: {}, platform: { machine: "desktop" } },
      scratchWorkspaceRoot: "/scratch",
      providers: [],
      settings: {},
    }) as never;
  const shell = (status: "cached" | "live", rows: object = {}) =>
    AsyncResult.success({
      ...EMPTY_SHELL_STATE,
      status,
      snapshot: Option.some({
        schemaVersion: 1,
        snapshotSequence: 1,
        projects: [],
        threads: [],
        archivedThreads: [],
        ...rows,
      }),
    }) as never;

  const registry = AtomRegistry.make();
  const put = <A,>(atom: Atom.Atom<A>, value: A) =>
    registry.ensureNode(atom).setInitialValue(value);
  put(
    environmentCatalog.catalogAtom,
    AsyncResult.success({
      isReady: true,
      entries: new Map(
        [LAPTOP, SERVER].map((id) => [
          id,
          { target: target(id), profile: Option.none(), enabled: true },
        ]),
      ),
    }),
  );
  put(serverEnvironment.configValueAtom(LAPTOP), config(false));
  put(serverEnvironment.configValueAtom(SERVER), config(true));
  put(environmentCatalog.stateAtom(LAPTOP), connection("connecting"));
  put(environmentCatalog.stateAtom(SERVER), connection("connected"));
  put(environmentShell.stateAtom(LAPTOP), shell("cached"));
  put(environmentShell.stateAtom(SERVER), shell("live"));
  return {
    registry,
    connectLaptop: () => {
      put(environmentCatalog.stateAtom(LAPTOP), connection("connected"));
      put(
        environmentShell.stateAtom(LAPTOP),
        shell("live", {
          projects: [
            {
              id: PROJECT,
              title: "app",
              workspaceRoot: "/work/app",
              createdAt: "2026-08-01T00:00:00.000Z",
              updatedAt: "2026-08-01T00:00:00.000Z",
              repositoryIdentity: {
                provider: "github",
                displayName: repository.path,
                canonicalKey: "github.com/acme/app",
                locator: { source: "git-remote", remoteName: "origin", remoteUrl: repository.url },
              },
            },
          ],
          threads: [
            {
              id: THREAD,
              projectId: PROJECT,
              title: "Review",
              lineage: { parentThreadId: null, sideChat: false },
              createdAt: NOW,
              updatedAt: NOW,
              status: "idle",
              latestRunId: null,
              archivedAt: null,
              settledAt: null,
              latestUserMessageAt: null,
              pendingRuntimeRequest: null,
              deletedAt: null,
              pullRequests: [
                {
                  host: "github.com",
                  repository: repository.path,
                  number: pullRequest.number,
                  url: pullRequest.url,
                },
              ],
            },
          ],
        }),
      );
    },
    [Symbol.dispose]: () => registry.dispose(),
  };
}

const links = {
  "no project": { kind: "new", prompt, repository: null, provider: null, model: null },
  "a repository": { kind: "new", prompt, repository, provider: null, model: null },
  "a pull request": { kind: "pull-request", pullRequest, prompt: null },
} satisfies Record<string, NewThreadLink>;

it.each([
  { names: "no project", laptop: "the local machine" },
  { names: "a repository", laptop: "the local machine" },
  { names: "a pull request", laptop: "the local machine" },
  // Without a project the local machine wins over a saved one, so only these two can miss it.
  { names: "a repository", laptop: "a saved machine" },
  { names: "a pull request", laptop: "a saved machine" },
] as const)(
  "opens a link that names $names on a laptop still connecting as $laptop",
  async ({ names, laptop }) => {
    vi.clearAllMocks();
    using _timers = fakeTimers();
    using app = machines(laptop === "the local machine" ? LAPTOP : SERVER);
    await using screen = await render(
      <RegistryContext value={app.registry}>
        <NewThreadLinkView link={links[names]} />
      </RegistryContext>,
    );
    expect(screen.container.textContent).toBe("Opening the link...");
    expect(state.openDraft).not.toHaveBeenCalled();
    expect(state.openScratchProject).not.toHaveBeenCalled();

    await act(() => app.connectLaptop());
    if (names === "no project") {
      expect(state.openScratchProject).toHaveBeenCalledExactlyOnceWith(LAPTOP);
    } else if (names === "a repository") {
      expect(state.openDraft).toHaveBeenCalledExactlyOnceWith(scopeProjectRef(LAPTOP, PROJECT), {
        replace: true,
      });
    } else {
      expect(state.navigate).toHaveBeenCalledExactlyOnceWith({
        to: "/$environmentId/$threadId",
        params: { environmentId: LAPTOP, threadId: THREAD },
        replace: true,
      });
    }
  },
);
