import { Headers } from "effect/http";
import { inetAddressFromIpStringUnsafe } from "effect/net/NetAddress";
import * as Option from "effect/Option";
import { describe, expect, it } from "@effect/vitest";

import {
  classifyRequestTransport,
  isPrivateTransport,
  isSameAddressRequest,
} from "./transportSecurity.ts";

const request = (headers: Record<string, string>, remoteAddress?: string) => ({
  headers: Headers.fromInput(headers),
  remoteAddress: remoteAddress === undefined ? Option.none() : Option.some(remoteAddress),
});

describe("classifyRequestTransport", () => {
  it("loopback peers without forwarding headers are loopback", () => {
    expect(classifyRequestTransport(request({}, "127.0.0.1"))).toBe("loopback");
    expect(classifyRequestTransport(request({}, "::1"))).toBe("loopback");
    // SSH port forwards present as loopback traffic and count as loopback.
    expect(classifyRequestTransport(request({}, "::ffff:127.0.0.1"))).toBe("loopback");
  });

  it("Tailscale peers are tailnet, whether IPv4 CGNAT or the ULA prefix", () => {
    expect(classifyRequestTransport(request({}, "100.72.10.4"))).toBe("tailscale");
    expect(classifyRequestTransport(request({}, "fd7a:115c:a1e0::12"))).toBe("tailscale");
    // Shared-address-space addresses alone could be any CGNAT VPN; the ULA
    // prefix and .ts.net names are what identify Tailscale. Both pass the
    // private-transport gate, so a misclassification never locks anyone out.
    expect(isPrivateTransport(classifyRequestTransport(request({}, "100.100.2.3")))).toBe(true);
  });

  it("Cloudflare tunnel headers mark a tunnel even from a loopback peer", () => {
    expect(
      classifyRequestTransport(request({ "cf-connecting-ip": "203.0.113.9" }, "127.0.0.1")),
    ).toBe("tunnel");
    expect(classifyRequestTransport(request({ "cf-ray": "8f1b" }, "127.0.0.1"))).toBe("tunnel");
  });

  it("a loopback proxy is judged by the client it forwards for", () => {
    expect(
      classifyRequestTransport(request({ "x-forwarded-for": "100.72.10.4" }, "127.0.0.1")),
    ).toBe("tailscale");
    expect(
      classifyRequestTransport(request({ "x-forwarded-for": "203.0.113.9" }, "127.0.0.1")),
    ).toBe("lan-or-proxy");
  });

  it.each<[string, Record<string, string>, string]>([
    // This machine: the desktop app, the CLI, an SSH port forward, and the dev server, whose
    // proxy adds nothing of its own.
    ["no proxy", {}, "loopback"],
    ["a local proxy for this machine", { "x-forwarded-for": "127.0.0.1" }, "loopback"],
    ["a mapped local address", { "x-forwarded-for": "::ffff:127.0.0.1" }, "loopback"],
    ["two local proxies", { "x-forwarded-for": "127.0.0.1, ::1" }, "loopback"],
    ["Forwarded for this machine", { forwarded: 'for="[::1]:4711";proto=http' }, "loopback"],
    // Tailscale Serve, also through the dev server.
    ["Tailscale Serve", { "x-forwarded-for": "100.72.10.4" }, "tailscale"],
    ["Tailscale Serve over IPv6", { "x-forwarded-for": "fd7a:115c:a1e0::12" }, "tailscale"],
    [
      "a remote client behind a local entry",
      { "x-forwarded-for": "127.0.0.1, 203.0.113.9" },
      "lan-or-proxy",
    ],
    [
      "a remote client before a local entry",
      { "x-forwarded-for": "203.0.113.9, 127.0.0.1" },
      "lan-or-proxy",
    ],
    [
      "a remote client behind a tailnet entry",
      { "x-forwarded-for": "100.72.10.4, 203.0.113.9" },
      "lan-or-proxy",
    ],
    ["a client the proxy left empty", { "x-forwarded-for": "" }, "lan-or-proxy"],
    ["Forwarded for a remote client", { forwarded: "for=203.0.113.9" }, "lan-or-proxy"],
    [
      "Forwarded with a second client",
      { forwarded: "for=127.0.0.1, For=203.0.113.9" },
      "lan-or-proxy",
    ],
    ["Forwarded with a hidden client", { forwarded: "for=_hidden;proto=https" }, "lan-or-proxy"],
    ["Forwarded without a client", { forwarded: "proto=https;by=127.0.0.1" }, "lan-or-proxy"],
    [
      "headers that disagree",
      { "x-forwarded-for": "127.0.0.1", forwarded: "for=203.0.113.9" },
      "lan-or-proxy",
    ],
  ])("a loopback peer with %s", (_name, headers, kind) => {
    expect(classifyRequestTransport(request(headers, "127.0.0.1"))).toBe(kind);
  });

  it("everything else is LAN or proxy", () => {
    expect(classifyRequestTransport(request({}, "192.168.1.20"))).toBe("lan-or-proxy");
    expect(classifyRequestTransport(request({}, "203.0.113.9"))).toBe("lan-or-proxy");
    expect(classifyRequestTransport(request({}))).toBe("lan-or-proxy");
  });

  it("private transports are loopback and Tailscale only", () => {
    expect(isPrivateTransport("loopback")).toBe(true);
    expect(isPrivateTransport("tailscale")).toBe(true);
    expect(isPrivateTransport("tunnel")).toBe(false);
    expect(isPrivateTransport("lan-or-proxy")).toBe(false);
  });
});

describe("isSameAddressRequest", () => {
  const between = (
    peer: string,
    localAddress: string,
    { listen = "192.168.1.60", headers = {} as Record<string, string> } = {},
  ) =>
    isSameAddressRequest(
      { ...request(headers, peer), source: { socket: { localAddress } } },
      inetAddressFromIpStringUnsafe(listen, 3773),
    );

  it("is true only when both ends are the address the server listens on", () => {
    expect(between("192.168.1.60", "192.168.1.60")).toBe(true);
    expect(between("::ffff:192.168.1.60", "192.168.1.60")).toBe(true);
    expect(between("192.168.1.61", "192.168.1.60")).toBe(false);
    expect(between("192.168.1.61", "192.168.1.61")).toBe(false);
    expect(
      isSameAddressRequest(
        { ...request({}, "192.168.1.60"), source: {} },
        inetAddressFromIpStringUnsafe("192.168.1.60", 3773),
      ),
    ).toBe(false);
  });

  it.each(["0.0.0.0", "::"])("is false while the server listens on %s", (listen) => {
    expect(between("192.168.1.60", "192.168.1.60", { listen })).toBe(false);
  });

  it.each([
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "x-real-ip",
    "forwarded",
    "via",
    "cf-ray",
    "cf-connecting-ip",
  ])("is false for a request with %s", (header) => {
    expect(between("192.168.1.60", "192.168.1.60", { headers: { [header]: "x" } })).toBe(false);
  });
});
