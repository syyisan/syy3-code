import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import { HttpIncomingMessage, type HttpServerRequest, HttpServerResponse } from "effect/http";

/**
 * Reads the whole body, or answers 413 past `maxBytes`. Later reads of the same request get the
 * bytes read here, so a handler that takes the request needs no limit of its own.
 */
export const readBodyWithin = (request: HttpServerRequest.HttpServerRequest, maxBytes: number) =>
  request.arrayBuffer.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(maxBytes)),
    Effect.catchTags({
      HttpServerError: (error) =>
        error.reason._tag === "RequestParseError" && error.reason.reason === "BodyTooLarge"
          ? Effect.succeed(HttpServerResponse.empty({ status: 413 }))
          : Effect.fail(error),
    }),
  );
