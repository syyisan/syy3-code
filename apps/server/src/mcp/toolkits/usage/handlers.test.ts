import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderUsageReadResult,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { McpSchema, McpServer } from "effect/ai";

import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import { UsageToolkit } from "./tools.ts";

const local = EnvironmentId.make("environment-local");
const remote = EnvironmentId.make("environment-linked");
const checkedAt = "2026-11-20T10:00:00.000Z";
const driver = ProviderDriverKind.make("claudeAgent");
const instanceId = ProviderInstanceId.make("local-claude");
const remoteResult = {
  providers: [
    {
      providerInstanceId: ProviderInstanceId.make("linked-codex"),
      driverKind: ProviderDriverKind.make("codex"),
      displayName: "Codex",
      fetchedAt: null,
      status: "unavailable",
      reason: "notCached",
    },
  ],
} satisfies ProviderUsageReadResult;

const layer = McpHttpServer.layerUsageRegistration.pipe(
  Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
  Layer.provide(
    Layer.mock(ProviderRegistry.ProviderRegistry)({
      getProviders: Effect.succeed([
        {
          driver,
          instanceId,
          enabled: true,
          installed: true,
          version: null,
          status: "ready",
          auth: { status: "authenticated" },
          checkedAt,
          models: [],
          skills: [],
          slashCommands: [],
          usageLimits: {
            checkedAt,
            windows: [{ id: "5h", kind: "session", label: "5-hour", usedPercent: 30 }],
          },
        },
      ]),
    }),
  ),
  Layer.provide(
    Layer.mock(PeerForwarding.PeerForwarding)({
      call: (_scope, tool, environmentId, input) =>
        Effect.sync(() => {
          expect(tool).toBe(UsageToolkit.tools.syy3_usage_read);
          expect(environmentId).toBe(remote);
          expect(input).toEqual({ environmentId: remote });
          return remoteResult as never;
        }),
    }),
  ),
);

it.effect("registers a read-only usage tool and routes calls to the selected environment", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const own = yield* server.callTool({ name: "syy3_usage_read", arguments: {} });
    expect(own.isError).toBe(false);
    expect(own.structuredContent).toEqual({
      providers: [
        {
          providerInstanceId: instanceId,
          driverKind: driver,
          displayName: "Claude",
          fetchedAt: checkedAt,
          status: "available",
          windows: [
            { kind: "session", remainingPercent: 70, resetsAt: null, windowDurationMins: null },
          ],
        },
      ],
    });

    const linked = yield* server.callTool({
      name: "syy3_usage_read",
      arguments: { environmentId: remote },
    });
    expect(linked.isError).toBe(false);
    expect(linked.structuredContent).toEqual(remoteResult);
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, {
      environmentId: local,
      requestNamespace: "client:test",
      thread: undefined,
      client: { sessionId: "test", label: "MCP test", access: "read-only" },
      capabilities: new Set<McpInvocationContext.McpCapability>(["orchestration"]),
      issuedAt: 1,
    }),
    Effect.provideService(McpSchema.McpServerClient, {
      clientId: 1,
      protocolVersion: "2025-06-18",
      clientCapabilities: {},
      clientInfo: { name: "usage-test", version: "1" },
      initializePayload: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "usage-test", version: "1" },
      },
      getClient: Effect.die("unused"),
    }),
    Effect.provide(layer),
  ),
);
