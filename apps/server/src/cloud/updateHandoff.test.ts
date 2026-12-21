import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { DESKTOP_UPDATE_RESTART_MARKER_FILE } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import {
  SERVICE_LAUNCHER_PROTOCOL,
  SERVICE_STATE_FILE,
  SERVICE_STOP_MARKER_FILE,
} from "./serviceProtocol.ts";
import { plannedRestartPending } from "./updateHandoff.ts";

const serverStartedAt = 1_700_000_000_000;
const now = serverStartedAt + 10 * 60_000;

it.layer(
  ServerConfig.layerTest(process.cwd(), { prefix: "t3-update-handoff-" }).pipe(
    Layer.provideMerge(NodeServices.layer),
  ),
)("plannedRestartPending", (it) => {
  it.effect.each([
    { scenario: "a plain quit", planned: false },
    { scenario: "a marker just written", markerAt: now - 1_000, planned: true },
    { scenario: "an expired marker", markerAt: now - 60_000, planned: false },
    { scenario: "a marker dated in the future", markerAt: now + 60_000, planned: false },
    {
      scenario: "the marker of the restart that started this server",
      markerAt: serverStartedAt - 1_000,
      at: serverStartedAt + 5_000,
      planned: false,
    },
    { scenario: "a pending service update", update: "pending", planned: true },
    { scenario: "a settled service update", update: "committed", planned: false },
    { scenario: "a service stopped mid-update", update: "pending", stopping: true, planned: false },
  ])("$scenario: $planned", ({ markerAt, at, update, stopping, planned }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const runtimeDir = path.join(baseDir, "runtime");
      yield* fs.remove(runtimeDir, { recursive: true, force: true });
      yield* fs.makeDirectory(runtimeDir, { recursive: true });
      const marker = path.join(runtimeDir, DESKTOP_UPDATE_RESTART_MARKER_FILE);
      if (markerAt !== undefined) {
        yield* fs.writeFileString(marker, "");
        yield* fs.utimes(marker, markerAt / 1_000, markerAt / 1_000);
      }
      if (update !== undefined) {
        yield* fs.writeFileString(
          path.join(runtimeDir, SERVICE_STATE_FILE),
          JSON.stringify({
            protocol: SERVICE_LAUNCHER_PROTOCOL,
            activeVersion: "0.0.30",
            update: {
              id: "update-1",
              fromVersion: "0.0.30",
              targetVersion: "0.0.31",
              dbPath: "/tmp/state.sqlite",
              status: update,
            },
          }),
        );
      }
      if (stopping) yield* fs.writeFileString(path.join(runtimeDir, SERVICE_STOP_MARKER_FILE), "");
      yield* TestClock.setTime(at ?? now);

      assert.equal(yield* plannedRestartPending(serverStartedAt), planned);
      // The managed tunnel reads the same marker later in the shutdown.
      assert.equal(yield* fs.exists(marker), markerAt !== undefined);
    }),
  );
});
