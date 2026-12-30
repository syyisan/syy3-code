export function registryDefersMcpTools(isClaude: boolean) {
  return isClaude ? undefined : "proxy";
}
