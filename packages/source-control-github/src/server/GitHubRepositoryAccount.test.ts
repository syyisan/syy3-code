import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type ServerSettings,
  ServerSettingsError,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as GitHubAppAccess from "./GitHubAppAccess.ts";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubIssueTracker from "./GitHubIssueTracker.ts";
import * as GitHubPullRequestApi from "./GitHubPullRequestApi.ts";
import * as GitHubPullRequestProvider from "./GitHubPullRequestProvider.ts";
import * as GitHubQuota from "./GitHubQuota.ts";
import * as GitHubRequestPolicy from "./GitHubRequestPolicy.ts";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubSourceControlProvider from "./GitHubSourceControlProvider.ts";

const TOKENS: Readonly<Record<string, string>> = {
  work: "secret-work",
  docs: "secret-docs",
  enterprise: "secret-enterprise",
};
const ACTIVE = "secret-active";

interface Rules {
  readonly account?: string;
  readonly owners?: Record<string, string>;
  readonly repositories?: Record<string, string>;
}

/** Everything above the network and `gh` is real; both answer from here and record what they saw. */
function harness(
  options: {
    readonly hosts?: Record<string, Rules>;
    readonly savedToken?: string;
    readonly appToken?: string;
    readonly settingsUnreadable?: boolean;
    readonly switchSettings?: { readonly after: number; readonly to: ServerSettings };
    readonly status?: number;
    readonly answer?: (authorization: string | undefined) => unknown;
    readonly redirect?: boolean;
  } = {},
) {
  const sent: Array<{ readonly url: string; readonly token: string | undefined }> = [];
  const bodies: Array<string> = [];
  const ghRuns: Array<string> = [];
  const http = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.gen(function* () {
        const token = request.headers["authorization"]?.replace("Bearer ", "");
        sent.push({ url: request.url, token });
        bodies.push(
          request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
        );
        if (options.redirect) {
          const init = yield* Effect.serviceOption(FetchHttpClient.RequestInit);
          if (init._tag === "Some" && init.value.redirect === "manual") {
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 302 }));
          }
          return HttpClientResponse.fromWeb(request, Response.json({}));
        }
        return HttpClientResponse.fromWeb(
          request,
          Response.json(options.answer?.(token) ?? {}, { status: options.status ?? 200 }),
        );
      }),
    ),
  );
  const host = TestSourceControlHost.layer({
    settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      sourceControlHosts: {
        github: {
          hosts: Object.fromEntries(
            Object.entries(options.hosts ?? {}).map(([name, rules]) => [
              name,
              { enabled: true, ...rules },
            ]),
          ),
          ...(options.savedToken === undefined
            ? {}
            : { tokens: { "github.com": options.savedToken } }),
        },
      },
    }),
    process: {
      run: (input) =>
        Effect.sync(() => {
          ghRuns.push(input.args.join(" "));
          const user = input.args.includes("--user")
            ? input.args[input.args.indexOf("--user") + 1]
            : undefined;
          const token = user === undefined ? ACTIVE : TOKENS[user];
          return TestSourceControlHost.processOutput(token ?? "", {
            stderr: token === undefined ? `no oauth token found for ${user}` : "",
            exitCode: ChildProcessSpawner.ExitCode(token === undefined ? 1 : 0),
          });
        }),
    },
  });
  let settingsReads = 0;
  const settings =
    options.settingsUnreadable || options.switchSettings
      ? Layer.effect(
          SourceControlHost.SourceControlHost,
          Effect.map(SourceControlHost.SourceControlHost, (real) => ({
            ...real,
            settings: {
              ...real.settings,
              get: options.settingsUnreadable
                ? Effect.fail(
                    new ServerSettingsError({
                      settingsPath: "settings.json",
                      operation: "read-file",
                      cause: "unreadable",
                    }),
                  )
                : Effect.suspend(() =>
                    options.switchSettings && settingsReads++ >= options.switchSettings.after
                      ? Effect.succeed(options.switchSettings.to)
                      : real.settings.get,
                  ),
            },
          })),
        ).pipe(Layer.provide(host))
      : host;
  const layer = GitHubPullRequestApi.layer.pipe(
    Layer.provideMerge(GitHubAppAccess.layer),
    Layer.provideMerge(GitHubRest.layer),
    Layer.provideMerge(GitHubCredentials.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        http,
        settings,
        GitHubQuota.layer,
        SourceControlRateLimit.layer,
        Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({
          enabled: options.appToken !== undefined,
          token: () =>
            options.appToken === undefined
              ? Effect.succeedNone
              : Effect.succeedSome(options.appToken),
          invalidate: () => Effect.void,
        }),
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(NodeCrypto.layer, FileSystem.layerNoop({}))),
  );
  return { layer, sent, bodies, ghRuns };
}

const readAs = (host: string, repository: string) =>
  Effect.gen(function* () {
    const rest = yield* GitHubRest.GitHubRest;
    return yield* rest.withRepositoryAccount(
      { host, repository },
      rest.rest({ host, operation: "test", path: `repos/${repository}` }),
    );
  });

const RULES = {
  "github.com": { owners: { acme: "work" }, repositories: { "acme/handbook": "docs" } },
};

describe("an account chosen for a repository", () => {
  beforeEach(() => {
    for (const name of ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GH_HOST"])
      vi.stubEnv(name, "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.effect("sends each token only to the repositories and host it was chosen for", () => {
    const { layer, sent } = harness({
      hosts: { ...RULES, "ghe.example.test": { account: "enterprise" } },
    });
    return Effect.gen(function* () {
      yield* readAs("github.com", "acme/web");
      yield* readAs("github.com", "acme/handbook");
      yield* readAs("github.com", "acme-labs/web");
      yield* readAs("github.com", "other/acme");
      yield* readAs("ghe.example.test", "acme/web");
      expect(sent).toEqual([
        { url: "https://api.github.com/repos/acme/web", token: "secret-work" },
        { url: "https://api.github.com/repos/acme/handbook", token: "secret-docs" },
        { url: "https://api.github.com/repos/acme-labs/web", token: ACTIVE },
        { url: "https://api.github.com/repos/other/acme", token: ACTIVE },
        { url: "https://ghe.example.test/api/v3/repos/acme/web", token: "secret-enterprise" },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "leaves the account behind when a read moves to a repository or host without it",
    () => {
      const { layer, sent } = harness({ hosts: RULES });
      return Effect.gen(function* () {
        const policy = yield* GitHubRequestPolicy.GitHubRequestPolicy;
        const rest = yield* GitHubRest.GitHubRest;
        yield* policy.withRepositoryAccount(
          { host: "github.com", repository: "acme/web" },
          Effect.all([
            // A fork of a pull request read as `work`.
            readAs("github.com", "contributor/web"),
            rest.rest({ host: "ghe.example.test", operation: "test", path: "user" }),
            rest.rest({ host: "github.com", operation: "test", path: "user" }),
          ]),
        );
        expect(sent.map(({ token }) => token)).toEqual([ACTIVE, ACTIVE, "secret-work"]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("surfaces API redirects for a repository account", () => {
    const { layer, sent } = harness({ hosts: RULES, redirect: true });
    return Effect.gen(function* () {
      const error = yield* Effect.flip(readAs("github.com", "acme/web"));
      expect(error._tag).toBe("GitHubApiResponseError");
      expect(sent).toHaveLength(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect("uses one account choice throughout a repository read", () => {
    const { layer, sent } = harness({
      hosts: RULES,
      switchSettings: { after: 1, to: DEFAULT_SERVER_SETTINGS },
    });
    return Effect.gen(function* () {
      yield* readAs("github.com", "acme/web");
      yield* readAs("github.com", "acme/web");
      expect(sent.map(({ token }) => token)).toEqual(["secret-work", ACTIVE]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("creates a repository as the account that resolved its owner", () => {
    const { layer, sent } = harness({
      hosts: { "github.com": { owners: { work: "work" } } },
      switchSettings: { after: 1, to: DEFAULT_SERVER_SETTINGS },
      answer: () => ({
        login: "work",
        full_name: "work/new",
        html_url: "https://github.com/work/new",
        ssh_url: "git@github.com:work/new.git",
      }),
    });
    return Effect.gen(function* () {
      const provider = yield* GitHubSourceControlProvider.make;
      yield* provider.createRepository({
        cwd: "/w",
        repository: "https://github.com/work/new",
        visibility: "private",
      });
      expect(sent).toEqual([
        { url: "https://api.github.com/user", token: "secret-work" },
        { url: "https://api.github.com/user/repos", token: "secret-work" },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("asks GitHub nothing when the chosen account is signed out", () => {
    vi.stubEnv("GH_TOKEN", "secret-env");
    const { layer, sent, ghRuns } = harness({
      hosts: { "github.com": { account: "docs", owners: { acme: "gone" } } },
      savedToken: "secret-saved",
      appToken: "secret-app",
    });
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(readAs("github.com", "acme/web"));
      expect(Exit.isFailure(exit)).toBe(true);
      const shown = Exit.isFailure(exit)
        ? `${Cause.pretty(exit.cause)} ${JSON.stringify(exit.cause)}`
        : "";
      expect(shown).toContain("GitHubNotSignedInError");
      expect(shown).toContain("gone");
      expect(shown).not.toContain("secret-");
      expect(sent).toEqual([]);
      expect(ghRuns).toEqual(["auth token --hostname github.com --user gone"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("asks GitHub nothing for a repository while Settings cannot be read", () => {
    const { layer, sent } = harness({ settingsUnreadable: true });
    return Effect.gen(function* () {
      const error = yield* Effect.flip(readAs("github.com", "acme/web"));
      expect(error._tag).toBe("GitHubAccountChoiceUnreadableError");
      expect(sent).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each([401, 403, 404])(
    "does not try another credential when GitHub answers the chosen one with %i",
    (status) => {
      vi.stubEnv("GH_TOKEN", "secret-env");
      const { layer, sent } = harness({
        hosts: RULES,
        savedToken: "secret-saved",
        appToken: "secret-app",
        status,
      });
      return Effect.gen(function* () {
        const error = yield* Effect.flip(readAs("github.com", "acme/web"));
        expect(`${error.message} ${JSON.stringify(error)}`).not.toContain("secret-");
        expect(sent.map(({ token }) => token)).toEqual(["secret-work"]);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("keeps the order of credentials as it was for repositories without a choice", () =>
    Effect.gen(function* () {
      const tokenWith = (options: Parameters<typeof harness>[0]) => {
        const { layer, sent } = harness(options);
        return readAs("github.com", "other/web").pipe(
          Effect.map(() => sent.map(({ token }) => token)),
          Effect.provide(layer),
        );
      };
      expect(yield* tokenWith({ hosts: RULES })).toEqual([ACTIVE]);
      expect(yield* tokenWith({ hosts: { "github.com": { account: "work" } } })).toEqual([
        "secret-work",
      ]);
      expect(yield* tokenWith({ hosts: RULES, appToken: "secret-app" })).toEqual(["secret-app"]);
      expect(
        yield* tokenWith({ hosts: RULES, appToken: "secret-app", savedToken: "secret-saved" }),
      ).toEqual(["secret-saved"]);
      vi.stubEnv("GH_TOKEN", "secret-env");
      expect(yield* tokenWith({ hosts: RULES })).toEqual(["secret-env"]);
    }),
  );

  it.effect("scopes only the repositories something was chosen for", () => {
    const { layer } = harness({
      hosts: { "github.com": { owners: { acme: "work", departed: "gone" } } },
      appToken: "secret-app",
    });
    return Effect.gen(function* () {
      const policy = yield* GitHubRequestPolicy.GitHubRequestPolicy;
      const access = yield* GitHubAppAccess.GitHubAppAccess;
      const scope = (repository: string) => policy.credentialScope("github.com", repository);
      expect(yield* scope("other/web")).toBe("");
      expect(yield* scope("acme/web")).toBe(yield* scope("acme/api"));
      expect(yield* scope("acme/web")).not.toBe("");
      expect(yield* scope("acme/web")).not.toContain("secret-");
      expect(yield* scope("departed/web")).not.toBe(yield* scope("departed/api"));
      expect(yield* access.reach("github.com", "acme/web")).toBe("signed-out");
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses to read repositories of different accounts in one request", () => {
    const { layer, sent } = harness({ hosts: RULES });
    return Effect.gen(function* () {
      const provider = yield* GitHubPullRequestProvider.make;
      const error = yield* Effect.flip(
        provider.listChangeRequestStats({
          cwd: "/w",
          host: "github.com",
          changeRequests: [
            { repository: "acme/web", number: 1 },
            { repository: "other/web", number: 2 },
          ],
        }),
      );
      expect(error.message).toContain("different accounts");
      expect(sent).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("keeps batched reads on the account checked for the batch", () => {
    const { layer, sent } = harness({
      switchSettings: {
        after: 2,
        to: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
          sourceControlHosts: { github: { hosts: RULES } },
        }),
      },
    });
    return Effect.gen(function* () {
      const provider = yield* GitHubPullRequestProvider.make;
      yield* Effect.exit(
        provider.listChangeRequestStats({
          cwd: "/w",
          host: "github.com",
          changeRequests: [
            { repository: "acme/web", number: 1 },
            { repository: "other/web", number: 2 },
          ],
        }),
      );
      expect(sent).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("lists the issues of the account a repository is read as", () => {
    const { layer, sent, bodies } = harness({
      hosts: RULES,
      answer: (token) => ({
        data: { viewer: { login: token === "secret-work" ? "work" : "personal" } },
      }),
    });
    return Effect.gen(function* () {
      const issues = yield* GitHubIssueTracker.make;
      const list = (scope: string) =>
        issues
          .listIssues({
            cwd: "/w",
            host: "github.com",
            scope,
            state: "open",
            involvement: "authored",
            viewer: "personal",
            sort: "updated",
            limit: 10,
          })
          .pipe(Effect.exit);
      yield* list("acme/web");
      expect(new Set(sent.map(({ token }) => token))).toEqual(new Set(["secret-work"]));
      expect(bodies.join(" ")).toContain("author:work");
      expect(bodies.join(" ")).not.toContain("author:personal");

      sent.length = 0;
      bodies.length = 0;
      yield* list("other/web");
      expect(new Set(sent.map(({ token }) => token))).toEqual(new Set([ACTIVE]));
      expect(bodies.join(" ")).toContain("author:personal");
    }).pipe(Effect.provide(layer));
  });

  it.effect("names the signed-out account when an issue cannot be read as it", () => {
    const { layer, sent } = harness({ hosts: { "github.com": { owners: { acme: "gone" } } } });
    return Effect.gen(function* () {
      const issues = yield* GitHubIssueTracker.make;
      const error = yield* Effect.flip(
        issues.getIssue({ cwd: "/w", host: "github.com", scope: "acme/web", key: "1" }),
      );
      expect(error).toMatchObject({ reason: "unauthenticated" });
      expect(error.detail).toContain("gone on github.com");
      expect(sent).toEqual([]);
    }).pipe(Effect.provide(layer));
  });
});
