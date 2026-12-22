import type { McpServerConfig, McpServerTransport, McpServerVariable } from "@t3tools/contracts";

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
  return variablesOf(next.transport).flatMap((variable) => {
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
}
