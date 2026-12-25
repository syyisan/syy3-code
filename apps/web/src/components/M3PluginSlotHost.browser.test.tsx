import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  BearerConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationReadScope,
  AuthStandardClientScopes,
  EnvironmentId,
} from "@t3tools/contracts";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { act, render } from "../../test/render";
import { environmentCatalog } from "../connection/catalog";
import { M3PluginSlotHost } from "./M3PluginSlotHost";
import { openPluginManager, usePluginManagerStore } from "./m3PluginManagerStore";
import { SidebarChromeFooter } from "./sidebar/SidebarChrome";
import { SidebarProvider } from "./ui/sidebar";

// As in the packaged desktop app: the page's own origin is not the server's.
const LOCAL = "https://local.test";
const REMOTE = "https://remote.test";
const REMOTE_ID = EnvironmentId.make("environment-remote");

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  const driver: FakeDriver = {
    ...fakeDriver,
    connect: (entry) =>
      fakeDriver.connect(entry).pipe(
        Effect.map((lease) => {
          const remote = entry.target.environmentId === REMOTE_ID;
          const origin = remote ? REMOTE : LOCAL;
          return {
            ...lease,
            prepared: {
              ...lease.prepared,
              environmentId: entry.target.environmentId,
              label: entry.target.label,
              httpBaseUrl: origin,
              socketUrl: origin.replace(/^http/, "ws"),
              httpAuthorization: {
                _tag: "Bearer" as const,
                token: remote ? "remote-token" : "local-token",
              },
            },
          };
        }),
      ),
  };
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, driver) };
});

const plugin = (
  enabled: boolean,
  slots: ReadonlyArray<string>,
  entryUrl = "/api/m3-plugins/frame/frame-token/index.html?m3_plugin_id=sample",
) => ({
  manifest: {
    id: "sample",
    name: "Sample",
    version: "1.0.0",
    runtime: { type: "static" },
    slots,
    subscriptions: [],
  },
  enabled,
  status: enabled ? "active" : "disabled",
  entryUrl: enabled ? entryUrl : null,
  sidecarPort: null,
});

interface PluginCall {
  readonly method: string;
  readonly url: string;
  readonly authorization: string | null;
  readonly body: unknown;
}

/** Answers both servers' HTTP; `answer` handles the plugin calls. */
function servePlugins(
  answer: (call: PluginCall) => Response,
  scopes: ReadonlyArray<string> = AuthStandardClientScopes,
) {
  usePluginManagerStore.setState({ environmentId: null, managerOpen: false, hosted: false });
  // Its own registry, so no session or plugin list carries over from another test.
  const registry = AtomRegistry.make();
  const environment = installFakeEnvironment([]);
  const appFetch = globalThis.fetch;
  const calls: Array<PluginCall> = [];
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.pathname.startsWith("/api/m3-plugins")) {
      const text = await request.text();
      const call = {
        method: request.method,
        url: request.url,
        authorization: request.headers.get("authorization"),
        body: text === "" ? null : JSON.parse(text),
      };
      calls.push(call);
      return answer(call);
    }
    if (url.origin !== LOCAL && url.origin !== REMOTE) return appFetch(input, init);
    if (url.pathname === "/api/auth/session") {
      return Response.json({
        authenticated: true,
        auth: {
          policy: "remote-reachable",
          bootstrapMethods: ["one-time-token"],
          sessionMethods: ["bearer-access-token"],
          sessionCookieName: "t3_session",
        },
        scopes,
        sessionMethod: "bearer-access-token",
        expiresAt: "2099-01-01T00:00:00.000Z",
      });
    }
    return Response.json({}, { status: 404 });
  };
  return {
    calls,
    registry,
    [Symbol.dispose]: () => {
      registry.dispose();
      environment[Symbol.dispose]();
    },
  };
}

const listing = (plugins: ReadonlyArray<unknown>, pluginsDir = "/plugins") =>
  Response.json({ pluginsDir, plugins });

const renderApp = ({ registry }: { readonly registry: AtomRegistry.AtomRegistry }) =>
  render(
    <RegistryContext.Provider value={registry}>
      <SidebarProvider>
        <SidebarChromeFooter isElectron={false} />
        <M3PluginSlotHost />
      </SidebarProvider>
    </RegistryContext.Provider>,
  );
const button = page.getByRole("button", { name: "Plugins" });
const heading = page.getByRole("heading", { name: "Plugins" });
const alert = page.getByRole("alert");

it.each([
  { reason: "none is installed", plugins: [] },
  { reason: "the only one is off", plugins: [plugin(false, ["modal"])] },
  { reason: "none adds a place to use it", plugins: [plugin(true, [])] },
])("shows no plugins button when $reason, and still opens the manager", async ({ plugins }) => {
  using servers = servePlugins(() => listing(plugins));
  await using _screen = await renderApp(servers);
  await act(() => openPluginManager());
  await expect.element(heading).toBeVisible();
  await expect.element(page.getByText("/plugins").first()).toBeVisible();
  await act(() => usePluginManagerStore.setState({ managerOpen: false }));
  await expect.element(button).not.toBeInTheDocument();
});

it("manages plugins on the environment's own address with this client's credentials", async () => {
  let enabled = true;
  using servers = servePlugins((call) => {
    if (call.url.endsWith("/toggle")) enabled = false;
    return call.method === "GET"
      ? listing([plugin(enabled, ["right-panel"])])
      : Response.json({ ok: true });
  });
  await using _screen = await renderApp(servers);
  await button.click();
  await expect.element(page.getByRole("button", { name: "Panel" })).toBeVisible();

  await page.getByRole("button", { name: "Disable" }).click();
  await expect.element(page.getByRole("button", { name: "Enable" })).toBeEnabled();
  await page.getByPlaceholder(/github:owner/).fill("github:sample/other");
  await page.getByRole("button", { name: "Install" }).click();
  await expect.element(page.getByPlaceholder(/github:owner/)).toHaveValue("");
  await page.getByRole("button", { name: "Reload" }).click();
  await expect.element(page.getByText("Plugins reloaded")).toBeVisible();
  await page.getByRole("button", { name: "Remove" }).click();
  await expect
    .poll(() => servers.calls.filter((call) => call.method === "POST"))
    .toEqual([
      {
        method: "POST",
        url: `${LOCAL}/api/m3-plugins/toggle`,
        authorization: "Bearer local-token",
        body: { pluginId: "sample", enabled: false },
      },
      {
        method: "POST",
        url: `${LOCAL}/api/m3-plugins/install`,
        authorization: "Bearer local-token",
        body: { source: "github:sample/other", link: false },
      },
      {
        method: "POST",
        url: `${LOCAL}/api/m3-plugins/reload`,
        authorization: "Bearer local-token",
        body: null,
      },
      {
        method: "POST",
        url: `${LOCAL}/api/m3-plugins/uninstall`,
        authorization: "Bearer local-token",
        body: { pluginId: "sample" },
      },
    ]);
  expect(new Set(servers.calls.map((call) => `${call.url} ${call.authorization}`))).toContain(
    `${LOCAL}/api/m3-plugins Bearer local-token`,
  );
});

it("shows a plugin from its environment without the app's or the server's origin", async () => {
  using servers = servePlugins(() => listing([plugin(true, ["right-panel"])]));
  await using _screen = await renderApp(servers);
  await button.click();
  await page.getByRole("button", { name: "Panel" }).click();
  const frame = page.getByTitle("Sample");
  await expect
    .element(frame)
    .toHaveAttribute(
      "src",
      `${LOCAL}/api/m3-plugins/frame/frame-token/index.html?m3_plugin_id=sample`,
    );
  await expect.element(frame).toHaveAttribute("sandbox", "allow-scripts allow-forms");
  expect(frame.element().getAttribute("src")).not.toContain("local-token");
});

it("answers bridge commands from plugin frames only, without another plugin's address", async () => {
  using servers = servePlugins(() => listing([plugin(true, ["right-panel"])]));
  await using _screen = await renderApp(servers);
  await button.click();
  await page.getByRole("button", { name: "Panel" }).click();
  await expect.element(page.getByTitle("Sample")).toBeInTheDocument();
  const frame = page.getByTitle("Sample").element() as HTMLIFrameElement;

  const replies = (source: Window, command = "plugins:list") => {
    const post = vi.spyOn(source, "postMessage").mockImplementation(() => undefined);
    window.dispatchEvent(
      new MessageEvent("message", {
        source,
        data: { version: 1, type: "m3:command", id: "1", pluginId: "x", command },
      }),
    );
    const sent = post.mock.calls.map(([message]) => message as unknown);
    post.mockRestore();
    return sent;
  };
  const stranger = document.createElement("iframe");
  document.body.append(stranger);
  expect(replies(stranger.contentWindow!)).toEqual([]);
  stranger.remove();

  // A cross-origin window's methods cannot be spied on, so the frame goes back to a blank page.
  frame.removeAttribute("sandbox");
  frame.src = "about:blank";
  await vi.waitFor(() => expect(frame.contentDocument).not.toBeNull());
  const [reply] = replies(frame.contentWindow!);
  expect(reply).toMatchObject({ type: "m3:response", ok: true });
  expect(JSON.stringify(reply)).toContain('"sample"');
  expect(JSON.stringify(reply)).not.toContain("frame-token");

  for (const command of ["thread:create", "prompt:inject", "file:open"]) {
    expect(replies(frame.contentWindow!, command)).toEqual([
      {
        version: 1,
        type: "m3:response",
        id: "1",
        ok: false,
        error: `${command} is not supported in this version of syy3code.`,
      },
    ]);
  }
});

it("names the environment, and another one's plugins come from that one", async () => {
  using servers = servePlugins((call) =>
    call.url.startsWith(REMOTE)
      ? listing([plugin(true, ["right-panel"])], "/remote-plugins")
      : listing([plugin(true, ["right-panel"])]),
  );
  await using _screen = await renderApp(servers);
  await button.click();
  await page.getByRole("button", { name: "Panel" }).click();
  await expect.element(page.getByTitle("Sample")).toBeInTheDocument();
  await act(() =>
    runAtomCommand(
      servers.registry,
      environmentCatalog.register,
      new BearerConnectionRegistration({
        target: new BearerConnectionTarget({
          environmentId: REMOTE_ID,
          label: "Build server",
          connectionId: "bearer:remote",
        }),
        profile: new BearerConnectionProfile({
          connectionId: "bearer:remote",
          environmentId: REMOTE_ID,
          label: "Build server",
          httpBaseUrl: REMOTE,
          wsBaseUrl: REMOTE.replace(/^http/, "ws"),
        }),
        credential: new BearerConnectionCredential({ token: "remote-token" }),
      }),
    ),
  );
  await using _remote = {
    [Symbol.asyncDispose]: async () => {
      await runAtomCommand(servers.registry, environmentCatalog.remove, REMOTE_ID);
    },
  };

  await act(() => openPluginManager());
  await page.getByRole("combobox", { name: "Environment" }).click();
  await page.getByRole("option", { name: "Build server" }).click();
  await expect.element(page.getByText("/remote-plugins")).toBeVisible();
  await expect
    .element(page.getByRole("combobox", { name: "Environment" }))
    .toHaveTextContent("Build server");
  // The same id on another environment is another plugin, so the open panel does not switch to it.
  await expect.element(page.getByTitle("Sample")).not.toBeInTheDocument();
  await page.getByRole("button", { name: "Panel" }).click();
  await expect
    .element(page.getByTitle("Sample"))
    .toHaveAttribute("src", expect.stringContaining(`${REMOTE}/api/m3-plugins/frame/`));
  await expect.element(page.getByText(/Sample.*Build server/)).toBeVisible();
  expect(
    servers.calls.filter((call) => call.url.startsWith(REMOTE)).map((call) => call.authorization),
  ).not.toContain("Bearer local-token");
  expect(usePluginManagerStore.getState().environmentId).not.toBe(ENVIRONMENT_ID);
});

it("says why an install failed", async () => {
  using servers = servePlugins((call) =>
    call.method === "GET"
      ? listing([])
      : Response.json(
          {
            _tag: "EnvironmentInternalError",
            code: "internal_error",
            reason: "plugin_operation_failed",
            detail: "Plugin already exists.",
            traceId: "trace",
          },
          { status: 500 },
        ),
  );
  await using _screen = await renderApp(servers);
  await act(() => openPluginManager());
  await page.getByPlaceholder(/github:owner/).fill("/plugins/sample");
  await page.getByRole("button", { name: "Install" }).click();
  await expect.element(alert).toHaveTextContent("Plugin already exists.");
  await expect.element(page.getByPlaceholder(/github:owner/)).toHaveValue("/plugins/sample");
});

it("says that an older server's plugins cannot open", async () => {
  using servers = servePlugins(() =>
    listing([plugin(true, ["right-panel"], "/api/m3-plugins/static/sample/index.html")]),
  );
  await using _screen = await renderApp(servers);
  await act(() => openPluginManager());
  await expect
    .element(alert)
    .toHaveTextContent("Update this environment's server to open its plugins.");
  await expect.element(page.getByRole("button", { name: "Panel" })).not.toBeInTheDocument();
});

it("asks for nothing when this device may not manage plugins, and says so", async () => {
  using servers = servePlugins(() => listing([]), [AuthOrchestrationReadScope]);
  await using _screen = await renderApp(servers);
  await act(() => openPluginManager());
  await expect
    .element(alert)
    .toHaveTextContent(
      "This device does not have permission to manage plugins in this environment.",
    );
  await expect.element(page.getByRole("button", { name: "Reload" })).toBeDisabled();
  expect(servers.calls).toEqual([]);
});
