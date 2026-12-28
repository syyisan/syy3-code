import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as TestClock from "effect/testing/TestClock";

import packageJson from "../../package.json" with { type: "json" };
import { makeCodexUsagePoll, pollClaudeUsage } from "./accountUsagePoll.ts";
import { makeClaudeScopedLimitNames } from "./claudeUsageLimits.ts";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const checkedAt = "2026-12-24T09:00:00.000Z";
const EMAIL = "someone@example.test";

const snapshot = (driver: string, extra: Partial<ServerProvider> = {}): ServerProvider => ({
  driver: ProviderDriverKind.make(driver),
  instanceId: ProviderInstanceId.make(driver),
  enabled: true,
  installed: true,
  version: "1.2.3",
  status: "ready",
  auth: { status: "authenticated", email: EMAIL },
  checkedAt,
  models: [],
  slashCommands: [],
  skills: [],
  usageLimits: {
    checkedAt,
    windows: [
      { id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 10 },
      { id: "individual", kind: "monthly", label: "Monthly credit limit", usedPercent: 5 },
    ],
    resetCredits: { availableCount: 2 },
  },
  ...extra,
});

const pollCodexUsage = (input: {
  readonly codexHome: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly snapshot: ServerProvider;
}) => makeCodexUsagePoll(input).pipe(Effect.flatMap(({ poll }) => poll(input.snapshot)));

const token = (claims: object) => `header.${Base64Url.encode(JSON.stringify(claims))}.signature`;
const recordingHttp = (body: unknown, init?: ResponseInit) => {
  const requests: Array<{ readonly url: string; readonly headers: Record<string, string> }> = [];
  const client = HttpClient.make((request) => {
    requests.push({ url: request.url, headers: { ...request.headers } });
    return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body, init)));
  });
  return { requests, layer: Layer.succeed(HttpClient.HttpClient, client) };
};
const writeTemp = Effect.fnUntraced(function* (files: Record<string, unknown>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-usage-poll-" });
  for (const [name, content] of Object.entries(files)) {
    yield* fs.writeFileString(path.join(directory, name), JSON.stringify(content));
  }
  return directory;
});

const codexAuth = (
  input: { readonly exp?: number; readonly email?: string; readonly accountId?: string } = {},
) => ({
  auth_mode: "chatgpt",
  tokens: {
    access_token: token({ exp: input.exp ?? NOW / 1000 + 3600 }),
    refresh_token: "refresh",
    account_id: input.accountId ?? "account-1",
    id_token: token({ email: input.email ?? EMAIL }),
  },
});
const codexUsage = {
  plan_type: "plus",
  rate_limit: {
    primary_window: { used_percent: 40, limit_window_seconds: 18_000, reset_at: NOW / 1000 + 60 },
    secondary_window: { used_percent: 70, limit_window_seconds: 604_800, reset_at: null },
  },
};

it.layer(NodeServices.layer)("account usage polls", (it) => {
  it.effect("reads Codex limits with the saved login and leaves auth.json alone", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const fs = yield* FileSystem.FileSystem;
      const codexHome = yield* writeTemp({ "auth.json": codexAuth() });
      const before = yield* fs.readFileString(`${codexHome}/auth.json`);
      const http = recordingHttp(codexUsage);
      const limits = yield* pollCodexUsage({
        codexHome,
        environment: {},
        snapshot: snapshot("codex"),
      }).pipe(Effect.provide(http.layer));

      expect(limits).toMatchObject({
        checkedAt: "2026-12-24T12:00:00.000Z",
        windows: [
          { id: "primary", usedPercent: 40, resetsAt: "2026-12-24T12:01:00.000Z" },
          { id: "secondary", usedPercent: 70 },
          { id: "individual", usedPercent: 5 },
        ],
        resetCredits: { availableCount: 2 },
      });
      expect(http.requests).toHaveLength(1);
      expect(http.requests[0]!.headers).toMatchObject({
        "chatgpt-account-id": "account-1",
        originator: "syy3code",
        "user-agent": `syy3code/${packageJson.version}`,
      });
      expect(yield* fs.readFileString(`${codexHome}/auth.json`)).toBe(before);
    }),
  );

  it.effect.each([
    { name: "an expired token", auth: codexAuth({ exp: NOW / 1000 - 1 }), extra: {}, env: {} },
    {
      name: "another account's file",
      auth: codexAuth({ email: "other@example.test" }),
      extra: {},
      env: {},
    },
    { name: "an API key login", auth: { OPENAI_API_KEY: "key", tokens: null }, extra: {}, env: {} },
    {
      name: "a login from the environment",
      auth: codexAuth(),
      extra: {},
      env: { CODEX_ACCESS_TOKEN: "x" },
    },
    {
      name: "an instance that does not spend this quota",
      auth: codexAuth(),
      extra: { usageLimits: { checkedAt, windows: [] } },
      env: {},
    },
  ])("sends nothing for Codex with $name", ({ auth, extra, env }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const codexHome = yield* writeTemp({ "auth.json": auth });
      const http = recordingHttp(codexUsage);
      const limits = yield* pollCodexUsage({
        codexHome,
        environment: env,
        snapshot: snapshot("codex", extra),
      }).pipe(Effect.provide(http.layer));
      expect(limits).toBeUndefined();
      expect(http.requests).toEqual([]);
    }),
  );

  it.effect.each([
    { header: "1800", expected: 1_800_000 },
    { header: "Thu, 24 Dec 2026 12:30:00 GMT", expected: 1_800_000 },
    { header: undefined, expected: undefined },
  ])("passes on the wait a rate limit asks for: $header", ({ header, expected }) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const codexHome = yield* writeTemp({ "auth.json": codexAuth() });
      const http = recordingHttp(
        {},
        { status: 429, ...(header ? { headers: { "retry-after": header } } : {}) },
      );
      const error = yield* pollCodexUsage({
        codexHome,
        environment: {},
        snapshot: snapshot("codex"),
      }).pipe(Effect.provide(http.layer), Effect.flip);
      expect(error.retryAfterMs).toBe(expected);
    }),
  );

  it.effect("waits for a check after a switch to another workspace with the same email", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const fs = yield* FileSystem.FileSystem;
      const codexHome = yield* writeTemp({ "auth.json": codexAuth() });
      const http = recordingHttp(codexUsage);
      const usage = yield* makeCodexUsagePoll({ codexHome, environment: {} });
      const poll = usage.poll(snapshot("codex")).pipe(Effect.provide(http.layer));

      const checked = yield* usage.observeCheck(Effect.succeed(snapshot("codex")));
      expect(JSON.stringify(checked)).not.toContain("account-1");
      expect(yield* poll).toBeDefined();
      yield* fs.writeFileString(
        `${codexHome}/auth.json`,
        JSON.stringify(codexAuth({ accountId: "account-2" })),
      );
      expect(yield* poll).toBeUndefined();
      // A failed check leaves the first workspace's limits published.
      yield* usage.observeCheck(Effect.succeed(snapshot("codex", { status: "error" })));
      expect(yield* poll).toBeUndefined();
      expect(http.requests).toHaveLength(1);

      yield* usage.observeCheck(Effect.succeed(snapshot("codex")));
      expect(yield* poll).toBeDefined();
      expect(http.requests[1]!.headers["chatgpt-account-id"]).toBe("account-2");
    }),
  );

  it.effect("matches by email alone when the check found no account ID", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const fs = yield* FileSystem.FileSystem;
      const codexHome = yield* writeTemp({});
      const http = recordingHttp(codexUsage);
      const usage = yield* makeCodexUsagePoll({ codexHome, environment: {} });
      yield* usage.observeCheck(Effect.succeed(snapshot("codex")));
      yield* fs.writeFileString(`${codexHome}/auth.json`, JSON.stringify(codexAuth()));
      const limits = yield* usage.poll(snapshot("codex")).pipe(Effect.provide(http.layer));
      expect(limits).toBeDefined();
    }),
  );

  it.effect("keeps the account ID out of traces", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(NOW);
      const codexHome = yield* writeTemp({ "auth.json": codexAuth() });
      const spans: string[] = [];
      const client = HttpClient.make((request) =>
        Effect.gen(function* () {
          const span = yield* Effect.currentSpan.pipe(Effect.orDie);
          spans.push(span.name, ...[...span.attributes.values()].map(String));
          return HttpClientResponse.fromWeb(request, Response.json(codexUsage));
        }),
      );
      yield* pollCodexUsage({ codexHome, environment: {}, snapshot: snapshot("codex") }).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      expect(spans).toEqual(["accountUsagePoll.readUsage"]);
    }),
  );

  const claudeUsage = {
    five_hour: { utilization: 30, resets_at: "2026-12-24T15:00:00Z" },
    seven_day: { utilization: 60, resets_at: null },
    limits: [
      { kind: "weekly_scoped", percent: 80, scope: { model: { display_name: "Test Model" } } },
    ],
  };
  const pollClaude = Effect.fnUntraced(function* (input: {
    readonly expiresAt: number;
    readonly organization?: string;
    readonly environment?: NodeJS.ProcessEnv;
    readonly settings?: unknown;
    readonly platform?: NodeJS.Platform;
  }) {
    yield* TestClock.setTime(NOW);
    const configDir = yield* writeTemp({
      ...(input.settings === undefined ? {} : { "settings.json": input.settings }),
      ".credentials.json": {
        claudeAiOauth: {
          accessToken: "access",
          refreshToken: "refresh",
          expiresAt: input.expiresAt,
        },
      },
      ".claude.json": { oauthAccount: { organizationUuid: input.organization ?? "org-1" } },
    });
    const http = recordingHttp(claudeUsage);
    const limits = yield* pollClaudeUsage({
      configDir,
      accountConfigPath: `${configDir}/.claude.json`,
      environment: input.environment ?? {},
      scopedLimitNames: yield* makeClaudeScopedLimitNames,
      snapshot: snapshot("claudeAgent", {
        auth: { status: "authenticated", workspaceId: "org-1" },
      }),
    }).pipe(
      Effect.provide(http.layer),
      Effect.provideService(HostProcess.Platform, input.platform ?? "linux"),
    );
    return { limits, requests: http.requests };
  });

  it.effect("reads Claude limits with the saved login", () =>
    Effect.gen(function* () {
      const { limits, requests } = yield* pollClaude({ expiresAt: NOW + 1 });
      expect(limits).toMatchObject({
        checkedAt: "2026-12-24T12:00:00.000Z",
        windows: [
          { id: "five_hour", usedPercent: 30 },
          { id: "seven_day", usedPercent: 60 },
          { id: "seven_day_test_model", usedPercent: 80 },
        ],
        resetCredits: { availableCount: 2 },
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]!.headers.authorization).toBe("Bearer access");
    }),
  );

  it.effect.each([
    { name: "an expired token", input: { expiresAt: NOW } },
    {
      name: "another account's login",
      input: { expiresAt: NOW + 1, organization: "org-2" },
    },
    {
      name: "a token from the environment",
      input: { expiresAt: NOW + 1, environment: { CLAUDE_CODE_OAUTH_TOKEN: "x" } },
    },
    {
      name: "a token from Claude's settings file",
      input: { expiresAt: NOW + 1, settings: { env: { CLAUDE_CODE_OAUTH_TOKEN: "x" } } },
    },
    {
      name: "a macOS Keychain login",
      input: { expiresAt: NOW + 1, platform: "darwin" as const },
    },
  ])("sends nothing for Claude with $name", ({ input }) =>
    Effect.gen(function* () {
      const { limits, requests } = yield* pollClaude(input);
      expect(limits).toBeUndefined();
      expect(requests).toEqual([]);
    }),
  );
});
