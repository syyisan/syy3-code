import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as SqlClient from "effect/sql/SqlClient";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as JiraDriver from "@t3tools/issue-tracker-jira/server/driver";
import { IssueTrackerKind, type ProjectId } from "@t3tools/contracts";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
  type StandaloneIssueTrackerApi,
} from "@t3tools/source-control-core/server/IssueTracker";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as IssueTrackerConnections from "./IssueTrackerConnections.ts";
import * as IssueTrackerHostLive from "./IssueTrackerHostLive.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const LINEAR = IssueTrackerKind.make("linear");

describe("IssueTrackerConnections", () => {
  it.effect("keeps each account's key and bindings apart, and no key past its account", () => {
    const secrets = new Map<string, string>();
    let probing = Deferred.makeUnsafe<void>();
    let released = Deferred.makeUnsafe<void>();
    let random = 0;
    const tracker = {
      kind: LINEAR,
      standalone: {
        tracker: LINEAR,
        displayName: "Linear",
        host: "linear.app",
        scopeNoun: "team",
        credential: { label: "Personal API key", helpUrl: null },
      },
      probeCredential: ({ token }: IssueTrackerCredential) =>
        token === "bad"
          ? Effect.fail(
              new IssueTrackerError({
                tracker: LINEAR,
                operation: "viewer",
                reason: "unauthenticated",
                detail: "Linear refused the key.",
              }),
            )
          : Effect.as(
              token === "slow"
                ? Effect.andThen(Deferred.succeed(probing, undefined), Deferred.await(released))
                : Effect.void,
              { account: `user-${token}`, scopes: [] },
            ),
    } as unknown as StandaloneIssueTrackerApi;
    const layer = IssueTrackerConnections.layer.pipe(
      Layer.provideMerge(IssueTrackerBindings.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          Layer.succeed(
            IssueTrackerRegistry.IssueTrackerRegistry,
            IssueTrackerRegistry.fromTrackers([tracker]),
          ),
          Layer.mock(ServerSecretStore.ServerSecretStore)({
            get: (name) =>
              Effect.succeed(
                Option.map(Option.fromNullishOr(secrets.get(name)), (value) =>
                  new TextEncoder().encode(value),
                ),
              ),
            set: (name, value) =>
              Effect.sync(() => void secrets.set(name, new TextDecoder().decode(value))),
            remove: (name) => Effect.sync(() => void secrets.delete(name)),
          }),
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size).fill(++random)),
          ),
        ),
      ),
    );
    return Effect.gen(function* () {
      const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
      yield* connections.connect({ tracker: LINEAR, token: "work" });
      const { accountId } = yield* connections.connect({
        tracker: LINEAR,
        token: "home",
        addAccount: true,
      });

      // The first account keeps the name it was saved under before accounts existed.
      expect(Object.fromEntries(secrets)).toEqual({
        "issue-tracker-bGluZWFy-token": "work",
        [`issue-tracker-bGluZWFy-account-${accountId}-token`]: "home",
      });
      yield* connections.bindProject({
        projectId: "work" as ProjectId,
        binding: { tracker: LINEAR, scope: "ENG" },
      });
      yield* connections.bindProject({
        projectId: "home" as ProjectId,
        binding: { tracker: LINEAR, accountId, scope: "ENG" },
      });
      // Older clients read `bindings` as the first account's, so the second one's are apart.
      expect(yield* connections.list).toMatchObject({
        accounts: [{ accountId, account: "user-home" }],
        bindings: { work: { tracker: LINEAR, scope: "ENG" } },
        accountBindings: { home: { tracker: LINEAR, accountId, scope: "ENG" } },
      });
      // An older client offers the added account's project as unbound; its unbind leaves it.
      yield* connections.bindProject({ projectId: "home" as ProjectId, binding: null });
      expect((yield* connections.list).accountBindings).toHaveProperty("home");
      yield* Effect.flip(connections.connect({ tracker: LINEAR, token: "bad", addAccount: true }));
      expect(
        yield* Effect.flip(
          connections.connect({ tracker: LINEAR, token: "home", addAccount: true }),
        ),
      ).toMatchObject({ detail: "This credential is already connected as another account." });
      expect(secrets.size).toBe(2);

      // A removal does not wait on a replacement key's probe, and the replacement then finds its
      // account gone instead of storing a key for it.
      const replacing = yield* connections
        .connect({ tracker: LINEAR, accountId, token: "slow" })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(probing);
      yield* connections.connect({ tracker: LINEAR, accountId, token: null });
      yield* Deferred.succeed(released, undefined);
      expect(yield* Effect.flip(Fiber.join(replacing))).toMatchObject({
        detail: "This account is not saved on the server.",
      });
      expect([...secrets.keys()]).toEqual(["issue-tracker-bGluZWFy-token"]);
      const after = yield* connections.list;
      expect([after.accounts, after.accountBindings]).toEqual([[], {}]);
      expect(
        yield* Effect.flip(
          connections.bindProject({
            projectId: "home" as ProjectId,
            binding: { tracker: LINEAR, accountId, scope: "ENG" },
          }),
        ),
      ).toMatchObject({ detail: "This account is not saved on the server." });

      // Disconnecting the first account during a replacement probe rejects the stale write,
      // and a failed binding clear restores the removed credential.
      probing = Deferred.makeUnsafe<void>();
      released = Deferred.makeUnsafe<void>();
      const replacingPrimary = yield* connections
        .connect({ tracker: LINEAR, token: "slow" })
        .pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(probing);
      yield* connections.connect({ tracker: LINEAR, token: null });
      yield* Deferred.succeed(released, undefined);
      expect(yield* Effect.flip(Fiber.join(replacingPrimary))).toMatchObject({
        detail: "This account was disconnected while checking the credential.",
      });
      expect(Object.fromEntries(secrets)).toEqual({});

      yield* connections.connect({ tracker: LINEAR, token: "work" });
      yield* (yield* SqlClient.SqlClient)`DROP TABLE issue_tracker_bindings`;
      yield* Effect.flip(connections.connect({ tracker: LINEAR, token: null }));
      expect(Object.fromEntries(secrets)).toEqual({ "issue-tracker-bGluZWFy-token": "work" });

      // An account that cannot be saved takes its new key with it.
      yield* (yield* SqlClient.SqlClient)`DROP TABLE issue_tracker_accounts`;
      yield* Effect.flip(connections.connect({ tracker: LINEAR, token: "home", addAccount: true }));
      expect(secrets.size).toBe(1);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "stores each Jira site's credential together and only returns connection metadata",
    () => {
      const jiraKind = IssueTrackerKind.make("jira");
      const secrets = new Map<string, Uint8Array>();
      const authorizationBySite = new Map<string, string | null>();
      const fetch: typeof globalThis.fetch = (input, init) => {
        const url = new URL(String(input));
        authorizationBySite.set(url.hostname, new Headers(init?.headers).get("authorization"));
        return Promise.resolve(
          url.pathname.endsWith("/myself")
            ? Response.json({ accountId: "user-id", displayName: "Jira User" })
            : Response.json({ values: [{ key: "ENG", name: "Engineering" }] }),
        );
      };
      const secretStore = Layer.mock(ServerSecretStore.ServerSecretStore)({
        get: (name) => Effect.sync(() => Option.fromUndefinedOr(secrets.get(name))),
        set: (name, value) => Effect.sync(() => void secrets.set(name, value)),
        remove: (name) => Effect.sync(() => void secrets.delete(name)),
      });
      const registry = Layer.effect(
        IssueTrackerRegistry.IssueTrackerRegistry,
        JiraDriver.make.pipe(Effect.map((tracker) => IssueTrackerRegistry.fromTrackers([tracker]))),
      ).pipe(
        Layer.provide(IssueTrackerHostLive.layer.pipe(Layer.provide(secretStore))),
        Layer.provide(FetchHttpClient.layer),
      );
      const layer = IssueTrackerConnections.layer.pipe(
        Layer.provide(
          IssueTrackerBindings.layer.pipe(Layer.provide(SqlitePersistence.layerMemory)),
        ),
        Layer.provide(registry),
        Layer.provide(secretStore),
        Layer.provide(
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size)),
          ),
        ),
      );
      return Effect.gen(function* () {
        const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
        const token = "test-jira-secret";
        const email = "jira-user@example.test";
        const primary = yield* connections.connect({
          tracker: jiraKind,
          token,
          fields: { email, site: "work.atlassian.net", unexpected: "ignored-field" },
        });
        const added = yield* connections.connect({
          tracker: jiraKind,
          token,
          addAccount: true,
          fields: { email, site: "home.atlassian.net" },
        });
        const list = yield* connections.list;
        expect(list.trackers[0]).toMatchObject({ host: "work.atlassian.net", connected: true });
        expect(list.accounts?.[0]).toMatchObject({ host: "home.atlassian.net", connected: true });
        const metadata = JSON.stringify({ primary, added, list });
        expect(metadata).not.toContain(token);
        expect(metadata).not.toContain(email);
        expect(metadata).not.toContain("ignored-field");
        expect([...authorizationBySite]).toEqual([
          ["work.atlassian.net", `Basic ${btoa(`${email}:${token}`)}`],
          ["home.atlassian.net", `Basic ${btoa(`${email}:${token}`)}`],
        ]);
        const saved = [...secrets.values()].map(IssueTrackerHostLive.decodeIssueTrackerCredential);
        expect(saved).toEqual([
          { token, fields: { email, site: "work.atlassian.net" } },
          { token, fields: { email, site: "home.atlassian.net" } },
        ]);
        yield* connections.connect({ tracker: jiraKind, token: null, accountId: added.accountId });
        expect(secrets.size).toBe(1);
      }).pipe(Effect.provide(layer), Effect.provideService(FetchHttpClient.Fetch, fetch));
    },
  );

  it.effect("stores and removes self-hosted base URLs per account", () => {
    const VIKUNJA = IssueTrackerKind.make("vikunja");
    const secrets = new Map<string, string>();
    let unreadable: string | undefined;
    let unwritable: string | undefined;
    const storeFailure = (name: string) =>
      Effect.fail(
        new ServerSecretStore.SecretStorePersistError({
          resource: `secret ${name}`,
          cause: new Error("store failure"),
        }),
      );
    let random = 0;
    const tracker = {
      kind: VIKUNJA,
      standalone: {
        tracker: VIKUNJA,
        displayName: "Vikunja",
        host: "vikunja.io",
        scopeNoun: "project",
        requiresBaseUrl: true,
        baseUrlPlaceholder: "https://vikunja.example.com",
        credential: { label: "API token", helpUrl: null },
      },
      probeCredential: ({ token }: IssueTrackerCredential, baseUrl?: string) => {
        if (!baseUrl) {
          return Effect.fail(
            new IssueTrackerError({
              tracker: VIKUNJA,
              operation: "probeCredential",
              reason: "failed",
              detail: "Enter a valid Vikunja server URL.",
            }),
          );
        }
        const normalized = baseUrl.replace(/\/+$/u, "");
        return Effect.succeed({
          account: `user-${token}`,
          host: new URL(normalized).host.toLowerCase(),
          baseUrl: normalized,
          workspace: normalized,
          scopes: [{ key: "7", name: "Core" }],
        });
      },
    } as unknown as StandaloneIssueTrackerApi;
    const layer = IssueTrackerConnections.layer.pipe(
      Layer.provideMerge(IssueTrackerBindings.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          SqlitePersistence.layerMemory,
          Layer.succeed(
            IssueTrackerRegistry.IssueTrackerRegistry,
            IssueTrackerRegistry.fromTrackers([tracker]),
          ),
          Layer.mock(ServerSecretStore.ServerSecretStore)({
            get: (name) =>
              name === unreadable
                ? storeFailure(name)
                : Effect.succeed(
                    Option.map(Option.fromNullishOr(secrets.get(name)), (value) =>
                      new TextEncoder().encode(value),
                    ),
                  ),
            set: (name, value) =>
              name === unwritable
                ? storeFailure(name)
                : Effect.sync(() => void secrets.set(name, new TextDecoder().decode(value))),
            remove: (name) => Effect.sync(() => void secrets.delete(name)),
          }),
          Layer.succeed(
            SecureRandom.SecureRandom,
            SecureRandom.make((size) => new Uint8Array(size).fill(++random)),
          ),
        ),
      ),
    );
    return Effect.gen(function* () {
      const connections = yield* IssueTrackerConnections.IssueTrackerConnections;
      const first = yield* connections.connect({
        tracker: VIKUNJA,
        token: "tok-1",
        baseUrl: "https://work.vikunja.example/",
      });
      expect(first).toMatchObject({
        host: "work.vikunja.example",
        baseUrl: "https://work.vikunja.example",
        workspace: "https://work.vikunja.example",
      });

      // Adding a second account with a different instance URL stores its own baseUrl secret,
      // even if the token string happens to match.
      const second = yield* connections.connect({
        tracker: VIKUNJA,
        token: "tok-1",
        baseUrl: "https://home.vikunja.example:8443/",
        addAccount: true,
      });
      expect(second).toMatchObject({
        host: "home.vikunja.example:8443",
        baseUrl: "https://home.vikunja.example:8443",
        workspace: "https://home.vikunja.example:8443",
      });
      expect(Object.fromEntries(secrets)).toEqual({
        "issue-tracker-dmlrdW5qYQ-token": "tok-1",
        "issue-tracker-dmlrdW5qYQ-base-url": "https://work.vikunja.example",
        [`issue-tracker-dmlrdW5qYQ-account-${second.accountId}-token`]: "tok-1",
        [`issue-tracker-dmlrdW5qYQ-account-${second.accountId}-base-url`]:
          "https://home.vikunja.example:8443",
      });

      // Duplicate token on the same baseUrl is still rejected.
      expect(
        yield* Effect.flip(
          connections.connect({
            tracker: VIKUNJA,
            token: "tok-1",
            baseUrl: "https://home.vikunja.example:8443",
            addAccount: true,
          }),
        ),
      ).toMatchObject({ detail: "This credential is already connected as another account." });

      // Replacing the second account's token without re-sending baseUrl preserves its stored URL.
      const replaced = yield* connections.connect({
        tracker: VIKUNJA,
        accountId: second.accountId,
        token: "tok-2",
      });
      expect(replaced).toMatchObject({
        accountId: second.accountId,
        account: "user-tok-2",
        baseUrl: "https://home.vikunja.example:8443",
      });

      // Listing returns each account with its own host and baseUrl.
      const listed = yield* connections.list;
      expect(listed.trackers[0]).toMatchObject({
        host: "work.vikunja.example",
        baseUrl: "https://work.vikunja.example",
      });
      expect(listed.accounts?.[0]).toMatchObject({
        accountId: second.accountId,
        host: "home.vikunja.example:8443",
        baseUrl: "https://home.vikunja.example:8443",
      });

      // Disconnecting the second account removes only its token and baseUrl secrets.
      yield* connections.connect({
        tracker: VIKUNJA,
        accountId: second.accountId,
        token: null,
      });
      expect(Object.fromEntries(secrets)).toEqual({
        "issue-tracker-dmlrdW5qYQ-token": "tok-1",
        "issue-tracker-dmlrdW5qYQ-base-url": "https://work.vikunja.example",
      });

      // A value that cannot be read could not be restored either, so nothing is removed.
      const saved = {
        "issue-tracker-dmlrdW5qYQ-token": "tok-1",
        "issue-tracker-dmlrdW5qYQ-base-url": "https://work.vikunja.example",
      };
      for (const name of Object.keys(saved)) {
        unreadable = name;
        expect(
          yield* Effect.flip(connections.connect({ tracker: VIKUNJA, token: null })),
        ).toMatchObject({ detail: "The stored credential could not be read." });
        expect(Object.fromEntries(secrets)).toEqual(saved);
      }
      unreadable = undefined;

      // A failed binding clear restores the token and its server URL together.
      yield* (yield* SqlClient.SqlClient)`DROP TABLE issue_tracker_bindings`;
      yield* Effect.flip(connections.connect({ tracker: VIKUNJA, token: null }));
      expect(Object.fromEntries(secrets)).toEqual(saved);

      // One value that cannot be restored does not keep the other from coming back.
      unwritable = "issue-tracker-dmlrdW5qYQ-token";
      const error = yield* Effect.flip(connections.connect({ tracker: VIKUNJA, token: null }));
      expect(error.detail).toContain("restore the credential");
      expect((error.cause as AggregateError).errors).toHaveLength(2);
      expect(Object.fromEntries(secrets)).toEqual({
        "issue-tracker-dmlrdW5qYQ-base-url": "https://work.vikunja.example",
      });
    }).pipe(Effect.provide(layer));
  });
});
