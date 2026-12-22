import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import * as AcpRegistryRuntimeCoordinator from "@t3tools/provider-acp-registry/server/AcpRegistryRuntimeCoordinator";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as Tracer from "effect/Tracer";

import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as AgentSessionImporter from "../project/AgentSessionImporter.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerRuntimeStartup from "../serverRuntimeStartup.ts";
import * as AcpRegistrySessions from "./AcpRegistrySessions.ts";
import * as ProviderInstanceRegistry from "./ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";

const driver = ProviderDriverKind.make("acpRegistry");
const instanceId = ProviderInstanceId.make("agent");

const layerTest = AcpRegistrySessions.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.mock(ProjectService.ProjectService)({}),
      Layer.mock(ProviderInstanceRegistry.ProviderInstanceRegistry)({}),
      Layer.mock(ProviderRegistry.ProviderRegistry)({}),
      Layer.mock(AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator)({}),
      Layer.mock(ThreadManagementService.ThreadManagementService)({}),
      Layer.mock(ThreadLaunchService.ThreadLaunchService)({}),
      Layer.mock(ServerRuntimeStartup.ServerRuntimeStartup)({}),
      Layer.mock(AgentSessionImporter.AgentSessionImporter)({}),
      NodeCrypto.layer,
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

it.effect("finds a session's owner through the native-id index, past malformed rows", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const sessions = yield* AcpRegistrySessions.AcpRegistrySessions;
    for (const name of ["owner", "other", "broken"]) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads
          (thread_id, project_id, title, default_provider, provider_instance_id, runtime_mode,
            interaction_mode, created_at, updated_at, payload_json)
        VALUES (${name}, 'project', ${name}, ${driver}, ${instanceId}, 'full-access',
          'default', '2026-01-01', '2026-01-01', '{}')
      `;
      yield* sql`
        INSERT INTO orchestration_v2_projection_provider_threads
          (provider_thread_id, thread_id, provider, status, updated_at, payload_json, driver,
            provider_instance_id)
        VALUES (${name}, ${name}, ${driver}, 'idle', '2026-01-01',
          ${name === "broken" ? "not json" : `{"nativeThreadRef":{"nativeId":"session-${name}"}}`},
          ${driver}, ${instanceId})
      `;
    }

    const queries: string[] = [];
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options);
        const end = span.end.bind(span);
        span.end = (endTime, exit) => {
          end(endTime, exit);
          const query = span.attributes.get("db.query.text");
          if (typeof query === "string") queries.push(query);
        };
        return span;
      },
    });
    const owner = yield* sessions
      .findOwner({ driver, instanceId, sessionId: "session-owner" })
      .pipe(Effect.withTracer(tracer));
    assert.equal(owner, "owner");

    const query = queries.find((text) => text.includes("projection_provider_threads"));
    assert.isDefined(query);
    const plan = (yield* sql.unsafe<{ readonly detail: string }>(`EXPLAIN QUERY PLAN ${query}`))
      .map((row) => row.detail)
      .join("\n");
    assert.include(plan, "orchestration_v2_projection_provider_threads_native_id_idx", plan);
  }).pipe(Effect.provide(layerTest)),
);
