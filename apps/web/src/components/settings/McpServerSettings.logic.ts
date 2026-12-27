import {
  type McpServerConfig,
  type McpServerConfigWrite,
  type McpServerTransport,
  type McpServerVariable,
  sameMcpServerOrigin,
} from "@t3tools/contracts";

const variablesOf = (transport: McpServerTransport) =>
  transport.type === "stdio" ? transport.env : transport.headers;

/**
 * Names of the blank variables the save would leave empty instead of keeping a stored secret.
 * The server keeps one only under the same name in the same list, marked as before; any other
 * blank value loses the secret, so it has to be typed again.
 */
export function variablesNeedingValue(
  saved: McpServerConfig | undefined,
  next: McpServerConfig,
): ReadonlyArray<string> {
  const before = new Map<string, McpServerVariable>(
    saved?.transport.type === next.transport.type
      ? variablesOf(saved.transport).map((variable) => [variable.name, variable])
      : [],
  );
  const variables = variablesOf(next.transport).flatMap((variable) => {
    if (variable.value.length > 0) return [];
    const previous = before.get(variable.name);
    const hadSecret = previous?.valueRedacted === true;
    if (!hadSecret && previous !== undefined && variable.valueRedacted !== true) return [];
    if (!hadSecret && !variable.sensitive && variable.valueRedacted !== true) return [];
    const kept =
      hadSecret &&
      variable.sensitive &&
      variable.valueRedacted === true &&
      variable.storedAs === undefined;
    return kept ? [] : [variable.name];
  });
  return oauthSecretNeedsValue(saved, next) ? [...variables, "clientSecret"] : variables;
}

function oauthSecretNeedsValue(saved: McpServerConfig | undefined, next: McpServerConfig) {
  const before = saved?.transport;
  const after = next.transport;
  if (before?.type !== "http" || after.type !== "http") return false;
  const previous = before.oauth?.clientSecret;
  const secret = after.oauth?.clientSecret;
  if (secret === undefined || secret.value.length > 0) return false;
  if (previous?.valueRedacted !== true) return secret.valueRedacted === true;
  return !(
    secret.valueRedacted === true &&
    secret.storedAs === undefined &&
    sameMcpServerOrigin(before.url, after.url)
  );
}

const oauthOf = (server: McpServerConfig | undefined) =>
  server?.transport.type === "http" ? server.transport.oauth : undefined;

/** Nothing signs in with an OAuth client yet, so the form edits a saved one but adds none. */
export const addsOAuthClient = (saved: McpServerConfig | undefined, next: McpServerConfig) =>
  oauthOf(next) !== undefined && oauthOf(saved) === undefined;

/** The server as it is sent: an `oauth` the user deleted has to say so, or the save keeps it. */
export function mcpServerWrite(
  saved: McpServerConfig | undefined,
  next: McpServerConfig,
): McpServerConfigWrite {
  const { transport } = next;
  return transport.type === "http" && transport.oauth === undefined && oauthOf(saved) !== undefined
    ? { ...next, transport: { ...transport, oauth: null } }
    : next;
}
