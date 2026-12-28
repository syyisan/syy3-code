import { assert, it } from "@effect/vitest";
import { ProviderInstanceId, TextGenerationError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import { decodeJsonReply, fromRunner, timeoutResponse } from "./textGenerationOperations.ts";

// regression: #23726 a reply that echoes the schema key replaced the seed title with "title"
it.effect("fails a thread title reply that is only the schema key", () =>
  Effect.gen(function* () {
    const textGeneration = fromRunner("Stub", (request) =>
      decodeJsonReply(request, "Stub", '{"title":"title","needsRefinement":false}'),
    );

    const outcome = yield* textGeneration
      .generateThreadTitle({
        cwd: process.cwd(),
        message: "$implement Issue #140",
        modelSelection: {
          instanceId: ProviderInstanceId.make("pi"),
          model: "anthropic/claude-haiku-4-5",
        },
      })
      .pipe(Effect.match({ onFailure: (error) => error, onSuccess: (result) => result }));

    assert.instanceOf(outcome, TextGenerationError);
    assert.strictEqual(outcome.operation, "generateThreadTitle");
  }),
);

it.effect("times only the answer of a runner that separates out its provider's startup", () =>
  Effect.gen(function* () {
    const branchName = (options: {
      readonly timesResponse: boolean;
      readonly answer: `${number} ${"seconds" | "minute"}`;
    }) =>
      fromRunner(
        "Stub",
        (request) =>
          Effect.sleep("30 seconds").pipe(
            Effect.andThen(
              Effect.sleep(options.answer).pipe(
                options.timesResponse ? timeoutResponse(request) : (answer) => answer,
              ),
            ),
            Effect.andThen(decodeJsonReply(request, "Stub", '{"branch":"add-guide"}')),
          ),
        { timesResponse: options.timesResponse },
      )
        .generateBranchName({
          cwd: process.cwd(),
          message: "Add a guide",
          modelSelection: { instanceId: ProviderInstanceId.make("pi"), model: "haiku" },
          responseTimeout: "20 seconds",
        })
        .pipe(
          Effect.match({
            onFailure: (error) => (error as TextGenerationError).detail,
            onSuccess: ({ branch }) => branch,
          }),
          Effect.forkChild,
        );
    const fibers = yield* Effect.all([
      branchName({ timesResponse: true, answer: "10 seconds" }),
      branchName({ timesResponse: true, answer: "1 minute" }),
      branchName({ timesResponse: false, answer: "10 seconds" }),
    ]);
    yield* TestClock.adjust("2 minutes");
    assert.deepStrictEqual(yield* Effect.forEach(fibers, Fiber.join), [
      "add-guide",
      "Timed out after 20 seconds.",
      "Timed out after 20 seconds.",
    ]);
  }),
);
