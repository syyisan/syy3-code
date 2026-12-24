// @effect-diagnostics nodeBuiltinImport:off - the test runs a real TLS h2 server to see which protocol fetch negotiates.
import * as NodeDns from "node:dns";
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as Undici from "undici";
import { afterAll, afterEach, beforeAll, describe, expect, vi } from "vite-plus/test";

import {
  builtinFetchUsesHttp2,
  ignoreMacosTypeOfServiceEinval,
  installHttp1FetchDispatcher,
  trustSystemCertificates,
} from "./outboundHttp.ts";
import * as PeerNameLookup from "./peer/PeerNameLookup.ts";

// Non-secret, self-signed 127.0.0.1 certificate, valid until 2126; ALPN h2 requires TLS.
const TEST_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQg3EwCztQysKTvzdcR
g0LWq+axzUd4tHi9PyMdqh7PlGShRANCAARfQpoLgv/tOsHWCLriDza7Ruaey2b7
mR/nS6mLu6W7+agkEqDm0mE3F/ngpPjL4Jj0IGadeMcKNKFRSBgiLdfn
-----END PRIVATE KEY-----
`;
const TEST_CERT = `-----BEGIN CERTIFICATE-----
MIIBsDCCAVagAwIBAgIUWbn2Wt5kTxii1UU57NJMt/wTaUgwCgYIKoZIzj0EAwIw
JDEiMCAGA1UEAwwZdDNjb2RlIG91dGJvdW5kIGh0dHAgdGVzdDAgFw0yNjEwMTEy
MjQyMzZaGA8yMTI2MDkxNzIyNDIzNlowJDEiMCAGA1UEAwwZdDNjb2RlIG91dGJv
dW5kIGh0dHAgdGVzdDBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABF9CmguC/+06
wdYIuuIPNrtG5p7LZvuZH+dLqYu7pbv5qCQSoObSYTcX+eCk+MvgmPQgZp14xwo0
oVFIGCIt1+ejZDBiMB0GA1UdDgQWBBSsekAc30Q/zdIE/tvVDQKJL5oiCDAfBgNV
HSMEGDAWgBSsekAc30Q/zdIE/tvVDQKJL5oiCDAPBgNVHRMBAf8EBTADAQH/MA8G
A1UdEQQIMAaHBH8AAAEwCgYIKoZIzj0EAwIDSAAwRQIgebUrkyP56242EJB7nCV7
A+Ke/q0rNPya3fjQa9O5B+kCIQC1SfmdNaFcNJ4JINlus4FfrRnfKiADS2MIJR9f
99BN0A==
-----END CERTIFICATE-----
`;

// Non-secret chain for 127.0.0.1: a root and leaf valid until 2126, and two certificates for one
// intermediate key, a valid one the server sends and one that expired in 2001.
const CHAIN_ROOT = `-----BEGIN CERTIFICATE-----
MIIBtDCCAVmgAwIBAgIUNYewn5+s6e8r35ZFwBVWs2qONHUwCgYIKoZIzj0EAwIw
JjEkMCIGA1UEAwwbdDNjb2RlIGV4cGlyZWQgQ0EgdGVzdCByb290MCAXDTI2MTIy
MzAwMzUwMloYDzIxMjYxMTI5MDAzNTAyWjAmMSQwIgYDVQQDDBt0M2NvZGUgZXhw
aXJlZCBDQSB0ZXN0IHJvb3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAARIozrG
pMqj0kvBTESLQwfRPjJaH8TsqQC9jFvJfdN1DYGvh0tIv4zWjiFvERQyYVFkXRmj
qZbLikUu+9Q2UmJHo2MwYTAdBgNVHQ4EFgQUg3WMovbmngczPrK4tgQuxWmYXY8w
HwYDVR0jBBgwFoAUg3WMovbmngczPrK4tgQuxWmYXY8wDwYDVR0TAQH/BAUwAwEB
/zAOBgNVHQ8BAf8EBAMCAgQwCgYIKoZIzj0EAwIDSQAwRgIhAPGkgSfRsq8Fau/f
DAEMupeegAmMhaZMVMXefCO6Ve4CAiEApzDlMhUFRSpDFIDvvSXNBrbRut7Emyi6
hHIKvfBxyh0=
-----END CERTIFICATE-----
`;
const CHAIN_INTERMEDIATE = `-----BEGIN CERTIFICATE-----
MIIBujCCAWGgAwIBAgIUOgdCTr12GXWw2gl+WJejjMFp/lYwCgYIKoZIzj0EAwIw
JjEkMCIGA1UEAwwbdDNjb2RlIGV4cGlyZWQgQ0EgdGVzdCByb290MCAXDTI2MTIy
MzAwMzUwMloYDzIxMjYxMTI5MDAzNTAyWjAuMSwwKgYDVQQDDCN0M2NvZGUgZXhw
aXJlZCBDQSB0ZXN0IGludGVybWVkaWF0ZTBZMBMGByqGSM49AgEGCCqGSM49AwEH
A0IABFqJ9+gh4cp+xdniAzmPWJqmSJgwvRhCc5PajIy7sN9DE/ZGtNDQNc71pHgq
TnIYx8suUWem4swmAHxODJc7UP+jYzBhMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0P
AQH/BAQDAgIEMB0GA1UdDgQWBBRsZuZ/PKxYzqPj7aEpE2r3WV8ZFDAfBgNVHSME
GDAWgBSDdYyi9uaeBzM+sri2BC7FaZhdjzAKBggqhkjOPQQDAgNHADBEAiBMUW2n
5KvzdX8A56746aSkFhVmFjzff2xP4Kbvmx12fwIgYbRAPiM64RPupYCfz53gGBVU
9y6NQS9y0teV0yUpa1Q=
-----END CERTIFICATE-----
`;
const CHAIN_EXPIRED_INTERMEDIATE = `-----BEGIN CERTIFICATE-----
MIIBpzCCAUygAwIBAgIBATAKBggqhkjOPQQDAjAmMSQwIgYDVQQDDBt0M2NvZGUg
ZXhwaXJlZCBDQSB0ZXN0IHJvb3QwHhcNMDAwMTAxMDAwMDAwWhcNMDEwMTAxMDAw
MDAwWjAuMSwwKgYDVQQDDCN0M2NvZGUgZXhwaXJlZCBDQSB0ZXN0IGludGVybWVk
aWF0ZTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABFqJ9+gh4cp+xdniAzmPWJqm
SJgwvRhCc5PajIy7sN9DE/ZGtNDQNc71pHgqTnIYx8suUWem4swmAHxODJc7UP+j
YzBhMA8GA1UdEwEB/wQFMAMBAf8wDgYDVR0PAQH/BAQDAgIEMB0GA1UdDgQWBBRs
ZuZ/PKxYzqPj7aEpE2r3WV8ZFDAfBgNVHSMEGDAWgBSDdYyi9uaeBzM+sri2BC7F
aZhdjzAKBggqhkjOPQQDAgNJADBGAiEAzipYNvzj5+FOdOxyYi589+Avg2iq99fF
bmJeoMTP4ooCIQCy75D4N4uEtp4xtw0U45xp8N8g0p7mZ4IwezUafgNing==
-----END CERTIFICATE-----
`;
const CHAIN_LEAF = `-----BEGIN CERTIFICATE-----
MIIBpTCCAUqgAwIBAgIUAkAz6XAR6cnLeG/76hsZpc+1cr8wCgYIKoZIzj0EAwIw
LjEsMCoGA1UEAwwjdDNjb2RlIGV4cGlyZWQgQ0EgdGVzdCBpbnRlcm1lZGlhdGUw
IBcNMjYxMjIzMDAzNTAyWhgPMjEyNjExMjkwMDM1MDJaMBQxEjAQBgNVBAMMCTEy
Ny4wLjAuMTBZMBMGByqGSM49AgEGCCqGSM49AwEHA0IABMvagYOI/CYyqcYMCF+3
IcOj4isZo/mwHwxL/H5eFG/tQI8Inyc25D37uBmcBsWL9faPyCFTygV6KstAKXnK
U7CjXjBcMA8GA1UdEQQIMAaHBH8AAAEwCQYDVR0TBAIwADAfBgNVHSMEGDAWgBRs
ZuZ/PKxYzqPj7aEpE2r3WV8ZFDAdBgNVHQ4EFgQUaxWz0X7C8Tnynw7kVAr8rAMc
vKIwCgYIKoZIzj0EAwIDSQAwRgIhAO6ItYzw2vzezU44KLV7jwTQ6SndrMDgkpzn
wtIT39aGAiEA9iBm5x7qlL3xHvhNhHjGddw0Wb3cIQYz+XzXZd+OHWY=
-----END CERTIFICATE-----
`;
const CHAIN_LEAF_KEY = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgHRPsc4q83fzHRJMj
PguWF8jDBoFGQ59OyQR5UrRqr0ChRANCAATL2oGDiPwmMqnGDAhftyHDo+IrGaP5
sB8MS/x+XhRv7UCPCJ8nNuQ9+7gZnAbFi/X2j8ghU8oFeirLQCl5ylOw
-----END PRIVATE KEY-----
`;

const server = NodeHttp2.createSecureServer(
  { allowHTTP1: true, key: TEST_KEY, cert: TEST_CERT },
  (request, response) => response.end(request.httpVersion),
);
let origin = "";
const defaultCaCertificates = NodeTls.getCACertificates("default");
const defaultDispatcher = Undici.getGlobalDispatcher();
const defaultAttemptTimeout = NodeNet.getDefaultAutoSelectFamilyAttemptTimeout();

beforeAll(async () => {
  NodeTls.setDefaultCACertificates([...defaultCaCertificates, TEST_CERT]);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `https://127.0.0.1:${(server.address() as NodeNet.AddressInfo).port}/`;
});

afterEach(() => {
  Undici.setGlobalDispatcher(defaultDispatcher);
  NodeNet.setDefaultAutoSelectFamilyAttemptTimeout(defaultAttemptTimeout);
});

afterAll(async () => {
  NodeTls.setDefaultCACertificates(defaultCaCertificates);
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const versionViaGlobalDispatcher = async () => (await Undici.request(origin)).body.text();

const versionViaBuiltinFetch = () =>
  HttpClient.get(origin).pipe(
    Effect.flatMap((response) => response.text),
    Effect.provide(FetchHttpClient.layer),
  );

describe("installHttp1FetchDispatcher", () => {
  it("makes the global dispatcher negotiate HTTP/1.1 and keeps the env proxy agent", async () => {
    Undici.setGlobalDispatcher(new Undici.Agent());
    expect(await versionViaGlobalDispatcher()).toBe("2.0");

    installHttp1FetchDispatcher();
    expect(await versionViaGlobalDispatcher()).toBe("1.1");

    Undici.setGlobalDispatcher(new Undici.EnvHttpProxyAgent());
    installHttp1FetchDispatcher();
    expect(Undici.getGlobalDispatcher()).toBeInstanceOf(Undici.EnvHttpProxyAgent);
  });

  // Only bundled undici 8 (Node 26+) offers fetch h2 and can prove dispatcher replacement.
  it.effect.runIf(builtinFetchUsesHttp2(process.versions.undici))(
    "moves the built-in fetch off HTTP/2",
    () =>
      Effect.gen(function* () {
        expect(yield* versionViaBuiltinFetch()).toBe("2.0");
        installHttp1FetchDispatcher();
        expect(yield* versionViaBuiltinFetch()).toBe("1.1");
      }),
  );
});

describe("trustSystemCertificates", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("preserves OpenSSL trust when only extra certificates are enumerable", () => {
    trustSystemCertificates({
      getCACertificates: (type) =>
        type === "system" ? [TEST_CERT] : [NodeTls.rootCertificates[0]!],
      setDefaultCACertificates: () => expect.unreachable("OpenSSL roots cannot be replaced"),
    });
  });

  it("skips an expired system CA", () => {
    vi.useFakeTimers({ toFake: ["Date"], now: Date.UTC(2127, 0, 1) });
    try {
      trustSystemCertificates({
        getCACertificates: (type) => {
          if (type === "system") return [TEST_CERT];
          return type === "default" ? [NodeTls.rootCertificates[0]!] : [];
        },
        setDefaultCACertificates: () => expect.unreachable("The only new CA has expired"),
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it.effect("keeps a valid chain working when the store holds its expired issuer", () =>
    Effect.gen(function* () {
      const previous = NodeTls.getCACertificates("default");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeTls.setDefaultCACertificates(previous)),
      );
      NodeTls.setDefaultCACertificates([CHAIN_ROOT]);
      const chainServer = yield* Effect.acquireRelease(
        Effect.promise(async () => {
          const server = NodeTls.createServer(
            { key: CHAIN_LEAF_KEY, cert: CHAIN_LEAF + CHAIN_INTERMEDIATE },
            (socket) => socket.end(),
          );
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          return server;
        }),
        (server) => Effect.promise(() => new Promise((resolve) => server.close(resolve))),
      );
      const { port } = chainServer.address() as NodeNet.AddressInfo;

      trustSystemCertificates({
        getCACertificates: (type) =>
          type === "system" ? [CHAIN_EXPIRED_INTERMEDIATE] : NodeTls.getCACertificates(type),
        setDefaultCACertificates: NodeTls.setDefaultCACertificates,
      });

      const handshake = yield* Effect.promise(
        () =>
          new Promise<string>((resolve) => {
            const socket = NodeTls.connect({ host: "127.0.0.1", port }, () => {
              socket.end();
              resolve("trusted");
            });
            socket.on("error", (error: NodeJS.ErrnoException) => resolve(String(error.code)));
          }),
      );
      expect(handshake).toBe("trusted");
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { path: "Node TLS", fallback: false },
    { path: "the HTTP/1.1 proxy dispatcher", fallback: true },
  ])("trusts a system-only CA via $path", ({ fallback }) =>
    Effect.gen(function* () {
      const previous = NodeTls.getCACertificates("default");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeTls.setDefaultCACertificates(previous)),
      );
      NodeTls.setDefaultCACertificates(defaultCaCertificates);
      vi.stubEnv("no_proxy", "127.0.0.1");
      Undici.setGlobalDispatcher(new Undici.EnvHttpProxyAgent());
      expect(yield* Effect.flip(versionViaBuiltinFetch())).toMatchObject({
        reason: {
          _tag: "TransportError",
          cause: { cause: { code: "DEPTH_ZERO_SELF_SIGNED_CERT" } },
        },
      });
      trustSystemCertificates({
        getCACertificates: (type) =>
          type === "system" ? [TEST_CERT] : NodeTls.getCACertificates(type),
        setDefaultCACertificates: fallback ? undefined : NodeTls.setDefaultCACertificates,
      });
      const version = yield* versionViaBuiltinFetch();
      expect(Undici.getGlobalDispatcher()).toBeInstanceOf(Undici.EnvHttpProxyAgent);
      if (fallback) expect(version).toBe("1.1");
      // Peers use a dispatcher of their own, directly and through a proxy's exclusions.
      for (const proxy of [undefined, { httpsProxy: "http://127.0.0.1:9", noProxy: "127.0.0.1" }]) {
        const peers = PeerNameLookup.makeFetch(NodeDns.lookup, proxy);
        const response = yield* Effect.promise(() =>
          peers.fetch(origin).then(async (answer) => ({ text: await answer.text() })),
        );
        expect(response.text).toBe("1.1");
        yield* Effect.promise(() => peers.close());
      }
    }).pipe(Effect.scoped),
  );
});

const runNode = Effect.fnUntraced(function* (args: Array<string>) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(ChildProcess.make(process.execPath, args));
  return yield* Effect.all(
    {
      stdout: child.stdout.pipe(Stream.decodeText(), Stream.mkString),
      stderr: child.stderr.pipe(Stream.decodeText(), Stream.mkString),
      exitCode: child.exitCode.pipe(Effect.map(Number)),
    },
    { concurrency: "unbounded" },
  );
}, Effect.scoped);

describe("ignoreMacosTypeOfServiceEinval", () => {
  const errnoError = (code: string) =>
    Object.assign(new Error(`setTypeOfService ${code}`), { code, syscall: "setTypeOfService" });

  it("swallows only an Error with code EINVAL on macOS", () => {
    let error: unknown = errnoError("EINVAL");
    const prototype = {
      setTypeOfService(this: NodeNet.Socket, _typeOfService: number): NodeNet.Socket {
        throw error;
      },
    };
    ignoreMacosTypeOfServiceEinval("darwin", prototype);

    const socket = new NodeNet.Socket();
    expect(prototype.setTypeOfService.call(socket, 0)).toBe(socket);

    error = errnoError("EPERM");
    expect(() => prototype.setTypeOfService.call(socket, 0)).toThrow(error);

    error = { code: "EINVAL" };
    expect(() => prototype.setTypeOfService.call(socket, 0)).toThrow();
  });

  // Bundled undici 7 calls this API from a socket callback. Keep the real fetch
  // in a child so an escaped EINVAL exits that process instead of breaking Vitest.
  it.effect.runIf(
    typeof (NodeNet.Socket.prototype as { setTypeOfService?: unknown }).setTypeOfService ===
      "function" && process.versions.undici?.startsWith("7.") === true,
  )("keeps built-in fetch working when setTypeOfService throws EINVAL", () =>
    Effect.gen(function* () {
      const child = yield* runNode([
        "--input-type=module",
        "--eval",
        `
import * as NodeNet from "node:net";
import * as NodeTls from "node:tls";
import { ignoreMacosTypeOfServiceEinval } from ${JSON.stringify(new URL("./outboundHttp.ts", import.meta.url).href)};

NodeTls.setDefaultCACertificates([${JSON.stringify(TEST_CERT)}]);
let calls = 0;
NodeNet.Socket.prototype.setTypeOfService = () => {
  calls++;
  throw Object.assign(new Error("setTypeOfService EINVAL"), { code: "EINVAL" });
};
ignoreMacosTypeOfServiceEinval("darwin");
console.log(await (await fetch(${JSON.stringify(origin)})).text());
if (calls === 0) throw new Error("fetch did not call setTypeOfService");
`,
      ]);
      expect(child.exitCode, child.stderr).toBe(0);
      expect(child.stdout.trim()).toBe("1.1");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
