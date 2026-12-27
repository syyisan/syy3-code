import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type McpGatewayServersInput,
  type McpServerConfig,
  ProjectId,
  RunId,
  type ServerSettings,
} from "@t3tools/contracts";
import type { LegendListRef } from "@legendapp/list/react";
import { AsyncResult, Atom } from "effect/reactivity";
import { type ComponentProps, createRef } from "react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";

const state = vi.hoisted(() => ({ asked: [] as Array<string>, supported: true }));
const settingsAtom = Atom.make<ServerSettings>(DEFAULT_SERVER_SETTINGS).pipe(Atom.keepAlive);
const iconsAtom = Atom.make<Readonly<Record<string, Readonly<Record<string, string>>>>>({}).pipe(
  Atom.keepAlive,
);

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const config = Atom.make(() => ({
    environment: {
      platform: { os: "linux", arch: "x64" },
      capabilities: { agentTools: true, ...(state.supported && { mcpServerIcons: true }) },
    },
  }));
  const none = Atom.make(null);
  const icons = Atom.family((scope: string) =>
    Atom.make((get) => {
      state.asked.push(scope);
      return AsyncResult.success({ icons: get(iconsAtom)[scope] ?? {} });
    }),
  );
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      settingsValueAtom: (id: EnvironmentId) => (id === laptop ? settingsAtom : none),
      configValueAtom: (id: EnvironmentId) => (id === laptop ? config : none),
      mcpServerIcons: ({ input }: { readonly input: McpGatewayServersInput }) =>
        icons(input.projectId ?? "environment"),
    } as never,
  };
});

import { appAtomRegistry, AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { MessagesTimeline } from "../chat/MessagesTimeline";
import { McpServerIconsProvider } from "./McpServerIcon";

const laptop = EnvironmentId.make("icons-laptop");
const shop = ProjectId.make("icons-shop");
const run = RunId.make("icons-run");
const CREATED_AT = "2026-03-17T19:12:28.000Z";
const svg = (body: string) =>
  `data:image/svg+xml;base64,${btoa(`<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16">${body}</svg>`)}`;
const RED = svg('<rect width="16" height="16" fill="red"/>');
const BLUE = svg('<rect width="16" height="16" fill="blue"/>');

const http = (url: string): McpServerConfig => ({
  enabled: true,
  transport: { type: "http", url, headers: [] },
});

type Entries = ComponentProps<typeof MessagesTimeline>["timelineEntries"];
const call = (id: string, server: string | null, status = "completed") => ({
  id,
  kind: "work",
  createdAt: CREATED_AT,
  entry: {
    id,
    createdAt: CREATED_AT,
    tone: "tool",
    itemType: "dynamic_tool",
    label: `Call ${id}`,
    toolLifecycleStatus: status,
    ...(server && {
      toolSource: { key: `mcp:${server}`, name: server, kind: "integration" },
    }),
  },
});

async function renderCalls(
  calls: ReadonlyArray<ReturnType<typeof call>>,
  options: {
    readonly settings?: Partial<ServerSettings>;
    readonly icons?: Readonly<Record<string, Readonly<Record<string, string>>>>;
    readonly projectId?: ProjectId;
    readonly environmentId?: EnvironmentId;
    readonly provider?: boolean;
    readonly running?: boolean;
  } = {},
) {
  state.asked = [];
  appAtomRegistry.set(settingsAtom, {
    ...DEFAULT_SERVER_SETTINGS,
    mcpServers: { logs: http("https://logs.example.test/mcp") },
    ...options.settings,
  });
  appAtomRegistry.set(iconsAtom, options.icons ?? { environment: { logs: RED } });
  const environmentId = options.environmentId ?? laptop;
  const timeline = (
    <MessagesTimeline
      timelineEntries={
        (options.running === true
          ? // A settled run folds its calls away.
            calls.map((entry) => ({ ...entry, entry: { ...entry.entry, runId: run } }))
          : calls) as Entries
      }
      isWorking={options.running === true}
      runningRunId={options.running === true ? run : null}
      listRef={createRef<LegendListRef | null>()}
      latestRun={null}
      turnDiffSummaries={[]}
      runs={[]}
      routeThreadKey={`icons:thread-${Math.random().toString(36).slice(2)}`}
      onOpenThread={() => {}}
      supportsConversationRollback={false}
      onRevertToTurnCount={() => {}}
      isRevertingCheckpoint={false}
      onImageExpand={() => {}}
      activeThreadEnvironmentId={environmentId}
      markdownCwd={undefined}
      resolvedTheme="light"
      timestampFormat="locale"
      workspaceRoot={undefined}
      anchorMessageId={null}
      onAnchorReady={() => {}}
      onAnchorSizeChanged={() => {}}
      contentInsetEndAdjustment={0}
      emptyPlaceholderInset={0}
      liveFollowEnabled
      onIsAtEndChange={() => {}}
    />
  );
  return render(
    <AppAtomRegistryProvider>
      <div style={{ height: 600 }}>
        {options.provider === false ? (
          timeline
        ) : (
          <McpServerIconsProvider
            environmentId={environmentId}
            projectId={options.projectId ?? null}
          >
            {timeline}
          </McpServerIconsProvider>
        )}
      </div>
    </AppAtomRegistryProvider>,
  );
}
type Screen = Awaited<ReturnType<typeof renderCalls>>;
const shown = (screen: Screen) =>
  [...screen.container.querySelectorAll<HTMLImageElement>("img:not(.hidden)")].map(
    ({ src }) => src,
  );
const rowShown = (screen: Screen, kind: string) =>
  vi.waitFor(() =>
    expect(screen.container.querySelector(`[data-timeline-row-kind="${kind}"]`)).not.toBeNull(),
  );

it("shows a server's icon on one call and on a group of calls", async () => {
  {
    await using screen = await renderCalls([call("1", "logs")]);
    await vi.waitFor(() => expect(shown(screen)).toEqual([RED]));
  }
  await using screen = await renderCalls([call("1", null), call("2", "logs")]);
  await rowShown(screen, "work-toggle");
  await vi.waitFor(() => expect(shown(screen)).toEqual([RED]));
  expect(state.asked).toEqual(["environment"]);
});

it("gives the running row its own call's icon, not an earlier server's", async () => {
  {
    await using screen = await renderCalls([call("1", null), call("2", "logs", "inProgress")], {
      running: true,
    });
    await rowShown(screen, "work-live");
    await vi.waitFor(() => expect(shown(screen)[0]).toBe(RED));
  }
  await using screen = await renderCalls([call("1", "logs"), call("2", null, "inProgress")], {
    running: true,
  });
  await rowShown(screen, "work-live");
  expect(shown(screen)).toEqual([]);
});

it("takes the icon from the project's own server of that name, found or not", async () => {
  const settings = {
    projectSettingsOverrides: {
      [shop]: { mcpServers: { logs: http("https://shop.example.test/mcp") } },
    },
  };
  {
    await using screen = await renderCalls([call("1", "logs")], {
      settings,
      projectId: shop,
      icons: { environment: { logs: RED }, [shop]: { logs: BLUE } },
    });
    await vi.waitFor(() => expect(shown(screen)).toEqual([BLUE]));
    expect(state.asked).toEqual([shop]);
  }
  await using screen = await renderCalls([call("1", "logs")], { settings, projectId: shop });
  await rowShown(screen, "work");
  expect(shown(screen)).toEqual([]);
});

it("asks about the project's servers, and not for one it switched off", async () => {
  const servers = { mcpServers: { logs: http("https://logs.example.test/mcp") } };
  const icons = { environment: { logs: RED }, [shop]: { logs: BLUE } };
  const switched = (environment: boolean, project: boolean) => ({
    mcpServers: { logs: { ...servers.mcpServers.logs, enabled: environment } },
    projectSettingsOverrides: { [shop]: { mcpServers: { logs: { enabled: project } } } },
  });
  for (const [settings, asked] of [
    [servers, true],
    [switched(false, true), true],
    [switched(true, false), false],
  ] as const) {
    await using screen = await renderCalls([call("1", "logs")], {
      settings,
      projectId: shop,
      icons,
    });
    await rowShown(screen, "work");
    await vi.waitFor(() => expect(shown(screen)).toEqual(asked ? [BLUE] : []));
    expect(state.asked).toEqual(asked ? [shop] : []);
  }
});

it("asks for no icons where no row needs one or the environment can't be asked", async () => {
  const cases = [
    [[call("1", null)], {}],
    [[call("1", "agents-own")], {}],
    [[call("1", "logs")], { provider: false }],
    [[call("1", "logs")], { environmentId: EnvironmentId.make("guest") }],
    [
      [call("1", "logs")],
      {
        settings: {
          mcpServers: {
            logs: {
              enabled: true,
              transport: { type: "stdio", command: "logs", args: [], env: [] },
            },
          },
        },
      },
    ],
  ] as const;
  for (const [calls, options] of cases) {
    await using screen = await renderCalls(calls, options);
    await rowShown(screen, "work");
    expect(shown(screen)).toEqual([]);
    expect(state.asked).toEqual([]);
  }
});

it("runs no script from an SVG icon", async () => {
  const flag = vi.fn();
  Object.assign(window, { iconScriptRan: flag });
  const icon = svg(
    '<rect width="16" height="16"/><script>top.iconScriptRan()</script><image href="x" onerror="top.iconScriptRan()"/>',
  );
  await using screen = await renderCalls([call("1", "logs")], {
    icons: { environment: { logs: icon } },
  });
  await vi.waitFor(() => expect(shown(screen)).toEqual([icon]));
  await screen.container.querySelector<HTMLImageElement>("img:not(.hidden)")!.decode();
  expect(flag).not.toHaveBeenCalled();
});
