import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET,
  isAgentActivityPublishingEnabledValue,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  readAgentActivityPublishingActive,
  readHoldWebhooksWhileOffline,
  readRelayConnection,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";

const encode = (value: string) => new TextEncoder().encode(value);

it.effect(
  "keeps relay connection, held webhooks, and activity publishing disabled even when secrets exist",
  () =>
    Effect.gen(function* () {
      const stored = new Map<string, Uint8Array>([
        [RELAY_URL_SECRET, encode("https://relay.example.test")],
        [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("credential")],
        [PUBLISH_AGENT_ACTIVITY_SECRET, encode("true")],
        [HOLD_WEBHOOKS_WHILE_OFFLINE_SECRET, encode("true")],
      ]);
      const secretStoreLayer = Layer.mock(ServerSecretStore.ServerSecretStore)({
        get: (name) => Effect.succeed(Option.fromNullishOr(stored.get(name))),
      });

      assert.isFalse(isAgentActivityPublishingEnabledValue("true"));

      yield* Effect.gen(function* () {
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        assert.isNull(yield* readRelayConnection);
        assert.isFalse(yield* readHoldWebhooksWhileOffline);
        assert.isFalse(yield* readAgentActivityPublishingActive(secrets));
      }).pipe(Effect.provide(secretStoreLayer));
    }),
);
