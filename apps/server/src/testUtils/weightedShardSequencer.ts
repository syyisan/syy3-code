// @effect-diagnostics nodeBuiltinImport:off - vitest loads this sequencer from the config,
// outside any Effect runtime, and only needs path.relative.
import * as NodePath from "node:path";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { BaseSequencer, type TestSpecification } from "vite-plus/test/node";

import shardWeights from "./shardWeights.json" with { type: "json" };

// Importing and starting a file, which its recorded test time leaves out.
const FILE_OVERHEAD_SECONDS = 1.3;
// Files under the recording threshold, and new ones.
const UNRECORDED_FILE_SECONDS = 0.3;

// Windows starts processes several times slower, so tests that run Git weigh much more there.
const recordedSeconds: Readonly<Record<string, number>> =
  shardWeights[HostProcess.Platform.defaultValue() === "win32" ? "win32" : "linux"];

// Derive identical splits on every shard so each file runs once.
export class WeightedShardSequencer extends BaseSequencer {
  override async shard(files: TestSpecification[]) {
    const { index, count } = this.ctx.config.shard ?? { index: 1, count: 1 };
    const weighted = files
      .map((spec) => {
        const key = NodePath.relative(this.ctx.config.root, spec.moduleId).replaceAll("\\", "/");
        const seconds = (recordedSeconds[key] ?? UNRECORDED_FILE_SECONDS) + FILE_OVERHEAD_SECONDS;
        return { spec, key, seconds };
      })
      .toSorted((a, b) => b.seconds - a.seconds || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

    const loads = Array.from({ length: count }, () => 0);
    const picked: TestSpecification[] = [];
    for (const file of weighted) {
      const least = Math.min(...loads);
      const lightest = loads.indexOf(least);
      loads[lightest] = least + file.seconds;
      if (lightest === index - 1) picked.push(file.spec);
    }
    return picked;
  }
}
