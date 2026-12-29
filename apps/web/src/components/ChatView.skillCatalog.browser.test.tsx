import { createMemoryHistory } from "@tanstack/react-router";
import { WS_METHODS } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  answerRpc,
  CODEX_PROVIDER,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

// The socket is the only fake layer; see test/appScenarios.renders.tsx.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

vi.mock(import("~/rpc/requestLatencyState"), async (original) => ({
  ...(await original()),
  trackRpcRequestSent: () => {},
}));

// Its own file: the app outlives each test, and these need folders no other test has loaded.
it.each(["subagent without a composer", "thread with a composer"])(
  "a %s loads its folder's skills once",
  async (kind) => {
    const parent = threadWithHistory(`skills-parent-${kind.length}`, 1);
    const history = threadWithHistory(`skills-shown-${kind.length}`, 1);
    const shown = {
      ...history,
      items: history.items.map((item) =>
        item.type === "user_message" ? { ...item, text: "Run $review-pr on this" } : item,
      ),
      ...(kind.startsWith("subagent") ? { providerSubagentOf: parent.id } : {}),
    };
    // The app outlives each test, so a digest of its own makes each case load again.
    const digested = { ...CODEX_PROVIDER, slashCommands: [], skills: [], catalogDigest: kind };
    const skills = [{ name: "review-pr", path: "/skills/review-pr/SKILL.md", enabled: true }];
    const requests: unknown[] = [];
    using _refresh = answerRpc(
      WS_METHODS.serverRefreshProviders,
      (input: { readonly instanceId?: string; readonly cwd?: string }) => {
        if (input.cwd === undefined) return Effect.succeed({ providers: [] });
        requests.push([input.instanceId, input.cwd]);
        return Effect.succeed({
          providers: [
            {
              ...digested,
              models: [],
              skills,
              workspaceSnapshots: [
                {
                  cwd: input.cwd,
                  checkedAt: "2026-03-17T19:12:28.000Z",
                  slashCommands: [],
                  skills,
                },
              ],
            },
          ],
        });
      },
    );
    await page.viewport(1400, 900);
    using _environment = installFakeEnvironment([parent, shown], {
      providers: [digested],
      providerWorkspaceSnapshotsOnDemand: true,
    });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${shown.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    await vi.waitFor(() => expect(requests).not.toHaveLength(0), { timeout: 10_000 });
    await expect.element(screen.getByRole("button", { name: /^Skill review-pr/ })).toBeVisible();
    expect(requests).toEqual([["codex", "/workspace/render"]]);
  },
);

it.each([
  { origin: "the user", access: undefined, listed: true },
  { origin: "a full-access link", access: "full-access", listed: true },
  { origin: "a limited link", access: "auto", listed: false },
] as const)(
  "a thread from $origin shows its folder's saved skills and commands: $listed",
  async ({ origin, access, listed }) => {
    const history = threadWithHistory(`saved-catalog-${origin.replaceAll(" ", "-")}`, 1);
    const shown = {
      ...history,
      items: history.items.map((item) =>
        item.type === "user_message" ? { ...item, text: "Run $review-pr on this" } : item,
      ),
      ...(access ? { linkOrigin: { sessionId: "laptop", label: "laptop", access } } : {}),
    };
    const provider = {
      ...CODEX_PROVIDER,
      slashCommands: [{ name: "shared-command", description: "The environment's" }],
      skills: [],
      workspaceSnapshots: [
        {
          cwd: "/workspace/render",
          checkedAt: "2026-03-17T19:12:28.000Z",
          slashCommands: [
            { name: "shared-command", description: "The environment's" },
            { name: "shared-folder-command", description: "The folder's" },
          ],
          skills: [{ name: "review-pr", path: "/skills/review-pr/SKILL.md", enabled: true }],
        },
      ],
    };
    using _refresh = answerRpc(WS_METHODS.serverRefreshProviders, () =>
      Effect.succeed({ providers: [provider] }),
    );
    await page.viewport(1400, 900);
    using _environment = installFakeEnvironment([shown], { providers: [provider] });
    __setClientSettingsForTests({
      ...DEFAULT_CLIENT_SETTINGS,
      onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    });
    const router = getRouter(
      createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${shown.id}`] }),
    );
    await router.load();
    await using screen = await render(<AppRoot router={router} />, {
      // AppRoot brings its own router.
      router: false,
    });
    await userEvent.click(screen.getByTestId("composer-editor"));
    await userEvent.keyboard("/shared");
    await expect.element(screen.getByText("/shared-command", { exact: true })).toBeVisible();
    expect(screen.getByText("/shared-folder-command", { exact: true }).elements()).toHaveLength(
      listed ? 1 : 0,
    );
    expect(screen.getByRole("button", { name: /^Skill review-pr/ }).elements()).toHaveLength(
      listed ? 1 : 0,
    );
  },
);
