import * as NodeNet from "node:net";

const isLoopbackHost = (hostname: string): boolean => {
  const host = hostname.startsWith("[") ? hostname.slice(1, -1) : hostname;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (NodeNet.isIPv4(host)) return host.startsWith("127.");
  return host === "::1";
};

/**
 * Where T3 may send an upstream credential: HTTPS anywhere, plain HTTP only to this machine.
 * A URL with userinfo is refused, since fetch would turn it into another credential.
 */
export const parseCredentialDestination = (text: string): URL | undefined => {
  if (!URL.canParse(text)) return undefined;
  const url = new URL(text);
  if (url.username !== "" || url.password !== "") return undefined;
  if (url.protocol === "https:") return url;
  return url.protocol === "http:" && isLoopbackHost(url.hostname) ? url : undefined;
};

const internalAddresses = new NodeNet.BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.168.0.0", 16],
] as const) {
  internalAddresses.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 127],
  ["fc00::", 7],
  ["fe80::", 10],
] as const) {
  internalAddresses.addSubnet(network, prefix, "ipv6");
}

/** By how it is written only: what a name resolves to can differ from the connection made later. */
const isInternalHost = (hostname: string): boolean => {
  const host = hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const family = NodeNet.isIP(host);
  if (family !== 0) return internalAddresses.check(host, family === 4 ? "ipv4" : "ipv6");
  return /(?:^|\.)(?:localhost|local|internal)$/.test(host);
};

/**
 * Whether a server elsewhere points T3 at this machine or its network. Its OAuth metadata may name
 * any address, and only a server that is itself here has a reason to name one here.
 */
export const pointsInside = (from: URL, to: URL): boolean =>
  (isLoopbackHost(to.hostname.replace(/\.$/, "")) && !isLoopbackHost(from.hostname)) ||
  (isInternalHost(to.hostname) && !isInternalHost(from.hostname));
