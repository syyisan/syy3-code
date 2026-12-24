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
import * as Exit from "effect/Exit";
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
  /** The version the manifest announces, or null while the feed has none. */
  const readManifest = Effect.fn("NpmRelease.readManifest")(function* (fileName: string) {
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
  // By manifest, not spec, so an alias and an exact lookup share one request and its minute.
  const manifests = yield* Cache.makeWith(readManifest, {
    capacity: 4,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.minutes(1) : Duration.zero),
  });
  /** The feed has no per-version files: only a version a track announces is known. A match
   * answers at once; both tracks are waited for only to tell unpublished from unknown. */
  const findExact = Effect.fn("NpmRelease.findExact")(function* (
    spec: string,
    readTrack: (
      channel: "latest" | "nightly",
    ) => Effect.Effect<string | null, ServerNpmReleaseError>,
  ) {
    // The manifest cache drops failures, so this call keeps its own results.
    const lookups = yield* Effect.all([
      Effect.cached(readTrack("latest")),
      Effect.cached(readTrack("nightly")),
    ]);
    return yield* Effect.raceAll(
      lookups.map(Effect.filterOrFail((version) => version === spec)),
    ).pipe(
      Effect.as({ version: spec }),
      // Both have settled: a failed read makes this fail, otherwise it is null.
      Effect.catch(() => Effect.all(lookups).pipe(Effect.as(null))),
    );
  });
  return NpmRelease.of({
    get: Effect.fn("NpmRelease.get")(function* (input) {
      const { spec, desktopPlatform = "win32" } = yield* decodeInput(input).pipe(
        Effect.mapError(
          // oxlint-disable-next-line t3code/require-error-cause -- RPC wire error with no cause field; the reason already names the invalid input
          () => new ServerNpmReleaseError({ reason: "Invalid release version or track." }),
        ),
      );
      // The asking desktop installs this version, so its platform picks the manifest, not the
      // server's: a Windows app can be connected to a Linux server, and the other way round.
      const readTrack = (channel: "latest" | "nightly") =>
        Cache.get(manifests, updateFeedFileName(channel, desktopPlatform, "x64"));
      // The manifests carry no database migration number, so none is reported.
      if (spec !== "latest" && spec !== "nightly") return yield* findExact(spec, readTrack);
      const version = yield* readTrack(spec);
      return version === null ? null : { version };
    }),
  });
});

export const layer = Layer.effect(NpmRelease, make()).pipe(Layer.provide(FetchHttpClient.layer));
