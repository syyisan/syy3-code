import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CheckpointRefs from "../../checkpointing/CheckpointRefs.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";

export const layerHomeIdentity = (home = "test-home") =>
  Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
    getEnvironmentId: Effect.succeed(EnvironmentId.make(home)),
  });

/** Ref names as the given data home makes them, with the rows of the database around it. */
export const layerCheckpointRefs = (home?: string) =>
  CheckpointRefs.layer.pipe(Layer.provide(Layer.merge(layerHomeIdentity(home), NodeCrypto.layer)));

/** For tests that keep no checkpoint rows. */
export const layerCheckpointRefsWithoutRows = layerCheckpointRefs().pipe(
  Layer.provide(SqlitePersistence.layerMemory),
);
