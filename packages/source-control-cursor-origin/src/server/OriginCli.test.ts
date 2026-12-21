import { assert, it } from "@effect/vitest";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Schema from "effect/Schema";

import * as OriginCli from "./OriginCli.ts";

const CWD = "/repo";
const output = TestSourceControlHost.processOutput;
const status = (email: string) =>
  output(JSON.stringify({ authenticated: true, tokenValid: true, account: { email } }));

it.effect("a sign-in status read before the token was refused does not name the account", () =>
  Effect.gen(function* () {
    const readingStatus = yield* Deferred.make<void>();
    const finishStatus = yield* Deferred.make<void>();
    let signedIn = "old";
    let statusReads = 0;
    const cli = yield* OriginCli.make.pipe(
      Effect.provide(
        TestSourceControlHost.layer({
          process: {
            run: (input) =>
              Effect.gen(function* () {
                if (input.args[1] === "token") return output(signedIn);
                const answer = status(`${signedIn}@example.com`);
                if (statusReads++ === 0) {
                  yield* Deferred.succeed(readingStatus, undefined);
                  yield* Deferred.await(finishStatus);
                }
                return answer;
              }),
          },
        }),
      ),
      Effect.provideService(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response("{}", {
                status: request.headers.authorization === "Bearer old" ? 401 : 200,
              }),
            ),
          ),
        ),
      ),
    );
    const request = cli.api(
      { cwd: CWD, operation: "test", path: "/v1/origin/namespaces" },
      Schema.Struct({}),
    );

    const reading = yield* cli.viewer(CWD).pipe(Effect.forkChild);
    yield* Deferred.await(readingStatus);
    // Keeps the old token, so the request after the new sign-in has it refused.
    assert.strictEqual((yield* Effect.exit(request))._tag, "Failure");
    signedIn = "new";
    yield* request;
    yield* Deferred.succeed(finishStatus, undefined);

    assert.strictEqual(yield* Fiber.join(reading), "new@example.com");
    assert.strictEqual(yield* cli.viewer(CWD), "new@example.com");
  }).pipe(Effect.scoped),
);
