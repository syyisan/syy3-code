// @effect-diagnostics nodeBuiltinImport:off -- A pure, synchronous comparison.
import * as NodeUtil from "node:util";

import {
  linkOriginIsFenced,
  type OrchestrationV2ThreadShell,
  type ServerSettings,
} from "@t3tools/contracts";

import type { McpGatewayUpstream } from "./McpGateway.ts";
import { resolveAgentTools } from "./resolveAgentTools.ts";

/** Key order can differ between a read and a copy, and a field may be left out or undefined. */
const sameConfig = (left: unknown, right: unknown) =>
  NodeUtil.isDeepStrictEqual(JSON.parse(JSON.stringify(left)), JSON.parse(JSON.stringify(right)));

/**
 * Whether T3 may use its sign-ins for a thread. Work a link paired below full access started here
 * never does: it runs for another environment, not for the user who signed in.
 */
export const gatewayServesThread = (thread: Pick<OrchestrationV2ThreadShell, "linkOrigin">) =>
  thread.linkOrigin == null || !linkOriginIsFenced(thread.linkOrigin);

/**
 * Whether current settings still give a thread this server, configured exactly as it was routed
 * with. Routes are recorded when a session is prepared; settings and the thread's switches may
 * have changed since.
 */
export const gatewayStillAllows = (
  settings: ServerSettings,
  thread: Pick<OrchestrationV2ThreadShell, "projectId" | "toolOverrides" | "linkOrigin"> | null,
  upstream: McpGatewayUpstream,
): boolean => {
  if (thread === null || !gatewayServesThread(thread)) return false;
  const tools = resolveAgentTools(settings, thread.projectId, thread.toolOverrides);
  const server = tools.servers.find((candidate) => candidate.name === upstream.name);
  // The whole effective configuration, secrets included: a rotated or removed header or client
  // secret ends the route just as a new address does, so a route never outlives its credentials.
  // Compared as settings write it, so another default for a `${NAME}` ends the route too.
  return (
    server !== undefined &&
    (server.projectId ?? null) === (upstream.projectId ?? null) &&
    sameConfig(server.transport, upstream.configured ?? upstream.transport)
  );
};
