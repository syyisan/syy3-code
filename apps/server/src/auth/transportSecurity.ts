import type { E2eeMode, RemoteTransportPolicy } from "@t3tools/contracts";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import { formatHost, type SocketAddress } from "effect/net/NetAddress";
import * as Option from "effect/Option";

import {
  isLocalLoopbackHost,
  isSharedAddressSpaceHost,
  isTailnetHost,
} from "@t3tools/shared/hostClassification";

/**
 * How a request reached this server. SSH port-forwards present as loopback
 * traffic, so they count as `loopback`; the client labels them separately.
 */
export type RequestTransportKind = "loopback" | "tailscale" | "tunnel" | "lan-or-proxy";

const TUNNEL_HEADERS = ["cf-connecting-ip", "cf-ray"] as const;

/** Drops the port and brackets a proxy may add, and the IPv4-mapped prefix. */
const bareAddress = (value: string): string =>
  value
    .trim()
    .replace(/^"(.*)"$/, "$1")
    .replace(/^\[([^\]]*)\](?::\d+)?$/, "$1")
    .replace(/^([\d.]+):\d+$/, "$1")
    .replace(/^::ffff:/i, "");

/**
 * Every client address the proxies in front of this server reported. A `Forwarded` element that
 * names no client counts as an unknown address, so it never passes for this machine.
 */
const forwardedAddresses = (
  headers: HttpServerRequest.HttpServerRequest["headers"],
): ReadonlyArray<string> => [
  ...(headers["x-forwarded-for"]?.split(",") ?? []).map(bareAddress),
  ...(headers["forwarded"]?.split(",") ?? []).map((element) =>
    bareAddress(/(?:^|;)\s*for=([^;]*)/i.exec(element)?.[1] ?? ""),
  ),
];

const isTailscaleAddress = (address: string): boolean =>
  isSharedAddressSpaceHost(address) || isTailnetHost(address);

/**
 * Classifies the request by transport origin. A loopback peer with forwarding
 * headers is a local proxy (Tailscale Serve, cloudflared): the clients it
 * forwards for decide the kind, so a tunnel through a local process is still
 * a tunnel. A sender can add entries of its own, so every one of them counts.
 */
export const classifyRequestTransport = (
  request: Pick<HttpServerRequest.HttpServerRequest, "remoteAddress" | "headers">,
): RequestTransportKind => {
  const headers = request.headers;
  for (const header of TUNNEL_HEADERS) {
    if (headers[header] !== undefined) return "tunnel";
  }
  const peer = Option.getOrUndefined(request.remoteAddress);
  if (peer === undefined) return "lan-or-proxy";
  const normalizedPeer = bareAddress(peer);
  if (isTailscaleAddress(normalizedPeer)) return "tailscale";
  if (isLocalLoopbackHost(normalizedPeer)) {
    const remote = forwardedAddresses(headers).filter((address) => !isLocalLoopbackHost(address));
    if (remote.length === 0) return "loopback";
    if (remote.every(isTailscaleAddress)) return "tailscale";
    return "lan-or-proxy";
  }
  return "lan-or-proxy";
};

const FORWARDING_HEADER =
  /^(?:x-forwarded-.*|cf-.*|forwarded|via|x-real-ip|x-client-ip|true-client-ip)$/;

/**
 * Whether this machine reached the one address its server listens on, as its own agents and CLI do
 * when that is a LAN address. Never true on a wildcard address, where they use loopback instead,
 * nor for a request that carries a proxy's header.
 */
export const isSameAddressRequest = (
  request: Pick<HttpServerRequest.HttpServerRequest, "remoteAddress" | "headers" | "source">,
  listenAddress: SocketAddress,
): boolean => {
  if (listenAddress._tag === "UnixPathAddress") return false;
  if (Object.keys(request.headers).some((name) => FORWARDING_HEADER.test(name))) return false;
  const peer = Option.getOrUndefined(request.remoteAddress);
  const local = (request.source as { readonly socket?: { readonly localAddress?: string } }).socket
    ?.localAddress;
  if (peer === undefined || local === undefined) return false;
  const listening = bareAddress(formatHost(listenAddress));
  return bareAddress(peer) === listening && bareAddress(local) === listening;
};

/**
 * Whether a `require` host refuses to send conversation content outside E2EE. Only traffic from
 * this machine is exempt, which includes its desktop app, its CLI and SSH port-forwards.
 */
export const requiresE2ee = (kind: RequestTransportKind, mode: E2eeMode): boolean =>
  mode === "require" && kind !== "loopback";

/** Transports a `private-e2ee-only` server answers. */
export const isPrivateTransport = (kind: RequestTransportKind): boolean =>
  kind === "loopback" || kind === "tailscale";

export const transportAllowedByPolicy = (
  kind: RequestTransportKind,
  policy: RemoteTransportPolicy,
): boolean => policy === "any" || isPrivateTransport(kind);
