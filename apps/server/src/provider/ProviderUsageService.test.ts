import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderRegistry from "./ProviderRegistry.ts";
import * as ProviderUsageService from "./ProviderUsageService.ts";

const checkedAt = "2026-11-20T10:00:00.000Z";
const resetsAt = "2026-11-20T12:00:00.000Z";
const windows = [
  {
    id: "5h",
    kind: "session",
    label: "5-hour",
    usedPercent: 25,
    windowDurationMins: 300,
    resetsAt,
  },
  { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 100 },
] satisfies NonNullable<ServerProvider["usageLimits"]>["windows"];
const provider = (driver: string, extra: Partial<ServerProvider> = {}): ServerProvider => ({
  driver: ProviderDriverKind.make(driver),
  instanceId: ProviderInstanceId.make(driver),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-20T11:00:00.000Z",
  models: [],
  slashCommands: [],
  skills: [],
  ...extra,
});

const read = (
  providers: ReadonlyArray<ServerProvider>,
  registry: Partial<ProviderRegistry.ProviderRegistry["Service"]> = {},
) =>
  ProviderUsageService.ProviderUsageService.pipe(
    Effect.flatMap((usage) => usage.read()),
    Effect.provide(
      ProviderUsageService.layer.pipe(
        Layer.provide(
          Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(providers),
            refreshStaleUsage: Effect.void,
            ...registry,
          }),
        ),
      ),
    ),
  );

it.effect("reads each cached limit window and its own fetch time", () =>
  Effect.gen(function* () {
    const drivers = ["claudeAgent", "codex", "cursor", "grok", "opencode", "antigravity"];
    const result = yield* read(
      drivers.map((driver) =>
        provider(driver, {
          ...(driver === "codex"
            ? { auth: { status: "authenticated", subscriptionSharing: true } }
            : {}),
          usageLimits: { checkedAt, windows },
        }),
      ),
    );
    expect(result.providers).toEqual(
      drivers.map((driver, index) => ({
        providerInstanceId: driver,
        driverKind: driver,
        displayName: ["Claude", "Codex", "Cursor", "Grok", "OpenCode", "Antigravity"][index],
        fetchedAt: checkedAt,
        status: "available",
        windows: [
          { kind: "session", remainingPercent: 75, windowDurationMins: 300, resetsAt },
          { kind: "weekly", remainingPercent: 0, windowDurationMins: null, resetsAt: null },
        ],
      })),
    );
  }),
);

it.effect("labels known Antigravity model families without forwarding raw quota text", () =>
  Effect.gen(function* () {
    const result = yield* read([
      provider("antigravity", {
        usageLimits: {
          checkedAt,
          windows: ["gemini-weekly", "3p-weekly", "private@example.test-weekly"].map((id) => ({
            id,
            kind: "weekly",
            usedPercent: 50,
            label: "private@example.test",
          })),
        },
      }),
    ]);
    expect(result.providers[0]).toMatchObject({
      windows: [
        { id: "gemini-weekly", label: "Gemini · Weekly", kind: "weekly" },
        { id: "3p-weekly", label: "Claude & GPT (shared) · Weekly", kind: "weekly" },
        { kind: "weekly" },
      ],
    });
    expect(JSON.stringify(result)).not.toContain("private@example.test");
  }),
);

it.effect("explains unavailability", () =>
  Effect.gen(function* () {
    const result = yield* read([
      provider("antigravity"),
      provider("claudeAgent", { usageLimits: { checkedAt, windows: [] } }),
      provider("cursor", {
        usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
      }),
      provider("grok", {
        usageLimits: { checkedAt, windows: [], unavailable: { reason: "unsupported" } },
      }),
      provider("codex", {
        auth: { status: "authenticated", subscriptionSharing: true },
        usageLimits: { checkedAt, windows: [], unavailable: { reason: "unsupported" } },
      }),
      provider("pi"),
      provider("kiro"),
    ]);
    expect(result.providers).toMatchObject([
      { status: "unavailable", reason: "notCached", fetchedAt: null },
      { status: "unavailable", reason: "noLimitWindows", fetchedAt: checkedAt },
      { status: "unavailable", reason: "probeFailed", fetchedAt: checkedAt },
      { status: "unavailable", reason: "unsupported", fetchedAt: checkedAt },
      { status: "unavailable", reason: "managedSubscription", fetchedAt: checkedAt },
      { status: "unavailable", reason: "unsupported", fetchedAt: null },
      { status: "unavailable", reason: "unsupported", fetchedAt: null },
    ]);
  }),
);

it.effect("excludes credentials, account identifiers and provider-supplied free text", () =>
  Effect.gen(function* () {
    const secret = "private-account@example.test";
    const result = yield* read([
      provider("opencode", {
        displayName: secret,
        message: secret,
        auth: {
          status: "authenticated",
          email: secret,
          profileId: secret,
          workspaceId: secret,
          endpoint: secret,
        },
        usageLimits: {
          checkedAt,
          credentialFingerprint: secret,
          externalUsage: { label: secret, url: `https://example.test/?token=${secret}` },
          resetCredits: { availableCount: 1, nextCreditId: secret },
          windows: [
            {
              ...windows[0]!,
              id: secret,
              label: secret,
              providerIds: [secret],
              modelIds: [secret],
            },
          ],
        },
      }),
      provider("grok", {
        usageLimits: {
          checkedAt,
          windows: [],
          unavailable: { reason: "probeFailed", message: secret },
        },
      }),
    ]);
    const serialized = JSON.stringify(result);
    for (const field of [
      "email",
      "profileId",
      "workspaceId",
      "credentialFingerprint",
      "token",
      secret,
    ]) {
      expect(serialized).not.toContain(field);
    }
  }),
);

it.effect("rounds remaining percent to one decimal place", () =>
  Effect.gen(function* () {
    const result = yield* read([
      provider("claudeAgent", {
        usageLimits: {
          checkedAt,
          windows: [{ id: "5h", kind: "session", label: "5-hour", usedPercent: 80.1 }],
        },
      }),
    ]);
    expect(result.providers[0]).toMatchObject({
      status: "available",
      windows: [{ remainingPercent: 19.9 }],
    });
  }),
);

it.effect("answers with limits re-read because the cached ones were stale", () =>
  Effect.gen(function* () {
    const fresh = "2026-11-20T13:00:00.000Z";
    const cached = yield* Ref.make([
      provider("claudeAgent", { usageLimits: { checkedAt, windows } }),
    ]);
    const result = yield* read([], {
      getProviders: Ref.get(cached),
      refreshStaleUsage: Ref.set(cached, [
        provider("claudeAgent", { usageLimits: { checkedAt: fresh, windows } }),
      ]),
    });
    expect(result.providers[0]?.fetchedAt).toBe(fresh);
  }),
);

it.effect("answers from the cache when the re-read is slow, and lets it finish", () =>
  Effect.gen(function* () {
    const fresh = "2026-11-20T13:00:00.000Z";
    const cached = yield* Ref.make([
      provider("claudeAgent", { usageLimits: { checkedAt, windows } }),
    ]);
    yield* Effect.gen(function* () {
      const usage = yield* ProviderUsageService.ProviderUsageService;
      const reading = yield* usage.read().pipe(Effect.forkChild({ startImmediately: true }));
      yield* TestClock.adjust("19 seconds");
      expect(reading.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(reading)).providers[0]?.fetchedAt).toBe(checkedAt);
      yield* TestClock.adjust("5 seconds");
      expect((yield* Ref.get(cached))[0]?.usageLimits?.checkedAt).toBe(fresh);
    }).pipe(
      Effect.provide(
        ProviderUsageService.layer.pipe(
          Layer.provide(
            Layer.mock(ProviderRegistry.ProviderRegistry)({
              getProviders: Ref.get(cached),
              refreshStaleUsage: Effect.sleep("25 seconds").pipe(
                Effect.andThen(
                  Ref.set(cached, [
                    provider("claudeAgent", { usageLimits: { checkedAt: fresh, windows } }),
                  ]),
                ),
              ),
            }),
          ),
        ),
      ),
    );
  }),
);
