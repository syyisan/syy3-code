import { EnvironmentId, type ServerConfig } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { makeServerConfigReuse } from "./serverConfigReuse.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");

it.effect("decodes a stored config again only after its text changes or it is forgotten", () =>
  Effect.gen(function* () {
    const reuse = makeServerConfigReuse();
    const decoded: string[] = [];
    const load = (raw: string) =>
      reuse.load(ENVIRONMENT_ID, raw, (text) =>
        Effect.sync(() => {
          decoded.push(text);
          return Option.some({ cwd: text } as ServerConfig);
        }),
      );

    const first = yield* load("a");
    expect(yield* load("a")).toBe(first);
    expect(decoded).toEqual(["a"]);

    expect(Option.getOrThrow(yield* load("b")).cwd).toBe("b");
    reuse.forget(ENVIRONMENT_ID);
    yield* load("b");
    expect(decoded).toEqual(["a", "b", "b"]);
  }),
);
