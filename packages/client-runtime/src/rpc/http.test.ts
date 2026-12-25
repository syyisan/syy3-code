import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { REMOTE_TRANSPORT_NOT_ALLOWED_CODE } from "@t3tools/shared/remoteTransport";
import { HttpClient, HttpClientResponse } from "effect/http";

import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import { makeEnvironmentHttpApiGroupClient, makeEnvironmentHttpApiUrlBuilder } from "./http.ts";

const recordingClient = (requested: Array<string>) =>
  HttpClient.make((request, url) => {
    requested.push(url.toString());
    return Effect.succeed(HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })));
  });

const metadataClient = (httpClient: HttpClient.HttpClient, httpBaseUrl: string) =>
  makeEnvironmentHttpApiGroupClient(httpBaseUrl, "metadata").pipe(
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

describe("environment HTTP API clients", () => {
  it.effect("are reused per HTTP client and origin, and send through their own", () =>
    Effect.gen(function* () {
      const toFirst: Array<string> = [];
      const toSecond: Array<string> = [];
      const first = recordingClient(toFirst);
      const second = recordingClient(toSecond);

      const client = yield* metadataClient(first, "https://a.test/some/path");
      expect(yield* metadataClient(first, "https://a.test/")).toBe(client);

      yield* Effect.ignore((yield* metadataClient(first, "https://b.test/")).descriptor());
      yield* Effect.ignore((yield* metadataClient(second, "https://a.test/")).descriptor());
      expect(toFirst).toEqual(["https://b.test/.well-known/t3/environment"]);
      expect(toSecond).toEqual(["https://a.test/.well-known/t3/environment"]);

      expect(makeEnvironmentHttpApiUrlBuilder("https://a.test/x")).toBe(
        makeEnvironmentHttpApiUrlBuilder("https://a.test/"),
      );
      expect(makeEnvironmentHttpApiUrlBuilder("https://b.test/").metadata.descriptor()).toBe(
        "https://b.test/.well-known/t3/environment",
      );
    }),
  );

  it.effect.each([
    ["the host's transport refusal", { code: REMOTE_TRANSPORT_NOT_ALLOWED_CODE }, true],
    ["another refusal", { code: "OTHER" }, undefined],
    ["no JSON", undefined, undefined],
  ] as const)("reads why a 403 was sent: %s", ([, body, transportRefused]) =>
    Effect.gen(function* () {
      const client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(body === undefined ? "<html>" : JSON.stringify(body), { status: 403 }),
          ),
        ),
      );
      const error = yield* fetchRemoteEnvironmentDescriptor({
        httpBaseUrl: "https://a.test/",
      }).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.flip);
      expect(error).toMatchObject({
        _tag: "RemoteEnvironmentAuthUndeclaredStatusError",
        status: 403,
      });
      expect("transportRefused" in error ? error.transportRefused : undefined).toBe(
        transportRefused,
      );
    }),
  );
});
