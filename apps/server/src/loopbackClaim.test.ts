// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeHttps from "node:https";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { issueMtlsClientCertificate } from "./auth/MtlsPki.ts";
import { createMtlsHttpsServer, resolveMtlsServerConfig } from "./auth/MtlsServer.ts";
import { claimLoopback, LoopbackClaimError, needsLoopbackClaim } from "./loopbackClaim.ts";

class TlsRequestError extends Schema.TaggedError<TlsRequestError>()("TlsRequestError", {
  cause: Schema.Defect(),
}) {}

function withTempDir<A, E, R>(
  use: (dir: string) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return Effect.acquireUseRelease(
    Effect.sync(() => NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "m3-loopback-test-"))),
    use,
    (dir) => Effect.sync(() => NodeFS.rmSync(dir, { recursive: true, force: true })),
  );
}

function listen(server: NodeNet.Server, port: number, host: string) {
  return Effect.promise(
    () =>
      new Promise<number>((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          const address = server.address();
          if (address === null || typeof address === "string") {
            reject(new Error("Expected a TCP address"));
            return;
          }
          resolve(address.port);
        });
      }),
  );
}

function httpsGet(options: {
  readonly port: number;
  readonly ca: string;
  readonly cert?: string;
  readonly key?: string;
}) {
  return new Promise<{ readonly statusCode: number; readonly body: string }>((resolve, reject) => {
    const req = NodeHttps.request(
      {
        host: "127.0.0.1",
        port: options.port,
        path: "/ping",
        method: "GET",
        ca: options.ca,
        ...(options.cert ? { cert: options.cert } : {}),
        ...(options.key ? { key: options.key } : {}),
        minVersion: "TLSv1.3",
        rejectUnauthorized: true,
      },
      (res) => {
        const chunks: Array<Buffer> = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () =>
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("needsLoopbackClaim", () => {
  it("claims loopback only on Windows when the server binds every interface", () => {
    expect(needsLoopbackClaim("win32", "")).toBe(true);
    expect(needsLoopbackClaim("win32", "0.0.0.0")).toBe(true);
    expect(needsLoopbackClaim("win32", "::")).toBe(true);
    expect(needsLoopbackClaim("win32", "127.0.0.1")).toBe(false);
    expect(needsLoopbackClaim("win32", "192.168.1.20")).toBe(false);
    expect(needsLoopbackClaim("linux", "0.0.0.0")).toBe(false);
    expect(needsLoopbackClaim("darwin", "")).toBe(false);
  });
});

describe("claimLoopback", () => {
  it.live("fails with LoopbackClaimError when another process already holds 127.0.0.1", () =>
    Effect.gen(function* () {
      // Another listener already holds 127.0.0.1 on this port.
      const target = NodeNet.createServer();
      const targetPort = yield* Effect.acquireRelease(listen(target, 0, "127.0.0.1"), () =>
        Effect.sync(() => target.close()),
      );
      const error = yield* claimLoopback(target).pipe(Effect.scoped, Effect.flip);
      expect(error).toBeInstanceOf(LoopbackClaimError);
      expect(error.port).toBe(targetPort);
    }).pipe(Effect.scoped),
  );

  it.live(
    "hands claimed connections to an mTLS server, which still enforces client certificates",
    () =>
      withTempDir((mtlsDir) =>
        Effect.gen(function* () {
          const resolved = yield* resolveMtlsServerConfig({
            enabled: true,
            mtlsDir,
            host: "127.0.0.1",
          });
          const client = yield* issueMtlsClientCertificate({ mtlsDir, label: "trusted-device" });
          const server = createMtlsHttpsServer(resolved, { onRevokedClient: () => {} });
          server.on("request", (_req, res) => {
            res.writeHead(200, { "content-type": "text/plain" }).end("ok");
          });

          // A server that is not listening has no port, so the claim takes an ephemeral one.
          const claim = yield* claimLoopback(server);
          const address = claim.address();
          if (address === null || typeof address === "string") {
            throw new Error("Expected the claim to listen on a TCP address");
          }

          const ok = yield* Effect.promise(() =>
            httpsGet({
              port: address.port,
              ca: client.caCertPem,
              cert: client.certPem,
              key: client.keyPem,
            }),
          );
          expect(ok).toEqual({ statusCode: 200, body: "ok" });

          const withoutCertificate = yield* Effect.tryPromise({
            try: () => httpsGet({ port: address.port, ca: client.caCertPem }),
            catch: (cause) => new TlsRequestError({ cause }),
          }).pipe(Effect.flip);
          expect(withoutCertificate).toBeDefined();
        }).pipe(Effect.scoped),
      ).pipe(Effect.provide(NodeServices.layer)),
  );

  it.live.skipIf(HostProcess.Platform.defaultValue() !== "win32")(
    "takes 127.0.0.1 on a port the server holds on every interface",
    () =>
      Effect.gen(function* () {
        const server = NodeNet.createServer((socket) => socket.end("server"));
        const port = yield* Effect.acquireRelease(listen(server, 0, "0.0.0.0"), () =>
          Effect.sync(() => server.close()),
        );
        const claim = yield* claimLoopback(server);
        expect(claim.address()).toMatchObject({ address: "127.0.0.1", port });

        const body = yield* Effect.promise(
          () =>
            new Promise<string>((resolve, reject) => {
              const socket = NodeNet.connect({ host: "127.0.0.1", port });
              const chunks: Array<Buffer> = [];
              socket.on("data", (chunk) => chunks.push(chunk));
              socket.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
              socket.on("error", reject);
            }),
        );
        expect(body).toBe("server");
      }).pipe(Effect.scoped),
  );
});
