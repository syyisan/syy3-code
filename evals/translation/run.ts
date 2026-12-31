import * as NodeUtil from "node:util";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { CodexSettings, ProviderInstanceId } from "@t3tools/contracts";
import { planTranslation } from "@t3tools/shared/translationMarkdown";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ServerConfig from "../../apps/server/src/config.ts";
import { makeCodexTextGeneration } from "../../apps/server/src/textGeneration/CodexTextGeneration.ts";
import { cases } from "./cases.ts";

const { values } = NodeUtil.parseArgs({
  options: {
    out: { type: "string" },
    model: { type: "string" },
    effort: { type: "string" },
    case: { type: "string" },
    samples: { type: "string", default: "3" },
  },
});
const { out, model } = values;
const samples = Number(values.samples);
const fixtures = cases.filter((fixture) => !values.case || fixture.id === values.case);
if (!out || !model || !fixtures.length || !Number.isSafeInteger(samples) || samples < 1) {
  throw new Error(
    "Use --out <directory> --model <configured model> [--effort <level>] [--case <id>] [--samples <count>].",
  );
}
const decodeSettings = Schema.decodeEffect(CodexSettings);
const encodeRows = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-translation-eval-" });
    const service = yield* makeCodexTextGeneration(yield* decodeSettings({}));
    const results = [];
    for (const fixture of fixtures) {
      const plan = planTranslation(fixture.text, fixture.format, fixture.targetLanguage);
      for (let sample = 1; sample <= samples; sample++) {
        const { passages } = yield* service.generateContentTranslation({
          cwd,
          targetLanguage: fixture.targetLanguage,
          passages: plan.units,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model,
            ...(values.effort
              ? { options: [{ id: "reasoningEffort", value: values.effort }] }
              : {}),
          },
        });
        const applied = plan.apply(passages);
        results.push({
          id: fixture.id,
          sample,
          // What the app would refuse or show in part.
          complete: applied?.complete ?? false,
          kept: fixture.keep.every((part) => applied?.text.includes(part) === true),
          rubric: fixture.rubric,
          original: fixture.text,
          translation: applied?.text ?? null,
        });
      }
    }
    yield* fs.makeDirectory(out, { recursive: true });
    yield* fs.writeFileString(path.join(out, "results.json"), yield* encodeRows(results));
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-translation-eval-state-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
    Effect.scoped,
  ),
);
