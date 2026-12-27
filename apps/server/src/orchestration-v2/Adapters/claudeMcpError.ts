/** Phrases Claude, its HTTP client and the system use for a server that didn't start. */
const KNOWN_PHRASE = new RegExp(
  [
    "connection (?:closed|refused|reset|timed out(?: after \\d{1,6} ?(?:ms|seconds|s)\\b)?)",
    "MCP error -\\d{5}\\b",
    "request timed out",
    "fetch failed",
    "unable to connect",
    "socket hang up",
    "executable not found",
    "no such file or directory",
    "permission denied",
    "unauthorized",
    "forbidden",
    "(?:self[- ]signed|certificate has expired|unable to verify the first certificate)",
    "\\b(?:ENOENT|EACCES|ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EPIPE|EHOSTUNREACH|EAI_AGAIN)\\b",
    "HTTP(?: status)?(?: code)?:? [1-5]\\d\\d\\b",
    "status code:? \\(?[1-5]\\d\\d\\b\\)?",
  ].join("|"),
  "gi",
);

/**
 * Claude quotes what a server answered, which can repeat a request's credentials in any form, so
 * only the phrases known here are kept. Undefined when there are none.
 */
export function claudeMcpError(error: string | undefined): string | undefined {
  const phrases = new Set((error ?? "").match(KNOWN_PHRASE) ?? []);
  return phrases.size === 0 ? undefined : [...phrases].join(": ");
}
