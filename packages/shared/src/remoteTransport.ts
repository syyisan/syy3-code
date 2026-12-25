import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/** The `code` in the 403 a host sends when its `remoteTransportPolicy` refuses the connection. */
export const REMOTE_TRANSPORT_NOT_ALLOWED_CODE = "REMOTE_TRANSPORT_NOT_ALLOWED";

const decodeRefusal = Schema.decodeUnknownOption(
  Schema.Struct({ code: Schema.Literal(REMOTE_TRANSPORT_NOT_ALLOWED_CODE) }),
);

/** Whether an HTTP answer is that refusal. `body` is its parsed JSON. */
export const isRemoteTransportRefusal = (status: number, body: unknown): boolean =>
  status === 403 && Option.isSome(decodeRefusal(body));
