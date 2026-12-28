import { assert, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as TestConsole from "effect/testing/TestConsole";

import { CliInstallError } from "./install.ts";
import { NoRunningServerError } from "./pair.ts";
import { reportCliFailure } from "./plainError.ts";
import { ThreadUsageError } from "./thread.ts";

const report = Effect.fnUntraced(function* (error: Error) {
  const logged: Array<unknown> = [];
  const logger = Logger.make(({ message }) => void logged.push(message));
  yield* reportCliFailure(Cause.fail(error)).pipe(Effect.provide(Logger.layer([logger])));
  return { plain: yield* TestConsole.errorLines, logged: logged.length };
});

it.effect.each([
  {
    kind: "an expected error as its message only",
    error: new NoRunningServerError({
      checkedStatePaths: ["/home/me/server-runtime.json"],
      inLinkedWorktree: false,
      serveCommand: "serve",
    }),
    plain: true,
    logged: 0,
  },
  {
    kind: "an error with an underlying cause in full",
    error: new CliInstallError({ reason: "Could not write.", cause: new Error("EACCES") }),
    plain: false,
    logged: 1,
  },
  {
    kind: "nothing for an error its command already printed",
    error: new ThreadUsageError({ detail: "Pass a prompt." }),
    plain: false,
    logged: 0,
  },
])("the CLI reports $kind", ({ error, plain, logged }) =>
  Effect.gen(function* () {
    assert.deepEqual(yield* report(error), { plain: plain ? [error.message] : [], logged });
  }).pipe(Effect.provide(TestConsole.layer)),
);
