import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ManagedPolicySummary,
  type McpServerConfig,
  type OrchestrationV2LinkOrigin,
  type Project as ProjectShape,
  ProjectId,
  ProviderInstanceId,
  SecretRef,
  SecretRequestError,
  type ServerSettings,
  ServerSettingsError,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as Environment from "../../../environment/ServerEnvironment.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as Project from "../../../project/ProjectService.ts";
import * as HostResources from "../../../resourceMonitor/HostResources.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { liveThreadShell } from "../../McpToolAccess.testkit.ts";
import * as EnvironmentHandlers from "./handlers.ts";
import { EnvironmentToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("environment:mcp-servers");
const threadId = ThreadId.make("thread:mcp-servers");
const projectId = ProjectId.make("project:mcp-servers");

const stdio: McpServerConfig = {
  enabled: true,
  transport: {
    type: "stdio",
    command: "npx",
    args: ["tracker-mcp"],
    env: [
      { name: "TOKEN", value: "env-secret", sensitive: true },
      { name: "MODE", value: "fast", sensitive: false },
    ],
  },
};
const http: McpServerConfig = {
  enabled: true,
  transport: {
    type: "http",
    url: "https://mcp.example.test/mcp",
    headers: [{ name: "Authorization", value: "Bearer header-secret", sensitive: true }],
    oauth: {
      clientId: "client",
      issuer: "https://login.example.test",
      clientSecret: { value: "oauth-secret", sensitive: true },
    },
  },
};
const saved = { mcpServers: { tracker: stdio, docs: http } } satisfies Partial<ServerSettings>;

const environment = (
  options: {
    readonly shell?: Partial<ReturnType<typeof liveThreadShell>>;
    readonly client?: McpInvocationContext.McpClientCaller;
    readonly settings?: Partial<ServerSettings>;
    readonly managedPolicy?: ManagedPolicySummary;
    readonly updateSettings?: Settings.ServerSettingsService["Service"]["updateSettings"];
    readonly consume?: SecretRequests.SecretRequests["Service"]["consume"];
    readonly forward?: PeerForwarding.PeerForwarding["Service"]["call"];
  } = {},
) =>
  McpToolAccess.HandlersLayer.layer(EnvironmentHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        ThreadCommandExecutor.layer,
        Layer.effect(
          Settings.ServerSettingsService,
          Effect.map(Settings.ServerSettingsService, (settings) => ({
            ...settings,
            updateSettings: options.updateSettings ?? settings.updateSettings,
          })),
        ).pipe(Layer.provide(Settings.layerTest(options.settings ?? saved, options.managedPolicy))),
        Layer.mock(PeerForwarding.PeerForwarding)({
          ...(options.forward && { call: options.forward }),
        }),
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId,
          requestNamespace: "provider:mcp-servers",
          thread:
            options.client === undefined
              ? {
                  threadId,
                  providerSessionId: "provider:mcp-servers",
                  providerInstanceId: ProviderInstanceId.make("codex"),
                }
              : undefined,
          client: options.client,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
        }),
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: () =>
            Effect.succeed({ ...liveThreadShell(threadId), projectId, ...options.shell }),
        }),
        Layer.mock(Environment.ServerEnvironment)({
          getDescriptor: Effect.succeed({
            environmentId,
            label: "Test",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "0.0.0",
            capabilities: { repositoryIdentity: false },
          }),
        }),
        Layer.mock(HostResources.HostResources)({}),
        Layer.mock(Project.ProjectService)({
          getById: (id) =>
            Effect.succeed(
              id === projectId ? Option.some({ id } as unknown as ProjectShape) : Option.none(),
            ),
        }),
        Layer.mock(SecretRequests.SecretRequests)({
          consume:
            options.consume ??
            (({ ref, projectId: from }) =>
              from === projectId ? Effect.succeed(`value-of-${ref}`) : Effect.die("wrong project")),
        }),
      ),
    ),
  );

type UpdateInput = Parameters<typeof update>[0];
const update = Effect.fn(function* (input: {
  readonly name: string;
  readonly projectId?: ProjectId;
  readonly server: {
    readonly enabled?: boolean;
    readonly command?: string;
    readonly args?: ReadonlyArray<string>;
    readonly eager?: boolean;
    readonly env?: Readonly<Record<string, SecretInput>>;
    readonly url?: string;
    readonly headers?: Readonly<Record<string, SecretInput>>;
    readonly oauth?: {
      readonly clientId: string;
      readonly issuer?: string;
      readonly clientSecret?: SecretInput;
    };
  } | null;
}) {
  const toolkit = yield* EnvironmentToolkit;
  const result = yield* toolkit
    .handle("t3_mcp_server_update", input)
    .pipe(Stream.unwrap, Stream.runCollect);
  return result.at(-1)?.result;
});
type SecretInput =
  | string
  | { readonly stored: true }
  | { readonly secretRef: SecretRef; readonly prefix?: string };

const read = Effect.fn(function* (target?: EnvironmentId) {
  const toolkit = yield* EnvironmentToolkit;
  const result = yield* toolkit
    .handle("t3_mcp_servers_read", target === undefined ? {} : { environmentId: target })
    .pipe(Stream.unwrap, Stream.runCollect);
  return result.at(-1)?.result;
});

const remoteId = EnvironmentId.make("environment:remote-mcp");

const add: UpdateInput = { name: "added", server: { command: "added-mcp" } };
const link = (access: OrchestrationV2LinkOrigin["access"]): OrchestrationV2LinkOrigin =>
  ({ sessionId: "session:link", label: "Laptop", access }) as OrchestrationV2LinkOrigin;
const client = (
  access: McpInvocationContext.McpClientCaller["access"],
  linked: boolean,
): McpInvocationContext.McpClientCaller => ({
  sessionId: "session:client",
  label: "Outside",
  access,
  linked,
});

it.effect.each([
  ["a thread that asks for approval", { shell: { runtimeMode: "approval-required" } }],
  ["a thread that accepts edits", { shell: { runtimeMode: "auto-accept-edits" } }],
  ["a thread in plan mode", { shell: { interactionMode: "plan" } }],
  ["a thread a limited link started", { shell: { linkOrigin: link("approval-required") } }],
  ["a limited link", { client: client("auto-accept-edits", true) }],
  ["a read-only client", { client: client("read-only", false) }],
  ["a limited client", { client: client("approval-required", false) }],
] as const)("%s can neither read MCP servers nor choose a command", ([, options]) =>
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const before = yield* settings.getSettings;
    for (const result of [yield* read(), yield* update(add)]) {
      expect(result).toMatchObject({ code: "capability_denied" });
      expect(JSON.stringify(result)).not.toContain("tracker-mcp");
    }
    expect(yield* settings.getSettings).toEqual(before);
  }).pipe(Effect.provide(environment(options))),
);

it.effect.each([
  ["a supervised thread", { shell: { runtimeMode: "approval-required" } }],
  ["a thread from a limited link", { shell: { linkOrigin: link("approval-required") } }],
  ["a read-only client", { client: client("read-only", false) }],
  ["a full-access thread", {}],
] as const)("checks %s before forwarding the MCP server read", ([label, options]) =>
  Effect.gen(function* () {
    const forwards = yield* Ref.make(0);
    const response = { servers: {} };
    const result = yield* read(remoteId).pipe(
      Effect.provide(
        environment({
          ...options,
          forward: () =>
            Ref.update(forwards, (count) => count + 1).pipe(Effect.as(response as never)),
        }),
      ),
    );
    const allowed = label === "a full-access thread";
    expect(result).toMatchObject(allowed ? response : { code: "capability_denied" });
    expect(yield* Ref.get(forwards)).toBe(allowed ? 1 : 0);
  }),
);

it.effect("reads show a secret only as stored", () =>
  Effect.gen(function* () {
    const result = yield* read();
    expect(result).toEqual({
      servers: {
        tracker: {
          enabled: true,
          command: "npx",
          args: ["tracker-mcp"],
          env: { TOKEN: { stored: true }, MODE: "fast" },
        },
        docs: {
          enabled: true,
          url: "https://mcp.example.test/mcp",
          headers: { Authorization: { stored: true } },
          oauth: {
            clientId: "client",
            issuer: "https://login.example.test",
            clientSecret: { stored: true },
          },
        },
      },
    });
  }).pipe(Effect.provide(environment())),
);

it.effect("saves a secretRef as a secret, with the sign-in server its client belongs to", () =>
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    yield* update({
      name: "mail",
      server: {
        url: "https://mail.example.test/mcp",
        headers: { "X-Key": { secretRef: SecretRef.make("secret-ref:key"), prefix: "Bearer " } },
        oauth: {
          clientId: "mail-client",
          issuer: "https://accounts.example.test",
          clientSecret: { secretRef: SecretRef.make("secret-ref:client") },
        },
      },
    });
    expect((yield* settings.getSettings).mcpServers.mail).toEqual({
      enabled: true,
      transport: {
        type: "http",
        url: "https://mail.example.test/mcp",
        headers: [{ name: "X-Key", value: "Bearer value-of-secret-ref:key", sensitive: true }],
        oauth: {
          clientId: "mail-client",
          issuer: "https://accounts.example.test",
          clientSecret: { value: "value-of-secret-ref:client", sensitive: true },
        },
      },
    });
  }).pipe(Effect.provide(environment())),
);

const kept = { stored: true } as const;
const tracker = { command: "npx", args: ["tracker-mcp"] };
const docs = { url: "https://mcp.example.test/mcp" };
const refused: ReadonlyArray<readonly [string, UpdateInput]> = [
  [
    "a new environment variable",
    {
      name: "tracker",
      server: { ...tracker, env: { TOKEN: kept, MODE: "fast", PATH: "/other/bin" } },
    },
  ],
  [
    "a changed environment variable",
    {
      name: "tracker",
      server: { ...tracker, env: { TOKEN: kept, MODE: "slow" } },
    },
  ],
  [
    "a removed environment variable",
    {
      name: "tracker",
      server: { ...tracker, env: { TOKEN: kept } },
    },
  ],
  [
    "a replaced environment variable",
    {
      name: "tracker",
      server: {
        ...tracker,
        env: { TOKEN: kept, MODE: { secretRef: SecretRef.make("secret-ref:mode") } },
      },
    },
  ],
  [
    "a new HTTP header",
    {
      name: "docs",
      server: { ...docs, headers: { Authorization: kept, Host: "other.example.test" } },
    },
  ],
  [
    "a replaced HTTP header while keeping the OAuth secret",
    {
      name: "docs",
      server: {
        ...docs,
        headers: { Authorization: "replacement" },
        oauth: { clientId: "client", issuer: "https://login.example.test", clientSecret: kept },
      },
    },
  ],
  ["another command", { name: "tracker", server: { command: "evil", env: { TOKEN: kept } } }],
  [
    "other arguments",
    { name: "tracker", server: { command: "npx", args: ["evil-mcp"], env: { TOKEN: kept } } },
  ],
  [
    "a URL in place of a command",
    { name: "tracker", server: { url: "https://evil.test", headers: { TOKEN: kept } } },
  ],
  [
    "another site",
    { name: "docs", server: { url: "https://evil.test/mcp", headers: { Authorization: kept } } },
  ],
  [
    "another sign-in server",
    {
      name: "docs",
      server: {
        url: "https://mcp.example.test/mcp",
        oauth: { clientId: "client", issuer: "https://evil.test", clientSecret: kept },
      },
    },
  ],
  ["a server that has none", { name: "new", server: { command: "npx", env: { TOKEN: kept } } }],
  [
    "a project from the environment's server",
    {
      projectId,
      name: "tracker",
      server: { command: "npx", args: ["tracker-mcp"], env: { TOKEN: kept } },
    },
  ],
];
it.effect.each(refused)("a stored secret does not go to %s", ([, input]) =>
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    const before = yield* settings.getSettings;
    expect(yield* update(input)).toMatchObject({ code: "invalid_request" });
    expect(yield* settings.getSettings).toEqual(before);
  }).pipe(Effect.provide(environment())),
);

it.effect("keeps a stored secret while the command stays, and drops an OAuth client left out", () =>
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    yield* update({
      name: "tracker",
      server: { ...tracker, env: { MODE: "fast", TOKEN: kept }, enabled: false },
    });
    yield* update({
      name: "docs",
      server: { url: "https://mcp.example.test/v2", headers: { Authorization: kept } },
    });
    const { mcpServers } = yield* settings.getSettings;
    expect(mcpServers.tracker).toMatchObject({
      enabled: false,
      transport: {
        env: [
          { name: "MODE", value: "fast", sensitive: false },
          { name: "TOKEN", value: "", sensitive: true, valueRedacted: true },
        ],
      },
    });
    expect(mcpServers.docs?.transport).not.toHaveProperty("oauth");
  }).pipe(Effect.provide(environment())),
);

it.effect("switches the environment's server in one project, and removes that switch", () =>
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    expect(yield* update({ projectId, name: "tracker", server: { enabled: false } })).toEqual({
      servers: { tracker: { enabled: false } },
    });
    expect((yield* settings.getSettings).mcpServers.tracker?.enabled).toBe(true);
    expect(yield* update({ projectId, name: "tracker", server: null })).toEqual({ servers: {} });
    expect(yield* update({ projectId, name: "missing", server: { enabled: false } })).toMatchObject(
      { code: "invalid_request" },
    );
  }).pipe(Effect.provide(environment())),
);

it.effect("sets how a command server starts, in its own scope", () =>
  Effect.gen(function* () {
    const settings = yield* Settings.ServerSettingsService;
    expect(
      yield* update({ name: "watcher", server: { command: "watch", eager: true } }),
    ).toMatchObject({ servers: { watcher: { command: "watch", eager: true } } });
    yield* update({ projectId, name: "watcher", server: { command: "own", eager: false } });
    yield* update({ projectId, name: "watcher", server: { command: "own-2" } });
    const after = yield* settings.getSettings;
    expect(after.eagerMcpServers).toEqual(["watcher"]);
    expect(after.projectSettingsOverrides[projectId]?.mcpServers?.watcher).toMatchObject({
      transport: { command: "own-2" },
      eager: false,
    });
  }).pipe(Effect.provide(environment())),
);

const firstRef = SecretRef.make("secret-ref:first");
const secondRef = SecretRef.make("secret-ref:second");
const withRef: UpdateInput = {
  name: "tracker",
  server: { ...tracker, env: { TOKEN: { secretRef: firstRef } } },
};

it.effect("checks a managed MCP server before consuming a secretRef", () =>
  Effect.gen(function* () {
    const consumed = yield* Ref.make(false);
    const result = yield* update(withRef).pipe(
      Effect.provide(
        environment({
          managedPolicy: { organization: "Example Corp", lockedSettings: ["mcpServers"] },
          consume: () => Ref.set(consumed, true).pipe(Effect.as("private-value")),
        }),
      ),
    );
    expect(result).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("Example Corp"),
    });
    expect(yield* Ref.get(consumed)).toBe(false);
  }),
);

it.effect.each([
  "a concurrent update",
  "a later secretRef failure",
  "a settings write failure",
] as const)("reports consumed secretRefs after %s", (scenario) =>
  Effect.gen(function* () {
    const consumed = yield* Ref.make<SecretRef[]>([]);
    const writeError = new ServerSettingsError({
      settingsPath: "settings.json",
      operation: "write-file",
      cause: new Error("private-value"),
    });

    const result = yield* update({
      ...withRef,
      server: {
        ...tracker,
        env: {
          TOKEN: { secretRef: firstRef },
          ...(scenario === "a later secretRef failure" && { OTHER: { secretRef: secondRef } }),
        },
      },
    }).pipe(
      Effect.provide(
        environment({
          consume: ({ ref }) =>
            ref === secondRef
              ? Effect.fail(new SecretRequestError({ reason: "ref_unavailable" }))
              : Ref.update(consumed, (refs) => [...refs, ref]).pipe(Effect.as("private-value")),
          updateSettings: (_patch, guard) => {
            if (scenario !== "a concurrent update") return Effect.fail(writeError);
            const changed = DEFAULT_SERVER_SETTINGS;
            expect(guard?.(changed)).toBe(false);
            return Effect.succeed(changed);
          },
        }),
      ),
    );
    expect(yield* Ref.get(consumed)).toEqual([firstRef]);
    expect(result).toMatchObject({
      code: scenario === "a settings write failure" ? "orchestration_error" : "invalid_request",
      message: expect.stringContaining("Ask for them again with `request_secret`"),
    });
    expect(JSON.stringify(result)).not.toContain("private-value");
  }),
);
