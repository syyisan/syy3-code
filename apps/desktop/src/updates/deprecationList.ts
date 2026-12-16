import type { DesktopUpdateDeprecation, DesktopUpdateState } from "@t3tools/contracts";
import { APP_UPDATE_FEED_URL, APP_UPDATE_PUBLIC_KEYS } from "@t3tools/shared/appIdentity";
import {
  DEPRECATION_LIST_FILE,
  DEPRECATION_LIST_MAX_BYTES,
  DEPRECATION_LIST_SIGNATURE_FILE,
  deprecatedReleases,
  findDeprecatedRelease,
  parseDeprecationList,
  type DeprecatedRelease,
} from "@t3tools/shared/deprecationList";
import { compareSemverVersions } from "@t3tools/shared/semver";
import { isSignedUpdateManifest } from "@t3tools/shared/updateSignature";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest } from "effect/http";

import { reduceDesktopUpdateStateOnWithdrawn } from "./updateMachine.ts";

const DEPRECATION_LIST_TIMEOUT = "20 seconds";

export class DeprecationListError extends Schema.TaggedError<DeprecationListError>()(
  "DeprecationListError",
  {
    reason: Schema.Literals(["request", "status", "html", "too-large", "signature", "invalid"]),
    status: Schema.optional(Schema.Number),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "request":
        return "Could not reach the deprecation list.";
      case "status":
        return `The deprecation list request failed with HTTP ${this.status ?? "error"}.`;
      case "html":
        return "The update feed returned a web page instead of the deprecation list.";
      case "too-large":
        return "The deprecation list is larger than allowed.";
      case "signature":
        return `${DEPRECATION_LIST_SIGNATURE_FILE} does not sign ${DEPRECATION_LIST_FILE}.`;
      case "invalid":
        return "The deprecation list is not in a format this version understands.";
    }
  }
}

export function resolveRunningDeprecation(
  releases: ReadonlyArray<DeprecatedRelease>,
  appVersion: string,
): DesktopUpdateDeprecation | undefined {
  const release = findDeprecatedRelease(releases, appVersion);
  if (release === undefined) return undefined;
  const { severity, reason, fixedIn } = release;
  const fixes =
    fixedIn !== undefined &&
    compareSemverVersions(fixedIn, appVersion) > 0 &&
    findDeprecatedRelease(releases, fixedIn) === undefined;
  return { severity, reason, ...(fixes ? { fixedIn } : {}) };
}

/**
 * `state` as the list allows it: a deprecated release is neither offered nor installable, and the
 * running build carries its warning. Returns `state` itself when nothing changes.
 */
export function applyDeprecationList(
  state: DesktopUpdateState,
  releases: ReadonlyArray<DeprecatedRelease>,
): DesktopUpdateState {
  const withdrawn = [state.availableVersion, state.downloadedVersion].some(
    (version) => version !== null && findDeprecatedRelease(releases, version) !== undefined,
  );
  const next = withdrawn ? reduceDesktopUpdateStateOnWithdrawn(state) : state;
  const deprecation = resolveRunningDeprecation(releases, next.currentVersion);
  if (
    next.deprecation?.severity === deprecation?.severity &&
    next.deprecation?.reason === deprecation?.reason &&
    next.deprecation?.fixedIn === deprecation?.fixedIn
  ) {
    return next;
  }
  const { deprecation: _previous, ...rest } = next;
  return deprecation === undefined ? rest : { ...rest, deprecation };
}

export class DeprecationListSource extends Context.Service<
  DeprecationListSource,
  {
    /** The verified list, or `null` when the feed answers 404. */
    readonly fetch: Effect.Effect<ReadonlyArray<DeprecatedRelease> | null, DeprecationListError>;
  }
>()("@t3tools/desktop/updates/deprecationList/DeprecationListSource") {}

export const makeSource = Effect.fn("DeprecationListSource.make")(function* (options: {
  readonly feedUrl: string | undefined;
  readonly publicKeys: ReadonlyArray<string>;
}) {
  const { feedUrl, publicKeys } = options;
  // GitHub answers a release asset download with a redirect, which undici does not follow.
  const client = HttpClient.withScope(HttpClient.followRedirects(yield* HttpClient.HttpClient));

  /** The file's text, or `null` when the feed does not have it. */
  const read = Effect.fnUntraced(function* (url: string) {
    const response = yield* client.execute(HttpClientRequest.get(url));
    if (response.status === 404) return null;
    if (response.status !== 200) {
      return yield* new DeprecationListError({ reason: "status", status: response.status });
    }
    let size = 0;
    const chunks = yield* response.stream.pipe(
      Stream.takeWhile((chunk) => {
        size += chunk.length;
        return size <= DEPRECATION_LIST_MAX_BYTES;
      }),
      Stream.runCollect,
    );
    if (size > DEPRECATION_LIST_MAX_BYTES) {
      return yield* new DeprecationListError({ reason: "too-large" });
    }
    const text = Buffer.concat(chunks).toString("utf8");
    if (
      response.headers["content-type"]?.toLowerCase().includes("text/html") === true ||
      /^\s*<(?:!doctype|html)/i.test(text)
    ) {
      return yield* new DeprecationListError({ reason: "html" });
    }
    return text;
  });

  const fetch = Effect.gen(function* () {
    if (feedUrl === undefined) return null;
    // A publish replaces the two files one after the other, so a mismatch is read once more.
    for (let attempt = 0; attempt < 2; attempt++) {
      const text = yield* read(new URL(DEPRECATION_LIST_FILE, feedUrl).href);
      if (text === null) return null;
      const signature = yield* read(new URL(DEPRECATION_LIST_SIGNATURE_FILE, feedUrl).href);
      if (signature !== null && isSignedUpdateManifest(text, signature, publicKeys)) {
        const list = parseDeprecationList(text);
        if (list === null) return yield* new DeprecationListError({ reason: "invalid" });
        return deprecatedReleases(list);
      }
    }
    return yield* new DeprecationListError({ reason: "signature" });
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: DEPRECATION_LIST_TIMEOUT,
      orElse: () => Effect.fail(new DeprecationListError({ reason: "request" })),
    }),
    Effect.catchTags({
      HttpClientError: () => Effect.fail(new DeprecationListError({ reason: "request" })),
    }),
    Effect.withSpan("DeprecationListSource.fetch"),
  );

  return DeprecationListSource.of({ fetch });
});

export const layer = Layer.effect(
  DeprecationListSource,
  makeSource({ feedUrl: APP_UPDATE_FEED_URL, publicKeys: APP_UPDATE_PUBLIC_KEYS }),
);

export const layerTest = (fetch: DeprecationListSource["Service"]["fetch"] = Effect.succeed([])) =>
  Layer.succeed(DeprecationListSource, DeprecationListSource.of({ fetch }));
