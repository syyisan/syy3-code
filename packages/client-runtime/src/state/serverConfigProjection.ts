import {
  worstHostPressureLevel,
  applyServerProviderDeltas,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@t3tools/contracts";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";

export interface ServerConfigProjection {
  readonly config: ServerConfig;
  readonly latestEvent: ServerConfigStreamEvent;
  readonly source: "cache" | "live";
}

/**
 * Published themes, usage-limit sources and host pressure are current machine
 * state, so a cache could restore a set the machine no longer reports.
 */
export function withoutEnvironmentThemes(config: ServerConfig): ServerConfig {
  if (
    config.environmentThemes === undefined &&
    config.usageLimitSources === undefined &&
    config.hostPressure === undefined
  ) {
    return config;
  }
  const {
    environmentThemes: _themes,
    usageLimitSources: _sources,
    hostPressure: _pressure,
    ...rest
  } = config;
  return rest;
}

/**
 * Provider pushes, reconnects, and settings writes resend unchanged data.
 * Reuse deep-equal objects so memoized UI can skip unchanged providers, models, and skills.
 */
export function reuseUnchanged<T>(previous: unknown, next: T): T {
  if (Object.is(previous, next)) return next;
  if (
    typeof previous !== "object" ||
    typeof next !== "object" ||
    previous === null ||
    next === null ||
    Array.isArray(previous) !== Array.isArray(next)
  ) {
    return next;
  }
  if (Array.isArray(next)) {
    const before = previous as ReadonlyArray<unknown>;
    let merged: Array<unknown> | undefined;
    const sameLength = before.length === next.length;
    for (let index = 0; index < next.length; index += 1) {
      const reused = reuseUnchanged(before[index], next[index]);
      if (merged !== undefined) {
        merged[index] = reused;
      } else if (!sameLength || !Object.is(reused, before[index])) {
        merged = next.slice();
        for (let copy = 0; copy < index; copy += 1) {
          merged[copy] = before[copy];
        }
        merged[index] = reused;
      }
    }
    return (merged === undefined ? (sameLength ? previous : next) : merged) as T;
  }
  // Decoded settings carry Durations, which are fresh instances on every push.
  if (Equal.isEqual(next)) return (Equal.equals(previous, next) ? previous : next) as T;
  if (
    Object.getPrototypeOf(previous) !== Object.prototype ||
    Object.getPrototypeOf(next) !== Object.prototype
  ) {
    return next;
  }
  const before = previous as Record<string, unknown>;
  const after = next as Record<string, unknown>;
  let beforeCount = 0;
  for (const key in before) {
    if (Object.hasOwn(before, key)) beforeCount += 1;
  }
  let afterCount = 0;
  let merged: Record<string, unknown> | undefined;
  for (const key in after) {
    if (!Object.hasOwn(after, key)) continue;
    afterCount += 1;
    const hasKey = Object.hasOwn(before, key);
    const reused = hasKey ? reuseUnchanged(before[key], after[key]) : after[key];
    if (merged !== undefined) {
      merged[key] = reused;
    } else if (!hasKey || !Object.is(reused, before[key])) {
      merged = {};
      for (const priorKey in after) {
        if (priorKey === key) break;
        if (Object.hasOwn(after, priorKey)) merged[priorKey] = before[priorKey];
      }
      merged[key] = reused;
    }
  }
  if (merged !== undefined) return merged as T;
  if (afterCount !== beforeCount) {
    const pruned: Record<string, unknown> = {};
    for (const key in after) {
      if (Object.hasOwn(after, key)) pruned[key] = before[key];
    }
    return pruned as T;
  }
  return previous as T;
}

type ServerProviders = ServerConfig["providers"];

/**
 * A provider sent with a catalog digest comes without its slash commands and skills. Keep the
 * lists this client holds, stale ones too, until it loads the lists the digest stands for.
 */
function withHeldProviderCatalogs(
  previous: ServerProviders | undefined,
  next: ServerProviders,
): ServerProviders {
  if (previous === undefined) return next;
  return next.map((provider) => {
    if (provider.catalogDigest === undefined || provider.loadedCatalogDigest !== undefined) {
      return provider;
    }
    const held = previous.find((candidate) => candidate.instanceId === provider.instanceId);
    if (held === undefined) return provider;
    return {
      ...provider,
      slashCommands: held.slashCommands,
      skills: held.skills,
      ...(held.loadedCatalogDigest === undefined
        ? {}
        : { loadedCatalogDigest: held.loadedCatalogDigest }),
    };
  });
}

export function applyServerConfigProjection(
  current: Option.Option<ServerConfigProjection>,
  event: ServerConfigStreamEvent,
): Option.Option<ServerConfigProjection> {
  switch (event.type) {
    case "snapshot": {
      // Wire snapshots never contain published themes. Keep the previous set
      // until the server sends its authoritative theme event.
      const carriedThemes = Option.isSome(current)
        ? current.value.config.environmentThemes
        : undefined;
      const carriedSources = Option.isSome(current)
        ? current.value.config.usageLimitSources
        : undefined;
      // A server without the event would never clear carried pressure.
      const heldPressure = Option.isSome(current) ? current.value.config.hostPressure : undefined;
      const carriedPressure =
        heldPressure !== undefined && event.config.environment.capabilities.hostPressure === true
          ? heldPressure
          : undefined;
      const config: ServerConfig = {
        ...event.config,
        providers: withHeldProviderCatalogs(
          Option.getOrUndefined(current)?.config.providers,
          event.config.providers,
        ),
        ...(carriedThemes === undefined ? {} : { environmentThemes: carriedThemes }),
        ...(carriedSources === undefined ? {} : { usageLimitSources: carriedSources }),
        ...(carriedPressure === undefined ? {} : { hostPressure: carriedPressure }),
      };
      return Option.some({
        // Every reconnect re-sends the whole config, usually unchanged apart from timestamps.
        config: Option.isSome(current) ? reuseUnchanged(current.value.config, config) : config,
        latestEvent: event,
        source: "live" as const,
      });
    }
    case "keybindingsUpdated":
      return Option.map(current, (projection) => ({
        config: {
          ...projection.config,
          keybindings: event.payload.keybindings,
          issues: event.payload.issues,
        },
        latestEvent: event,
        source: "live",
      }));
    case "providerStatuses":
    case "providerStatusDeltas":
      return Option.map(current, (projection) => {
        const previous = projection.config.providers;
        const providers =
          event.type === "providerStatuses"
            ? event.payload.providers
            : applyServerProviderDeltas(previous, event.payload.providers);
        return {
          config: {
            ...projection.config,
            providers: reuseUnchanged(previous, withHeldProviderCatalogs(previous, providers)),
            // Servers without inference servers omit the field; keep what the snapshot said.
            ...(event.type === "providerStatusDeltas" ||
            event.payload.inferenceServers === undefined
              ? {}
              : {
                  inferenceServers: reuseUnchanged(
                    projection.config.inferenceServers,
                    event.payload.inferenceServers,
                  ),
                }),
          },
          latestEvent: event,
          source: "live",
        };
      });
    case "settingsUpdated":
      return Option.map(current, (projection) => {
        const settings = reuseUnchanged(projection.config.settings, event.payload.settings);
        return {
          config:
            settings === projection.config.settings
              ? projection.config
              : { ...projection.config, settings },
          latestEvent: event,
          source: "live",
        };
      });
    case "environmentThemesUpdated":
      return Option.map(current, (projection) => ({
        config: {
          ...projection.config,
          // Kept when empty: undefined means the theme event has not arrived yet.
          environmentThemes: event.payload.themes,
        },
        latestEvent: event,
        source: "live",
      }));
    case "hostPressureUpdated":
      return Option.flatMap(current, (projection) => {
        // The same projection, so screens do not re-render, but still Some so the
        // session records this `none` and replays it to subscribers holding a warning.
        const calm = worstHostPressureLevel(event.payload) === "none";
        if (calm && projection.config.hostPressure === undefined) return current;
        const { hostPressure: _previous, ...config } = projection.config;
        return Option.some({
          config: calm
            ? config
            : {
                ...config,
                hostPressure: reuseUnchanged(projection.config.hostPressure, event.payload),
              },
          latestEvent: event,
          source: "live",
        });
      });
    case "usageLimitSourcesUpdated":
      return Option.flatMap(current, (projection) => {
        const previous = projection.config.usageLimitSources;
        if (event.payload.sources.length === 0) {
          // Omit rather than set undefined, so a reconnect snapshot still reuses this config.
          if (!Object.hasOwn(projection.config, "usageLimitSources")) return current;
          const { usageLimitSources: _previous, ...config } = projection.config;
          return Option.some({ config, latestEvent: event, source: "live" });
        }
        const usageLimitSources = reuseUnchanged(previous, event.payload.sources);
        if (usageLimitSources === previous) return current;
        return Option.some({
          config: { ...projection.config, usageLimitSources },
          latestEvent: event,
          source: "live",
        });
      });
  }
}
