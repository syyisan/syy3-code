import { EnvironmentId } from "@t3tools/contracts";
import { REMOTE_TRANSPORT_NOT_ALLOWED_CODE } from "@t3tools/shared/remoteTransport";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import { TestClock } from "effect/testing";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as RpcSession from "../rpc/session.ts";
import { BearerConnectionProfile, type ConnectionCatalogEntry } from "./catalog.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  SshConnectionTarget,
  type PreparedConnection,
} from "./model.ts";
import * as ConnectionResolver from "./resolver.ts";
import { connectionRouteId } from "./routes.ts";

const sshTarget = (connectionId: string) =>
  new SshConnectionTarget({
    environmentId: EnvironmentId.make("environment-1"),
    label: "Test environment",
    connectionId,
  });

const ENTRY: ConnectionCatalogEntry = {
  target: sshTarget("ssh-first"),
  profile: Option.none(),
  enabled: true,
  alternateRoutes: [{ target: sshTarget("ssh-second"), profile: Option.none() }],
};

describe("ConnectionDriver", () => {
  it.effect("reports preparing before each route it prepares", () =>
    Effect.gen(function* () {
      const stages = yield* Ref.make<ReadonlyArray<string>>([]);
      const driver = yield* ConnectionDriver.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ConnectionResolver.ConnectionResolver)({
              prepare: (entry) =>
                Effect.succeed({
                  environmentId: entry.target.environmentId,
                  label: entry.target.label,
                  httpBaseUrl: "http://127.0.0.1:1",
                  socketUrl: "ws://127.0.0.1:1/ws",
                  httpAuthorization: null,
                  target: entry.target,
                } satisfies PreparedConnection),
            }),
            Layer.mock(RpcSession.RpcSessionFactory)({
              connect: () =>
                Effect.fail(
                  new ConnectionTransientError({ reason: "transport", detail: "Socket closed." }),
                ),
            }),
            Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({}),
            // SSH routes have no HTTP check, so the driver never sends a request.
            FetchHttpClient.layer,
          ),
        ),
      );

      yield* driver
        .connect(ENTRY, (progress) => Ref.update(stages, (all) => [...all, progress.stage]))
        .pipe(Effect.scoped, Effect.flip);

      expect(yield* Ref.get(stages)).toEqual([
        "preparing",
        "preparing",
        "opening",
        "preparing",
        "opening",
      ]);
    }),
  );

  it.effect("a silent route's network failure does not hide an answered route's refusal", () =>
    Effect.gen(function* () {
      const refused = new ConnectionBlockedError({
        reason: "authentication",
        hop: "server",
        detail: "Session token revoked.",
      });
      const attempted: Array<string> = [];
      const error = yield* ConnectionDriver.connectOverRoutes(
        ENTRY,
        (route) =>
          Effect.succeed<ConnectionDriver.RouteCheck>(
            route.target === ENTRY.target ? "answered" : "silent",
          ),
        (route) => {
          attempted.push(route.target.label);
          return route.target === ENTRY.target
            ? Effect.fail(refused)
            : Effect.fail(
                new ConnectionTransientError({ reason: "transport", detail: "Timed out." }),
              );
        },
      ).pipe(Effect.scoped, Effect.flip);

      // A refusal does not retry, so the silent route still gets its chance to connect.
      expect(attempted).toHaveLength(2);
      expect(error).toBe(refused);
    }),
  );

  describe("a LAN route saved above a tailnet route", () => {
    const environment = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };
    const route = (connectionId: string, address: string) => ({
      target: new BearerConnectionTarget({ ...environment, connectionId }),
      profile: Option.some(
        new BearerConnectionProfile({
          ...environment,
          connectionId,
          httpBaseUrl: `http://${address}:3773`,
          wsBaseUrl: `ws://${address}:3773`,
        }),
      ),
    });
    const lan = route("lan", "192.168.1.60");
    const tailnet = route("tailnet", "100.101.102.60");
    const relay = { target: new RelayConnectionTarget(environment), profile: Option.none() };

    it.effect.each([
      {
        name: "waits only briefly for a silent LAN once the tailnet answered",
        lanAnswersMs: 2_500,
        lanCheck: "silent",
        tailnetCheck: "answered",
        connected: tailnet,
        atMs: 200,
      },
      {
        name: "still prefers a LAN that answers just behind the tailnet",
        lanAnswersMs: 160,
        lanCheck: "answered",
        tailnetCheck: "answered",
        connected: lan,
        atMs: 160,
      },
      {
        name: "keeps the full head start while no farther direct route answered",
        lanAnswersMs: 450,
        lanCheck: "answered",
        tailnetCheck: "silent",
        connected: lan,
        atMs: 450,
      },
    ] as const)("$name", ({ lanAnswersMs, lanCheck, tailnetCheck, connected, atMs }) =>
      Effect.gen(function* () {
        const connecting = yield* ConnectionDriver.connectOverRoutes(
          { ...lan, enabled: true, alternateRoutes: [tailnet, relay] },
          (candidate) => {
            if (candidate.target === relay.target) return Effect.succeed("unchecked" as const);
            return candidate.target === lan.target
              ? Effect.sleep(lanAnswersMs).pipe(Effect.as(lanCheck))
              : Effect.sleep(100).pipe(Effect.as(tailnetCheck));
          },
          (candidate) =>
            Clock.currentTimeMillis.pipe(
              Effect.map((connectedAtMs) => ({
                prepared: { target: candidate.target } as PreparedConnection,
                session: { connectedAtMs } as unknown as RpcSession.RpcSession,
              })),
            ),
        ).pipe(Effect.scoped, Effect.forkChild);

        yield* TestClock.adjust(3_000);
        const lease = yield* Fiber.join(connecting);

        expect(lease.prepared.target).toBe(connected.target);
        expect(lease.session).toEqual({ connectedAtMs: atMs });
      }),
    );
  });

  describe("several routes", () => {
    const environment = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };
    const route = (connectionId: string, host: string, scheme: "http" | "https" = "http") => ({
      target: new BearerConnectionTarget({ ...environment, connectionId }),
      profile: Option.some(
        new BearerConnectionProfile({
          ...environment,
          connectionId,
          httpBaseUrl: `${scheme}://${host}:3773`,
          wsBaseUrl: `${scheme === "https" ? "wss" : "ws"}://${host}:3773`,
        }),
      ),
    });
    const work = route("work", "10.0.0.60");
    const home = route("home", "192.168.1.60");
    const tailnet = route("tailnet", "100.101.102.60");
    const secure = route("secure", "100.101.102.60", "https");
    const unreachable = new ConnectionTransientError({
      reason: "transport",
      detail: "Timed out.",
    });
    const connect = (
      routes: readonly [typeof work, ...Array<typeof work>],
      answers: Record<string, number | undefined>,
      silentRouteOffset?: number,
    ) =>
      Effect.gen(function* () {
        const dialed: Array<string> = [];
        const [first, ...alternateRoutes] = routes;
        const connecting = yield* ConnectionDriver.connectOverRoutes(
          { ...first, enabled: true, alternateRoutes },
          (candidate) => {
            const answersAt = answers[connectionRouteId(candidate.target)];
            return answersAt === undefined
              ? Effect.sleep(2_500).pipe(Effect.as("silent" as const))
              : Effect.sleep(answersAt).pipe(Effect.as("answered" as const));
          },
          (candidate) => {
            const id = connectionRouteId(candidate.target);
            dialed.push(id);
            if (answers[id] === undefined) return Effect.fail(unreachable);
            return Clock.currentTimeMillis.pipe(
              Effect.map((connectedAtMs) => ({
                prepared: { target: candidate.target } as PreparedConnection,
                session: { connectedAtMs } as unknown as RpcSession.RpcSession,
              })),
            );
          },
          silentRouteOffset,
        ).pipe(Effect.scoped, Effect.result, Effect.forkChild);
        yield* TestClock.adjust(10_000);
        const result = yield* Fiber.join(connecting);
        return { dialed, result };
      });

    // Connecting to the later route would mean moving back a minute later.
    it.effect.each([
      { name: "tailnet HTTPS, tailnet", routes: [secure, tailnet], firstMs: 400, secondMs: 200 },
      { name: "LAN, LAN", routes: [work, home], firstMs: 400, secondMs: 200 },
      { name: "late LAN, LAN", routes: [work, home], firstMs: 620, secondMs: 610 },
      { name: "late LAN, tailnet", routes: [work, tailnet], firstMs: 620, secondMs: 610 },
      {
        name: "late tailnet HTTPS, tailnet",
        routes: [secure, tailnet],
        firstMs: 620,
        secondMs: 610,
      },
      {
        name: "later tailnet HTTPS, tailnet",
        routes: [secure, tailnet],
        firstMs: 900,
        secondMs: 700,
      },
    ] as const)("the saved order wins over a sooner answer: $name", (input) =>
      Effect.gen(function* () {
        const [first, second] = input.routes;
        const firstId = connectionRouteId(first.target);
        const { dialed, result } = yield* connect([first, second], {
          [firstId]: input.firstMs,
          [connectionRouteId(second.target)]: input.secondMs,
        });
        expect(dialed).toEqual([firstId]);
        expect(Result.getOrThrow(result).session).toEqual({ connectedAtMs: input.firstMs });
      }),
    );

    it.effect(
      "a dead route holds back a late answer for one more head start, not its whole check",
      () =>
        Effect.gen(function* () {
          const { dialed, result } = yield* connect([work, tailnet], { tailnet: 700 });
          expect(dialed).toEqual(["tailnet"]);
          expect(Result.getOrThrow(result).session).toEqual({ connectedAtMs: 1_200 });
        }),
    );

    it.effect("each retry starts at the next silent route", () =>
      Effect.gen(function* () {
        const firstDialed = yield* Effect.forEach([0, 1, 2, 3], (silentRouteOffset) =>
          connect([work, home, tailnet], {}, silentRouteOffset).pipe(
            Effect.map(({ dialed }) => dialed),
          ),
        );
        expect(firstDialed).toEqual([["work"], ["home"], ["tailnet"], ["work"]]);
      }),
    );
  });

  describe("publish-only relay", () => {
    const environment = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };
    const relay = {
      target: new RelayConnectionTarget(environment),
      profile: Option.none(),
      failure: new ConnectionBlockedError({
        reason: "permission",
        hop: "tunnel",
        failureCause: "tunnel_not_enabled",
        detail: "The host only publishes activity.",
      }),
    };
    const unlinkedRelay = {
      ...relay,
      failure: new ConnectionBlockedError({
        reason: "permission",
        hop: "relay",
        failureCause: "not_linked",
        detail: "The host is not linked to Remote Connect.",
      }),
    };
    const unreachable = {
      target: new BearerConnectionTarget({ ...environment, connectionId: "unreachable" }),
      profile: Option.none(),
      failure: new ConnectionTransientError({
        reason: "transport",
        detail: "The host is restarting.",
      }),
    };
    const refused = {
      target: new BearerConnectionTarget({ ...environment, connectionId: "refused" }),
      profile: Option.none(),
      failure: new ConnectionBlockedError({
        reason: "authentication",
        hop: "server",
        detail: "Session token revoked.",
      }),
    };

    const transportRefused = (connectionId: string) => ({
      target: new BearerConnectionTarget({ ...environment, connectionId }),
      profile: Option.none(),
      failure: new ConnectionBlockedError({
        reason: "configuration",
        hop: "server",
        failureCause: "transport_not_allowed",
        detail: "The host only accepts private transports.",
      }),
    });
    const lanRefused = transportRefused("lan");

    it.effect.each([
      {
        name: "allows retries when one route's transport is refused and another is unreachable",
        primary: lanRefused,
        alternates: [unreachable],
        expected: unreachable.failure,
      },
      {
        name: "allows retries when the unreachable route comes before the refused transport",
        primary: unreachable,
        alternates: [lanRefused, relay],
        expected: unreachable.failure,
      },
      {
        name: "keeps the transport refusal when the host refuses every route's transport",
        primary: lanRefused,
        alternates: [transportRefused("tunnel")],
        expected: lanRefused.failure,
      },
      {
        name: "keeps a host's refusal of this device over a refused transport",
        primary: lanRefused,
        alternates: [refused],
        expected: refused.failure,
      },
      {
        name: "keeps the refusal when relay is the only route",
        primary: relay,
        alternates: [],
        expected: relay.failure,
      },
      {
        name: "allows retries when a direct route cannot reach the host",
        primary: unreachable,
        alternates: [relay],
        expected: unreachable.failure,
      },
      {
        name: "allows retries when the relay refuses for another reason",
        primary: unreachable,
        alternates: [unlinkedRelay],
        expected: unreachable.failure,
      },
      {
        name: "keeps a direct route's host refusal when a second direct route is unreachable",
        primary: refused,
        alternates: [unreachable, relay],
        expected: refused.failure,
      },
    ])("$name", ({ primary, alternates, expected }) =>
      Effect.gen(function* () {
        const routes = [primary, ...alternates];
        const error = yield* ConnectionDriver.connectOverRoutes(
          {
            target: primary.target,
            profile: primary.profile,
            enabled: true,
            alternateRoutes: alternates,
          },
          (route) =>
            Effect.succeed<ConnectionDriver.RouteCheck>(
              route.target === relay.target
                ? "unchecked"
                : route.target === lanRefused.target
                  ? "answered"
                  : "silent",
            ),
          (route) => Effect.fail(routes.find(({ target }) => target === route.target)!.failure),
        ).pipe(Effect.scoped, Effect.flip);

        expect(error).toBe(expected);
      }),
    );

    it.effect("still tries a later silent direct route after the first one fails", () =>
      Effect.gen(function* () {
        const usable = new BearerConnectionTarget({ ...environment, connectionId: "usable" });
        const connection = {
          prepared: { target: usable } as PreparedConnection,
          session: {} as RpcSession.RpcSession,
        };
        const lease = yield* ConnectionDriver.connectOverRoutes(
          {
            target: unreachable.target,
            profile: Option.none(),
            enabled: true,
            alternateRoutes: [{ target: usable, profile: Option.none() }, relay],
          },
          (route) =>
            Effect.succeed<ConnectionDriver.RouteCheck>(
              route.target === relay.target ? "unchecked" : "silent",
            ),
          (route) =>
            route.target === usable
              ? Effect.succeed(connection)
              : Effect.fail(route.target === relay.target ? relay.failure : unreachable.failure),
        ).pipe(Effect.scoped);

        expect(lease.prepared).toBe(connection.prepared);
      }),
    );
  });

  describe("direct-header bearer handshake diagnosis", () => {
    const environmentId = EnvironmentId.make("environment-1");
    const target = new BearerConnectionTarget({
      environmentId,
      label: "Mac mini",
      connectionId: "bearer-1",
    });
    const entry: ConnectionCatalogEntry = {
      target,
      profile: Option.none(),
      enabled: true,
      alternateRoutes: [],
    };
    const transportFailure = new ConnectionTransientError({
      reason: "transport",
      detail: "Mac mini could not establish a WebSocket connection.",
      hop: "server",
      via: "direct",
    });

    const makeDriverLayer = (input: {
      readonly socketHeaders?: Readonly<Record<string, string>>;
      readonly fetchResponse: () => Promise<Response>;
      readonly primary?: PrimaryConnectionTarget;
    }) => {
      const fetchCalls: Array<string> = [];
      const prepared: PreparedConnection = {
        environmentId,
        label: "Mac mini",
        httpBaseUrl: "https://host.example.test",
        socketUrl: "wss://host.example.test/ws",
        ...(input.socketHeaders ? { socketHeaders: input.socketHeaders } : {}),
        httpAuthorization: input.primary ? null : { _tag: "Bearer", token: "legacy-bearer-token" },
        target: input.primary ?? target,
      };
      const layer = ConnectionDriver.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ConnectionResolver.ConnectionResolver, {
              prepare: () => Effect.succeed(prepared),
              prepareForUpdate: () => Effect.die("unused"),
            }),
            Layer.succeed(RpcSession.RpcSessionFactory, {
              connect: () =>
                Effect.succeed({
                  ready: Effect.fail(transportFailure),
                } as unknown as RpcSession.RpcSession),
            }),
            Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
              authorizeBearer: () => Effect.die("unused"),
              rememberCheckedDescriptor: () => Effect.void,
              authorizeDpop: () => Effect.die("unused"),
              authorizeDirectDpop: () => Effect.die("unused"),
              authorizeDirectDpopHttp: () => Effect.die("unused"),
              authorizeDpopHttp: () => Effect.die("unused"),
              renewDpopBeforeExpiry: () => Effect.void,
            }),
            FetchHttpClient.layer.pipe(
              Layer.provide(
                Layer.succeed(FetchHttpClient.Fetch, (url) => {
                  fetchCalls.push(String(url));
                  return input.fetchResponse();
                }),
              ),
            ),
          ),
        ),
      );
      return { layer, fetchCalls };
    };

    it.effect.each([
      { credentialFailureReason: "session_expired", expectedCause: "session_expired" },
      { credentialFailureReason: "session_revoked", expectedCause: "session_revoked" },
    ] as const)(
      "probes /api/auth/websocket-ticket/rpc on direct-header bearer handshake failure ($credentialFailureReason)",
      ({ credentialFailureReason, expectedCause }) =>
        Effect.gen(function* () {
          const { layer, fetchCalls } = makeDriverLayer({
            socketHeaders: { authorization: "Bearer legacy-bearer-token" },
            fetchResponse: () =>
              Promise.resolve(
                Response.json(
                  {
                    _tag: "EnvironmentAuthInvalidError",
                    code: "auth_invalid",
                    reason: "invalid_credential",
                    credentialFailureReason,
                    traceId: `trace-${credentialFailureReason}`,
                  },
                  { status: 401 },
                ),
              ),
          });

          const error = yield* Effect.gen(function* () {
            const driver = yield* ConnectionDriver.ConnectionDriver;
            return yield* driver.connect(entry, () => Effect.void);
          }).pipe(Effect.scoped, Effect.provide(layer), Effect.flip);

          expect(error).toMatchObject({
            _tag: "ConnectionBlockedError",
            reason: "authentication",
            failureCause: expectedCause,
            hop: "server",
            via: "direct",
            traceId: `trace-${credentialFailureReason}`,
          });
          expect(fetchCalls).toEqual(["https://host.example.test/api/auth/websocket-ticket/rpc"]);
        }),
    );

    it.effect(
      "keeps the transport error when the bearer credential is still valid on the probe",
      () =>
        Effect.gen(function* () {
          const { layer, fetchCalls } = makeDriverLayer({
            socketHeaders: { authorization: "Bearer legacy-bearer-token" },
            fetchResponse: () =>
              Promise.resolve(
                Response.json({
                  ticket: "still-valid-ticket",
                  expiresAt: "2026-06-06T01:00:00.000Z",
                }),
              ),
          });

          const error = yield* Effect.gen(function* () {
            const driver = yield* ConnectionDriver.ConnectionDriver;
            return yield* driver.connect(entry, () => Effect.void);
          }).pipe(Effect.scoped, Effect.provide(layer), Effect.flip);

          expect(error).toBe(transportFailure);
          expect(fetchCalls).toEqual(["https://host.example.test/api/auth/websocket-ticket/rpc"]);
        }),
    );

    it.effect("does not probe on transport failure when socketHeaders are absent", () =>
      Effect.gen(function* () {
        const { layer, fetchCalls } = makeDriverLayer({
          fetchResponse: () => Promise.reject(new Error("unexpected probe")),
        });

        const error = yield* Effect.gen(function* () {
          const driver = yield* ConnectionDriver.ConnectionDriver;
          return yield* driver.connect(entry, () => Effect.void);
        }).pipe(Effect.scoped, Effect.provide(layer), Effect.flip);

        expect(error).toBe(transportFailure);
        expect(fetchCalls).toEqual([]);
      }),
    );

    const transportRefusal = () =>
      Promise.resolve(Response.json({ code: REMOTE_TRANSPORT_NOT_ALLOWED_CODE }, { status: 403 }));

    it.effect("names the host's transport refusal after a direct-header handshake failure", () =>
      Effect.gen(function* () {
        const { layer } = makeDriverLayer({
          socketHeaders: { authorization: "Bearer legacy-bearer-token" },
          fetchResponse: transportRefusal,
        });
        const error = yield* ConnectionDriver.ConnectionDriver.pipe(
          Effect.flatMap((driver) => driver.connect(entry, () => Effect.void)),
          Effect.scoped,
          Effect.provide(layer),
          Effect.flip,
        );
        expect(error).toMatchObject({
          _tag: "ConnectionBlockedError",
          failureCause: "transport_not_allowed",
        });
      }),
    );

    it.effect.each([
      ["refuses the transport", transportRefusal, "transport_not_allowed"],
      ["is unreachable", () => Promise.reject(new Error("offline")), undefined],
    ] as const)("asks a page's own server why its socket failed: it %s", ([, respond, cause]) =>
      Effect.gen(function* () {
        const primary = new PrimaryConnectionTarget({
          environmentId,
          label: "Mac mini",
          httpBaseUrl: "https://host.example.test",
          wsBaseUrl: "wss://host.example.test",
        });
        const { layer, fetchCalls } = makeDriverLayer({ primary, fetchResponse: respond });
        const error = yield* ConnectionDriver.ConnectionDriver.pipe(
          Effect.flatMap((driver) =>
            driver.connect({ ...entry, target: primary }, () => Effect.void),
          ),
          Effect.scoped,
          Effect.provide(layer),
          Effect.flip,
        );
        expect(fetchCalls).toEqual(["https://host.example.test/.well-known/t3/environment"]);
        if (cause === undefined) expect(error).toBe(transportFailure);
        else expect(error).toMatchObject({ _tag: "ConnectionBlockedError", failureCause: cause });
      }),
    );
  });
});
