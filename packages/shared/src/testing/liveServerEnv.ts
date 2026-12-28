// An agent's shell inside the app carries the address of the server it runs on, and a dev shell the
// address of its dev stack. A test that reads one of these talks to that real server.
const LIVE_SERVER_ENV = new Set([
  "T3CODE_PORT",
  "T3CODE_HOST",
  "T3CODE_RELAY_URL",
  "T3_ACP_MCP_ENDPOINT",
  "T3_ACP_MCP_AUTHORIZATION",
  "VITE_DEV_SERVER_URL",
  "VITE_HTTP_URL",
  "VITE_T3CODE_RELAY_URL",
  "VITE_WS_URL",
]);

/** Windows env names ignore case, so match them that way everywhere. */
export function deleteLiveServerEnv(env: Record<string, string | undefined>): void {
  for (const name of Object.keys(env)) {
    if (LIVE_SERVER_ENV.has(name.toUpperCase())) delete env[name];
  }
}
