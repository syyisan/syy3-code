/** Phrases Codex and the system use for a server that didn't start. */
const KNOWN_PHRASE = new RegExp(
  [
    "MCP startup failed",
    "handshaking with MCP server failed",
    "connection (?:closed|refused|reset)",
    "error sending request",
    "dns error",
    "invalid peer certificate",
    "timed out(?: after \\d{1,5} ?(?:ms|seconds|secs|s)\\b)?",
    "no such file or directory",
    "program not found",
    "permission denied",
    "os error \\d{1,5}\\b",
    "not logged in",
    "unauthorized",
    "forbidden",
    "HTTP(?: status)?(?: code)?:? [1-5]\\d\\d\\b",
  ].join("|"),
  "gi",
);

/**
 * Codex quotes what a server answered, which can repeat a request's credentials in any form, so
 * only the phrases known here are kept.
 */
export function codexMcpError(server: string, error: string | null | undefined): string {
  const phrases = knownPhrases(error ?? "");
  return phrases === ""
    ? `MCP server ${server} failed to start.`
    : `MCP client for \`${server}\` failed to start: ${phrases}`;
}

const knownPhrases = (text: string) => [...new Set(text.match(KNOWN_PHRASE) ?? [])].join(": ");

const REQUIRED_SERVERS_FAILED = "required MCP servers failed to initialize:";

/**
 * A server set as `required` fails the whole request that loads its thread, as
 * `… required MCP servers failed to initialize: <name>: <answer>; <name>: <answer>`. Undefined for
 * any other message. Only the first name is certain: an answer can look like the next one.
 */
export function codexRequiredMcpError(message: string): string | undefined {
  const at = message.indexOf(REQUIRED_SERVERS_FAILED);
  if (at === -1) return undefined;
  const failures = message.slice(at + REQUIRED_SERVERS_FAILED.length);
  const server = /^\s*([\w-]{1,128}):\s/.exec(failures)?.[1];
  const phrases = knownPhrases(failures);
  return `${
    server === undefined
      ? "A required MCP server failed to start"
      : `The required MCP server ${server} failed to start`
  }${phrases === "" ? "." : `: ${phrases}`}`;
}
