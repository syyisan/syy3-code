import {
  ServerNpmReleaseError,
  ServerNpmReleaseInput,
  type ServerNpmRelease,
} from "@t3tools/contracts";
import { APP_UPDATE_FEED_URL } from "@t3tools/shared/appIdentity";
import { releaseAssetUrl, updateFeedFileName, updateFeedVersion } from "@t3tools/shared/cliRelease";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { FetchHttpClient, HttpClient } from "effect/http";

import { isExactServiceVersion } from "./serviceProtocol.ts";

const decodeInput = Schema.decodeUnknownEffect(ServerNpmReleaseInput);

// The wire names keep "npm" for older clients; the lookup reads this fork's update feed.
export class NpmRelease extends Context.Service<
  NpmRelease,
  {
    readonly get: (
      input: ServerNpmReleaseInput,
    ) => Effect.Effect<ServerNpmRelease | null, ServerNpmReleaseError>;
  }
>()("t3/cloud/npmRelease") {}

export const make = Effect.fn("NpmRelease.make")(function* () {
  const http = yield* HttpClient.HttpClient;
  /** The version the track's manifest announces, or null while the feed has none. */
  const readTrack = Effect.fn("NpmRelease.readTrack")(function* (channel: "latest" | "nightly") {
    // The feed only publishes Windows builds, whatever platform this server runs on.
    const fileName = updateFeedFileName(channel, "win32", "x64");
    const unreadable = new ServerNpmReleaseError({ reason: `Could not read ${fileName}.` });
    if (APP_UPDATE_FEED_URL === undefined) return null;
    const url = releaseAssetUrl(APP_UPDATE_FEED_URL, fileName);
    const body = yield* Effect.gen(function* () {
      const response = yield* http.get(url);
      if (response.status === 404) return null;
      if (response.status < 200 || response.status >= 300) return yield* unreadable;
      return yield* response.text;
    }).pipe(
      Effect.timeout(Duration.seconds(15)),
      Effect.mapError(() => unreadable),
    );
    if (body === null) return null;
    const version = updateFeedVersion(body);
    if (version === undefined || !isExactServiceVersion(version)) return yield* unreadable;
    return version;
  });
  const cache = yield* Cache.make({
    capacity: 32,
    timeToLive: Duration.minutes(1),
    lookup: Effect.fn("NpmRelease.lookup")(function* (spec: string) {
      // The manifests carry no database migration number, so none is reported.
      if (spec === "latest" || spec === "nightly") {
        const version = yield* readTrack(spec);
        return version === null ? null : { version };
      }
      // The feed has no per-version files: only a version a track announces is known.
      for (const channel of ["latest", "nightly"] as const) {
        if ((yield* readTrack(channel)) === spec) return { version: spec };
      }
      return null;
    }),
  });
  return NpmRelease.of({
    get: Effect.fn("NpmRelease.get")(function* (input) {
      const { spec } = yield* decodeInput(input).pipe(
        Effect.mapError(
          () => new ServerNpmReleaseError({ reason: "Invalid release version or track." }),
        ),
      );
      return yield* Cache.get(cache, spec);
    }),
  });
});

export const layer = Layer.effect(NpmRelease, make()).pipe(Layer.provide(FetchHttpClient.layer));
