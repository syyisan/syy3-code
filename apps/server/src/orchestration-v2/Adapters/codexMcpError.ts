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
  const phrases = new Set((error ?? "").match(KNOWN_PHRASE) ?? []);
  return phrases.size === 0
    ? `MCP server ${server} failed to start.`
    : `MCP client for \`${server}\` failed to start: ${[...phrases].join(": ")}`;
}
