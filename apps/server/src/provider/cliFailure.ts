import { redactProviderFailureText } from "@t3tools/provider-core/server/failure";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

/** What a vendor CLI or install script printed before it failed, for the server log. */

const MAX_CAPTURED_LENGTH = 16_384;
const MAX_LOGGED_LENGTH = 4_096;
const REDACTED = "[REDACTED]";
const ANSI_ESCAPE = /\u001b(?:\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\[[0-9;?]*[ -/]*[@-~])/gu;
const SECRET_NAME = /token|secret|password|passwd|credential|api_?key|auth|proxy/iu;

/** Values the process got in its environment that its output must not carry into a log. */
const environmentSecrets = (env: NodeJS.ProcessEnv): ReadonlyArray<string> =>
  Object.entries(env).flatMap(([name, value]) => {
    if (!value || !SECRET_NAME.test(name)) return [];
    if (!/proxy/iu.test(name)) return value.length < 8 ? [] : [value];
    const userInfo = /^(?:[a-z][\w+.-]*:\/\/)?([^/\s]*)@/iu.exec(value)?.[1];
    if (!userInfo) return [];
    const password = userInfo.slice(userInfo.indexOf(":") + 1);
    return [userInfo, ...(password === "" ? [] : [password])];
  });

/**
 * Removes credentials, one-time codes and account names. `secrets` are exact strings to remove, such
 * as a code the user pasted.
 */
export function redactCliOutput(
  text: string,
  input: { readonly env?: NodeJS.ProcessEnv; readonly secrets?: ReadonlyArray<string> } = {},
): string {
  const known = [...(input.secrets ?? []), ...environmentSecrets(input.env ?? {})]
    .filter((secret) => secret !== "")
    .toSorted((left, right) => right.length - left.length);
  const plain = text.replace(ANSI_ESCAPE, "").replace(/\r\n?/gu, "\n");
  return (
    redactProviderFailureText(
      known.reduce((result, secret) => result.replaceAll(secret, REDACTED), plain),
    )
      // `user:password@host` without a scheme or with one other than HTTP, and email addresses.
      .replace(/[^\s/@"'<>]+@(?=[^\s@])/gu, `${REDACTED}@`)
      // An unlabelled token or code: long, and mixing letters with digits.
      .replace(/\b(?=[\w-]*[A-Za-z])(?=[\w-]*\d)[\w-]{24,}\b/gu, REDACTED)
      .trim()
  );
}

export interface CliOutputTail {
  readonly push: (chunk: string) => void;
  /** The end of the output, without a line the limit cut in two. */
  readonly read: () => string;
}

export function makeCliOutputTail(): CliOutputTail {
  let text = "";
  let cut = false;
  return {
    push: (chunk) => {
      text += chunk;
      if (text.length <= MAX_CAPTURED_LENGTH) return;
      text = text.slice(-MAX_CAPTURED_LENGTH);
      cut = true;
    },
    // Half of a secret would not match any pattern, so the cut line goes as a whole.
    read: () => (cut ? text.slice(text.search(/[\r\n]|$/u)).trimStart() : text),
  };
}

export const captureCliOutput = <E>(stream: Stream.Stream<Uint8Array, E>, tail: CliOutputTail) =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runForEach((chunk) => Effect.sync(() => tail.push(chunk))),
    Effect.ignore,
  );

const REASONS: ReadonlyArray<readonly [RegExp, string]> = [
  [
    /could not resolve proxy|curl: \(5\)/iu,
    "The proxy server's name could not be found. Check the proxy settings in the server's environment.",
  ],
  [
    /\b407\b.*prox|prox.*\b407\b|proxy authentication required/iu,
    "The proxy server asked for a user name and password. Add them to the proxy settings in the server's environment.",
  ],
  [
    /could not resolve host|curl: \(6\)|\bENOTFOUND\b|\bEAI_AGAIN\b|remote name could not be resolved|no such host is known|name resolution/iu,
    "A download or sign-in server's name could not be found. Check this computer's internet connection and DNS.",
  ],
  [
    /curl: \((?:35|51|58|60|77)\)|certificate (?:verify failed|has expired|problem)|unable to get (?:local )?issuer certificate|self[- ]signed certificate|SELF_SIGNED_CERT|could not establish trust relationship/iu,
    "The secure connection was not trusted. A proxy or security software may be inspecting it; its certificate must be trusted on this computer.",
  ],
  [
    /curl: \((?:7|28|52|56)\)|\bECONNREFUSED\b|\bETIMEDOUT\b|\bECONNRESET\b|connection (?:timed out|refused)|failed to connect|unable to connect to the remote server/iu,
    "A download or sign-in server did not answer. Check this computer's internet connection, and set a proxy if its network needs one.",
  ],
  [
    /no space left on device|not enough space on the disk|\bENOSPC\b/iu,
    "The disk is full. Free some space on it.",
  ],
  [
    /curl:.*not found|curl.*is required/iu,
    "curl is not installed on this computer. Install it first.",
  ],
  [
    /permission denied|\bEACCES\b|\bEPERM\b|access to the path .* is denied/iu,
    "A file or folder could not be written, because this user does not have permission.",
  ],
];
const HTTP_STATUS =
  /(?:requested URL returned error|\(22\)[^\n]*error|status code)\D{0,20}([45]\d\d)\b/iu;

/**
 * Why a CLI failed, when its output shows a cause the user can act on. Fixed text only: it reaches
 * every client that can see the provider, so it never quotes the output.
 */
export function describeCliFailure(output: string): string | undefined {
  const reason = REASONS.find(([pattern]) => pattern.test(output))?.[1];
  if (reason !== undefined) return reason;
  const status = HTTP_STATUS.exec(output)?.[1];
  return status === undefined
    ? undefined
    : `The download or sign-in server refused the request (HTTP ${status}). Try again later, or check whether this network blocks it.`;
}

/** Appends the reason, or points to the log when the output holds more than the message says. */
export function withCliFailureReason(detail: string, output: string): string {
  if (output.trim() === "") return detail;
  return `${detail} ${describeCliFailure(output) ?? "The server log has its last output."}`;
}

export const logCliFailure = (
  message: string,
  input: {
    readonly output: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly secrets?: ReadonlyArray<string>;
    readonly annotations?: Readonly<Record<string, unknown>>;
  },
) => {
  const output = redactCliOutput(input.output, input);
  // Redacted first, so that the cut cannot leave half a secret.
  return Effect.logWarning(message, {
    ...input.annotations,
    output: output.length > MAX_LOGGED_LENGTH ? `…${output.slice(-MAX_LOGGED_LENGTH)}` : output,
  });
};
