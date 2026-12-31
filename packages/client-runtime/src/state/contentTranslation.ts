import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createEnvironmentRpcCommand } from "./runtime.ts";

export function createContentTranslationEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  return {
    /** Runs a model on the environment unless it has this translation saved. */
    translate: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:content:translate",
      tag: WS_METHODS.contentTranslate,
    }),
  };
}
