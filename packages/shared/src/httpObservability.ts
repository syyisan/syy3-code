import * as Effect from "effect/Effect";
import { UrlParams } from "effect/http";

const EVERY_NAME: ReadonlyArray<RegExp> = [/^/];

/**
 * `url` with its userinfo and every query value redacted, for a URL an operator configured,
 * whose credentials can sit under any parameter name.
 */
export const redactConfiguredUrl = (url: string): string => UrlParams.redactUrl(url, EVERY_NAME);

/** Redacts every query value in the URLs of HTTP requests, spans and errors `effect` makes. */
export const redactingEveryUrlParam = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.provideService(effect, UrlParams.CurrentRedactedNames, EVERY_NAME);
