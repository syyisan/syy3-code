import {
  PROVIDER_DISPLAY_NAMES,
  type ProviderUsageReadResult,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";

import * as ProviderRegistry from "./ProviderRegistry.ts";

const supportedDrivers = new Set([
  "antigravity",
  "claudeAgent",
  "codex",
  "cursor",
  "grok",
  "opencode",
]);

const antigravityFamilies = new Map([
  ["gemini", "Gemini"],
  ["gemini-argon", "Gemini Argon"],
  ["gemini-carbon", "Gemini Carbon"],
  ["3p", "Claude & GPT (shared)"],
]);

// Only known bucket IDs are safe to expose to models. CLI labels can contain free text.
function antigravityWindowIdentity(id: string) {
  const separator = id.lastIndexOf("-");
  const family = antigravityFamilies.get(id.slice(0, separator));
  const period = id.slice(separator + 1);
  if (family && (period === "5h" || period === "weekly")) {
    return { id, label: `${family} · ${period === "5h" ? "5-hour" : "Weekly"}` };
  }
  return {};
}

const summarize = (provider: ServerProvider): ProviderUsageReadResult["providers"][number] => {
  const { instanceId, driver, auth, usageLimits } = provider;
  const identity = {
    providerInstanceId: instanceId,
    driverKind: driver,
    displayName: PROVIDER_DISPLAY_NAMES[driver] ?? driver,
    fetchedAt: usageLimits?.checkedAt ?? null,
  };
  if (driver === "codex" && auth.subscriptionSharing && !usageLimits?.windows.length)
    return { ...identity, status: "unavailable", reason: "managedSubscription" };
  if (!supportedDrivers.has(driver))
    return { ...identity, status: "unavailable", reason: "unsupported" };
  if (!usageLimits) return { ...identity, status: "unavailable", reason: "notCached" };
  if (usageLimits.unavailable)
    return { ...identity, status: "unavailable", reason: usageLimits.unavailable.reason };
  if (usageLimits.windows.length === 0)
    return { ...identity, status: "unavailable", reason: "noLimitWindows" };

  return {
    ...identity,
    status: "available",
    windows: usageLimits.windows.map(({ id, kind, usedPercent, resetsAt, windowDurationMins }) => ({
      ...(driver === "antigravity" ? antigravityWindowIdentity(id) : {}),
      kind,
      remainingPercent: Math.round((100 - usedPercent) * 10) / 10,
      resetsAt: resetsAt ?? null,
      windowDurationMins: windowDurationMins ?? null,
    })),
  };
};

/**
 * Reads that start a provider's CLI give up after 25 seconds. This covers a usual one and stays
 * far below the 60 seconds after which common MCP clients drop a call.
 */
export const USAGE_READ_WAIT = "20 seconds";

export class ProviderUsageService extends Context.Service<
  ProviderUsageService,
  { readonly read: () => Effect.Effect<ProviderUsageReadResult> }
>()("t3/provider/ProviderUsageService") {}

const make = Effect.gen(function* () {
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const scope = yield* Effect.scope;
  const read = Effect.fn("ProviderUsageService.read")(function* () {
    // Every thread may work in the background with no client open, where the cache goes stale.
    // A slow read still finishes, for the next caller.
    const refreshing = yield* registry.refreshStaleUsage.pipe(Effect.forkIn(scope));
    yield* Fiber.await(refreshing).pipe(Effect.timeoutOption(USAGE_READ_WAIT));
    const providers = yield* registry.getProviders;
    return { providers: providers.map(summarize) };
  });
  return ProviderUsageService.of({ read });
});

export const layer = Layer.effect(ProviderUsageService, make);
