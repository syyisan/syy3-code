import { UsagePollError } from "@t3tools/provider-core/server/managedProvider";
import type { ServerProvider } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import packageJson from "../../package.json" with { type: "json" };
import * as ClaudeResetCredits from "./claudeResetCredits.ts";
import {
  ClaudeUsageApiResponse,
  claudeUsageApiToResponse,
  recordClaudeUsageResponse,
  type ClaudeScopedLimitNames,
} from "./claudeUsageLimits.ts";
import { CODEX_CLIENT_NAME } from "./CodexProvider.ts";
import { hasClaudeOauthTokenOverride } from "./Drivers/ClaudeSkills.ts";
import {
  CODEX_USAGE_URL,
  CodexUsageApiResponse,
  codexUsageApiToLimits,
} from "./codexUsageLimits.ts";

// These polls only read the login each CLI saved. An expired token is left for that CLI to renew:
// renewing it here would rotate the refresh token under a running session and sign it out.

const CodexAuthFile = Schema.fromJsonString(
  Schema.Struct({
    OPENAI_API_KEY: Schema.optional(Schema.Unknown),
    tokens: Schema.optional(
      Schema.NullOr(
        Schema.Struct({
          access_token: Schema.optional(Schema.String),
          account_id: Schema.optional(Schema.NullOr(Schema.String)),
          id_token: Schema.optional(Schema.String),
        }),
      ),
    ),
  }),
);
const TokenClaims = Schema.fromJsonString(
  Schema.Struct({
    exp: Schema.optional(Schema.Number),
    email: Schema.optional(Schema.String),
    "https://api.openai.com/profile": Schema.optional(
      Schema.Struct({ email: Schema.optional(Schema.String) }),
    ),
  }),
);
const decodeTokenClaims = Schema.decodeUnknownOption(TokenClaims);
const ClaudeUsageWithCredits = Schema.Struct({
  ...ClaudeUsageApiResponse.fields,
  cedar_ember: Schema.optional(Schema.Unknown),
});

const tokenClaims = (token: string | undefined) => {
  const payload = Base64Url.decodeString(token?.split(".")[1] ?? "");
  return Result.isSuccess(payload)
    ? Option.getOrUndefined(decodeTokenClaims(payload.success))
    : undefined;
};

const retryAfterMs = (value: string | undefined, nowMs: number) => {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  const wait = /^\d+$/.test(trimmed) ? Number(trimmed) * 1000 : Date.parse(trimmed) - nowMs;
  return Number.isFinite(wait) && wait > 0 ? wait : undefined;
};

const readUsage = Effect.fn("accountUsagePoll.readUsage")(
  function* <S extends Schema.Top>(schema: S, request: HttpClientRequest.HttpClientRequest) {
    const client = yield* HttpClient.HttpClient;
    const response = yield* client.execute(request);
    if (response.status < 200 || response.status >= 300) {
      const wait = retryAfterMs(response.headers["retry-after"], yield* Clock.currentTimeMillis);
      return yield* new UsagePollError({
        ...(wait === undefined ? {} : { retryAfterMs: wait }),
        cause: new Error(`Usage request refused (HTTP ${response.status}).`),
      });
    }
    return yield* HttpClientResponse.schemaBodyJson(schema)(response);
  },
  // A redirect would carry the login to another host.
  Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  // HTTP spans record request headers, and the account ID header is not redacted.
  Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
  Effect.timeout("10 seconds"),
  Effect.mapError((cause) =>
    cause._tag === "UsagePollError" ? cause : new UsagePollError({ cause }),
  ),
);

const readCodexAuth = Effect.fn("accountUsagePoll.readCodexAuth")(function* (codexHome: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  return yield* fileSystem.readFileString(path.join(codexHome, "auth.json")).pipe(
    Effect.flatMap(Schema.decodeEffect(CodexAuthFile)),
    Effect.orElseSucceed(() => undefined),
  );
});

const codexAuthEmail = (auth: typeof CodexAuthFile.Type | undefined) => {
  const claims = tokenClaims(auth?.tokens?.id_token);
  return claims?.email ?? claims?.["https://api.openai.com/profile"]?.email;
};

/** Names the login Codex saved: renewed tokens keep it, another account or a sign-out does not. */
export const readCodexLoginIdentity = Effect.fn("accountUsagePoll.readCodexLoginIdentity")(
  function* (codexHome: string) {
    const auth = yield* readCodexAuth(codexHome);
    if (!auth) return undefined;
    return [
      auth.tokens?.account_id?.trim() ?? "",
      codexAuthEmail(auth)?.toLowerCase() ?? "",
      auth.OPENAI_API_KEY ? "key" : "",
    ].join("\n");
  },
);

const pollCodexUsage = Effect.fn("pollCodexUsage")(function* (input: {
  readonly codexHome: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly checkedAccountId: string | undefined;
  readonly snapshot: ServerProvider;
}) {
  const { snapshot, environment } = input;
  const published = snapshot.usageLimits;
  // Only the app-server knows whether turns spend this login's quota; its windows say they do.
  if (!published?.windows.length) return undefined;
  if (environment.CODEX_ACCESS_TOKEN?.trim() || environment.CODEX_API_KEY?.trim()) return undefined;
  const auth = yield* readCodexAuth(input.codexHome);
  const token = auth?.tokens?.access_token?.trim();
  if (!token) return undefined;
  const now = yield* Clock.currentTimeMillis;
  const expiresAt = tokenClaims(token)?.exp;
  if (expiresAt !== undefined && expiresAt * 1000 <= now) return undefined;
  // Codex can keep its login in the system keyring and leave another account's file behind.
  const email = codexAuthEmail(auth);
  if (snapshot.auth.email && email?.toLowerCase() !== snapshot.auth.email.toLowerCase()) {
    return undefined;
  }
  const accountId = auth?.tokens?.account_id?.trim() || undefined;
  // One email can belong to several workspaces, each with its own quota.
  if (input.checkedAccountId !== undefined && accountId !== input.checkedAccountId) {
    return undefined;
  }
  const usage = yield* readUsage(
    CodexUsageApiResponse,
    HttpClientRequest.get(CODEX_USAGE_URL).pipe(
      HttpClientRequest.setHeaders({
        authorization: `Bearer ${token}`,
        originator: CODEX_CLIENT_NAME,
        "user-agent": `${CODEX_CLIENT_NAME}/${packageJson.version}`,
        ...(accountId ? { "chatgpt-account-id": accountId } : {}),
      }),
    ),
  );
  const limits = codexUsageApiToLimits({
    usage,
    receivedAtMs: yield* Clock.currentTimeMillis,
    checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
  });
  if (limits.windows.length === 0) return undefined;
  return {
    ...limits,
    // This response has neither; both keep their last app-server reading.
    windows: [...limits.windows, ...published.windows.filter(({ id }) => id === "individual")],
    ...(published.resetCredits ? { resetCredits: published.resetCredits } : {}),
  };
});

export const makeCodexUsagePoll = Effect.fn("makeCodexUsagePoll")(function* (input: {
  readonly codexHome: string;
  readonly environment: NodeJS.ProcessEnv;
}) {
  // Compared only with the same auth.json field: the app-server's accountId is not documented as
  // the same identifier. Never published, so it stays out of snapshots and logs.
  const checkedAccountId = yield* Ref.make<string | undefined>(undefined);
  return {
    /** Remembers which account's login was on disk when a check produced the published limits. */
    observeCheck: Effect.fn("CodexUsagePoll.observeCheck")(function* <E, R>(
      check: Effect.Effect<ServerProvider, E, R>,
    ) {
      const auth = yield* readCodexAuth(input.codexHome);
      const checked = yield* check;
      // A failed check can be discarded in favor of the limits already published.
      if (checked.status === "ready" && checked.usageLimits !== undefined) {
        yield* Ref.set(checkedAccountId, auth?.tokens?.account_id?.trim() || undefined);
      }
      return checked;
    }),
    poll: (snapshot: ServerProvider) =>
      Ref.get(checkedAccountId).pipe(
        Effect.flatMap((accountId) =>
          pollCodexUsage({ ...input, checkedAccountId: accountId, snapshot }),
        ),
      ),
  };
});

export const pollClaudeUsage = Effect.fn("pollClaudeUsage")(function* (input: {
  readonly configDir: string;
  readonly accountConfigPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly scopedLimitNames: Ref.Ref<ClaudeScopedLimitNames>;
  readonly snapshot: ServerProvider;
}) {
  const { snapshot } = input;
  const published = snapshot.usageLimits;
  // Only the CLI knows whether turns spend this login's quota; its windows say they do.
  if (!published?.windows.length || !snapshot.version) return undefined;
  if (yield* hasClaudeOauthTokenOverride({ homePath: input.configDir }, input.environment)) {
    return undefined;
  }
  // macOS keeps the login in the Keychain, where a read can prompt the user.
  if ((yield* HostProcess.Platform) === "darwin") return undefined;
  const workspaceId = yield* ClaudeResetCredits.readClaudeOrganizationId(input.accountConfigPath);
  if (snapshot.auth.workspaceId && workspaceId !== snapshot.auth.workspaceId) return undefined;
  const login = yield* ClaudeResetCredits.readClaudeLogin(input.configDir).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (!login) return undefined;
  const now = yield* Clock.currentTimeMillis;
  if (login.expiresAt !== undefined && login.expiresAt <= now) return undefined;
  const usage = yield* readUsage(
    ClaudeUsageWithCredits,
    ClaudeResetCredits.claudeUsageRequest(login.accessToken, snapshot.version),
  );
  const limits = yield* recordClaudeUsageResponse(input.scopedLimitNames, {
    response: claudeUsageApiToResponse(usage),
    checkedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
  });
  if (limits.windows.length === 0) return undefined;
  const resetCredits =
    ClaudeResetCredits.claudeResetCreditsToContract(usage.cedar_ember, now) ??
    published.resetCredits;
  return { ...limits, ...(resetCredits ? { resetCredits } : {}) };
});
