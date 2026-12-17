import {
  ServerNpmReleaseError,
  ServerNpmReleaseInput,
  type ServerNpmRelease,
} from "@t3tools/contracts";
import { APP_UPDATE_FEED_URL } from "@t3tools/shared/appIdentity";
import { releaseAssetUrl, updateFeedFileName } from "@t3tools/shared/cliRelease";
import { updateFeedVersion } from "@t3tools/shared/updateFeed";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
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
  // By track, not spec, so an alias and an exact lookup share one request and its minute.
  const tracks = yield* Cache.make({
    capacity: 2,
    timeToLive: Duration.minutes(1),
    lookup: readTrack,
  });
  /** The feed has no per-version files: only a version a track announces is known. One track
   * failing does not hide a match on the other. */
  const findExact = Effect.fn("NpmRelease.findExact")(function* (spec: string) {
    const found = yield* Effect.forEach(
      ["latest", "nightly"] as const,
      (channel) => Effect.result(Cache.get(tracks, channel)),
      { concurrency: "unbounded" },
    );
    if (found.some((result) => Result.isSuccess(result) && result.success === spec)) {
      return { version: spec };
    }
    const failed = found.find(Result.isFailure);
    return failed === undefined ? null : yield* failed.failure;
  });
  return NpmRelease.of({
    get: Effect.fn("NpmRelease.get")(function* (input) {
      const { spec } = yield* decodeInput(input).pipe(
        Effect.mapError(
          () => new ServerNpmReleaseError({ reason: "Invalid release version or track." }),
        ),
      );
      // The manifests carry no database migration number, so none is reported.
      if (spec !== "latest" && spec !== "nightly") return yield* findExact(spec);
      const version = yield* Cache.get(tracks, spec);
      return version === null ? null : { version };
    }),
  });
});

export const layer = Layer.effect(NpmRelease, make()).pipe(Layer.provide(FetchHttpClient.layer));
