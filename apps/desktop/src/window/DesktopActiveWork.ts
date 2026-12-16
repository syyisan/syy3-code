import { bootstrapRemoteBearerSession } from "@t3tools/client-runtime/authorization";
import {
  OrchestrationActiveWorkSummary,
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type OrchestrationActiveWorkSummary as OrchestrationActiveWorkSummaryValue,
} from "@t3tools/contracts";
import { currentDesktopBootstrapToken } from "@t3tools/shared/desktopBootstrapToken";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Mac from "effect/crypto/Mac";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientRequest } from "effect/http";

import { makeComponentLogger } from "../app/DesktopObservability.ts";
import type * as DesktopBackendPool from "../backend/DesktopBackendPool.ts";
import type * as DesktopLocalEnvironmentAuth from "../backend/DesktopLocalEnvironmentAuth.ts";
import { APP_NAME } from "@t3tools/shared/appIdentity";

export type DesktopActiveWorkSummary = OrchestrationActiveWorkSummaryValue;

export const EMPTY_ACTIVE_WORK: DesktopActiveWorkSummary = {
  activeRuns: 0,
  activeWorkflows: 0,
  pendingScheduledTasks: 0,
};

export function hasDesktopActiveWork(summary: DesktopActiveWorkSummary): boolean {
  return summary.activeRuns > 0 || summary.activeWorkflows > 0 || summary.pendingScheduledTasks > 0;
}

const ACTIVE_WORK_REQUEST_TIMEOUT = Duration.millis(1_500);
const ACTIVE_WORK_PATH = "/api/orchestration/active-work";
const decodeActiveWorkSummary = Schema.decodeUnknownEffect(OrchestrationActiveWorkSummary);
const { logWarning: logActiveWorkWarning } = makeComponentLogger("desktop-active-work");

export class DesktopActiveWork extends Context.Service<
  DesktopActiveWork,
  {
    readonly check: Effect.Effect<DesktopActiveWorkSummary>;
    readonly setChecker: (checker: Effect.Effect<DesktopActiveWorkSummary>) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/window/DesktopActiveWork") {}

const make = Effect.fn("desktop.activeWork.make")(function* (
  initial: Effect.Effect<DesktopActiveWorkSummary>,
) {
  const checkerRef = yield* Ref.make(initial);
  return DesktopActiveWork.of({
    check: Effect.flatten(Ref.get(checkerRef)).pipe(Effect.withSpan("desktop.activeWork.check")),
    setChecker: Effect.fn("desktop.activeWork.setChecker")(function* (checker) {
      yield* Ref.set(checkerRef, checker);
    }),
  });
});

export const layer = Layer.effect(DesktopActiveWork, make(Effect.succeed(EMPTY_ACTIVE_WORK)));

export const layerTest = (
  check: DesktopActiveWorkSummary | Effect.Effect<DesktopActiveWorkSummary> = EMPTY_ACTIVE_WORK,
) => Layer.effect(DesktopActiveWork, make(Effect.isEffect(check) ? check : Effect.succeed(check)));

interface CachedBackendToken {
  readonly httpBaseUrl: string;
  readonly token: string;
}

/**
 * Builds an on-demand checker that queries every ready desktop-managed backend
 * (primary local and any WSL instance) for active turns, workflows, and pending
 * scheduled tasks. Fails open per backend so a stalled server never blocks close.
 */
export const makeBackendPoolActiveWorkChecker = Effect.fn(
  "desktop.activeWork.makeBackendPoolChecker",
)(function* (input: {
  readonly pool: DesktopBackendPool.DesktopBackendPool["Service"];
  readonly localAuth: DesktopLocalEnvironmentAuth.DesktopLocalEnvironmentAuth["Service"];
}) {
  const httpClient = yield* HttpClient.HttpClient;
  const mac = yield* Mac.Mac;
  const cachedTokens = yield* Ref.make(new Map<string, CachedBackendToken>());

  const mintInstanceToken = Effect.fn("desktop.activeWork.mintInstanceToken")(function* (
    instance: DesktopBackendPool.DesktopBackendInstance,
    config: {
      readonly httpBaseUrl: URL;
      readonly bootstrap: {
        readonly desktopBootstrapSecret?: string | undefined;
        readonly desktopBootstrapToken?: string | undefined;
      };
    },
  ) {
    const credential =
      config.bootstrap.desktopBootstrapSecret === undefined
        ? config.bootstrap.desktopBootstrapToken
        : yield* currentDesktopBootstrapToken(
            config.bootstrap.desktopBootstrapSecret,
            yield* Clock.currentTimeMillis,
          ).pipe(Effect.provideService(Mac.Mac, mac));
    if (!credential) {
      return Option.none<string>();
    }
    const session = yield* bootstrapRemoteBearerSession({
      httpBaseUrl: config.httpBaseUrl.href,
      credential,
      clientMetadata: {
        label: `${APP_NAME} Desktop`,
        deviceType: "desktop",
      },
    }).pipe(Effect.provideService(HttpClient.HttpClient, httpClient));
    yield* Ref.update(cachedTokens, (current) => {
      const next = new Map(current);
      next.set(instance.id, {
        httpBaseUrl: config.httpBaseUrl.href,
        token: session.access_token,
      });
      return next;
    });
    return Option.some(session.access_token);
  });

  const resolveBearerToken = Effect.fn("desktop.activeWork.resolveBearerToken")(function* (
    instance: DesktopBackendPool.DesktopBackendInstance,
    config: {
      readonly httpBaseUrl: URL;
      readonly bootstrap: {
        readonly desktopBootstrapSecret?: string | undefined;
        readonly desktopBootstrapToken?: string | undefined;
      };
    },
    forceRefresh: boolean,
  ) {
    if (instance.id === PRIMARY_LOCAL_ENVIRONMENT_ID && !forceRefresh) {
      const primaryToken = yield* input.localAuth.getBearerToken.pipe(Effect.option);
      if (Option.isSome(primaryToken)) {
        return primaryToken;
      }
    }
    if (!forceRefresh) {
      const cached = (yield* Ref.get(cachedTokens)).get(instance.id);
      if (cached !== undefined && cached.httpBaseUrl === config.httpBaseUrl.href) {
        return Option.some(cached.token);
      }
    }
    return yield* mintInstanceToken(instance, config);
  });

  const queryInstance = Effect.fn("desktop.activeWork.queryInstance")(function* (
    instance: DesktopBackendPool.DesktopBackendInstance,
  ): Effect.fn.Return<DesktopActiveWorkSummary> {
    const snapshot = yield* instance.snapshot;
    if (!snapshot.ready) {
      return EMPTY_ACTIVE_WORK;
    }
    const configOption = yield* instance.currentConfig;
    if (Option.isNone(configOption)) {
      return EMPTY_ACTIVE_WORK;
    }
    const config = configOption.value;
    const url = new URL(ACTIVE_WORK_PATH, config.httpBaseUrl).href;

    const fetchWithToken = Effect.fn("desktop.activeWork.fetchWithToken")(function* (
      bearerToken: string,
    ) {
      const response = yield* httpClient.execute(
        HttpClientRequest.get(url).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${bearerToken}`),
        ),
      );
      if (response.status === 401) {
        return { _tag: "Unauthorized" as const };
      }
      if (response.status < 200 || response.status >= 300) {
        return { _tag: "Failed" as const, status: response.status };
      }
      const summary = yield* response.json.pipe(Effect.flatMap(decodeActiveWorkSummary));
      return { _tag: "Ok" as const, summary };
    });

    const attempt = Effect.gen(function* () {
      const tokenOption = yield* resolveBearerToken(instance, config, false);
      if (Option.isNone(tokenOption)) {
        return EMPTY_ACTIVE_WORK;
      }
      const first = yield* fetchWithToken(tokenOption.value);
      if (first._tag === "Ok") {
        return first.summary;
      }
      if (first._tag === "Unauthorized") {
        const refreshed = yield* resolveBearerToken(instance, config, true);
        if (Option.isNone(refreshed)) {
          return EMPTY_ACTIVE_WORK;
        }
        const retry = yield* fetchWithToken(refreshed.value);
        return retry._tag === "Ok" ? retry.summary : EMPTY_ACTIVE_WORK;
      }
      return EMPTY_ACTIVE_WORK;
    });

    return yield* attempt.pipe(
      Effect.timeout(ACTIVE_WORK_REQUEST_TIMEOUT),
      Effect.catch((error) =>
        logActiveWorkWarning("failed to query backend active work before window close", {
          instanceId: instance.id,
          error: error instanceof Error ? error.message : String(error),
        }).pipe(Effect.as(EMPTY_ACTIVE_WORK)),
      ),
    );
  });

  return Effect.gen(function* () {
    const instances = yield* input.pool.list;
    const summaries = yield* Effect.forEach(instances, queryInstance, {
      concurrency: "unbounded",
    });
    return summaries.reduce<DesktopActiveWorkSummary>(
      (total, current) => ({
        activeRuns: total.activeRuns + current.activeRuns,
        activeWorkflows: total.activeWorkflows + current.activeWorkflows,
        pendingScheduledTasks: total.pendingScheduledTasks + current.pendingScheduledTasks,
      }),
      EMPTY_ACTIVE_WORK,
    );
  });
});
