import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";

import type { ProviderReplayTranscript } from "@t3tools/contracts";
import { materializeReplayTranscriptWorkspace } from "@t3tools/provider-testing/replayTranscript";
import { CodexOrchestratorReplayHarness } from "../Adapters/CodexAdapterV2.testkit.ts";
import { projectionFor } from "./fixtures/shared.ts";
import {
  findReplayFixture,
  itRunsReplayFixtures,
  runReplayFixture,
} from "./ProviderReplayFixtures.ts";

/** A transcript borrowed from another scenario names the thread after that scenario's title. */
const renameRecordedThread =
  (recordedScenario: string, scenario: string) =>
  (transcript: ProviderReplayTranscript): ProviderReplayTranscript => ({
    ...transcript,
    entries: transcript.entries.map((entry) =>
      entry.type === "expect_outbound" &&
      Predicate.isObject(entry.frame) &&
      entry.frame.method === "thread/name/set" &&
      Predicate.isObject(entry.frame.params) &&
      entry.frame.params.name === `Replay fixture: ${recordedScenario}`
        ? {
            ...entry,
            frame: {
              ...entry.frame,
              params: { ...entry.frame.params, name: `Replay fixture: ${scenario}` },
            },
          }
        : entry,
    ),
  });

describe("Codex replay fixtures", () => {
  itRunsReplayFixtures("codex", (input) =>
    runReplayFixture({
      ...input,
      harness: CodexOrchestratorReplayHarness,
      materializeWorkspace: (transcript, workspace) =>
        Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
      ...(input.driver.recordedScenario === undefined
        ? {}
        : {
            transformTranscript: renameRecordedThread(
              input.driver.recordedScenario,
              input.fixtureName,
            ),
          }),
    }),
  );

  it.effect.each([false, true])(
    "keeps the streamed answer interrupted by a steer beside the new reply (late completion: %s)",
    (lateCompletion) =>
      Effect.gen(function* () {
        const fixture = findReplayFixture("message_steering")!;
        const driver = fixture.providers.find((provider) => provider.driver === "codex")!;
        const result = yield* runReplayFixture({
          fixtureName: fixture.name,
          buildInput: fixture.buildInput,
          driver,
          harness: CodexOrchestratorReplayHarness,
          materializeWorkspace: (transcript, workspace) =>
            Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
          // The first answer may never complete, or its completion may arrive after the steer.
          transformTranscript: (transcript) => {
            const completesFirstAnswer = (entry: ProviderReplayTranscript["entries"][number]) =>
              entry.type === "emit_inbound" &&
              entry.label === "item/completed" &&
              Predicate.isObject(entry.frame) &&
              Predicate.isObject(entry.frame.params) &&
              Predicate.isObject(entry.frame.params.item) &&
              entry.frame.params.item.text === "steering fixture initial response";
            const completion = transcript.entries.find(completesFirstAnswer)!;
            return {
              ...transcript,
              entries: transcript.entries.flatMap((entry) => {
                if (entry === completion) return [];
                if (
                  lateCompletion &&
                  entry.type === "emit_inbound" &&
                  entry.label === "turn/completed"
                ) {
                  return [completion, entry];
                }
                return [entry];
              }),
            };
          },
        });
        const projection = projectionFor(result, fixture.name);
        assert.deepEqual(
          projection.visibleTurnItems.flatMap(({ item }) =>
            item.type === "assistant_message"
              ? [[item.text, item.phase, item.status, item.streaming]]
              : item.type === "user_message"
                ? [[item.type]]
                : [],
          ),
          [
            // The recorded steer was sent before the first answer began.
            ["user_message"],
            ["user_message"],
            ["steering fixture initial response", "final_answer", "interrupted", false],
            ["steering fixture observed", "final_answer", "completed", false],
          ],
        );
        assert.deepEqual(
          projection.messages.filter((message) => message.role === "assistant").map((m) => m.text),
          ["steering fixture initial response", "steering fixture observed"],
        );
      }),
  );

  it.effect.each([true, false])("records prompt delivery after Stop (received: %s)", (received) =>
    Effect.gen(function* () {
      const fixture = findReplayFixture("turn_interrupt")!;
      const driver = fixture.providers.find((provider) => provider.driver === "codex")!;
      const result = yield* runReplayFixture({
        fixtureName: fixture.name,
        buildInput: fixture.buildInput,
        driver,
        harness: CodexOrchestratorReplayHarness,
        materializeWorkspace: (transcript, workspace) =>
          Effect.succeed(materializeReplayTranscriptWorkspace(transcript, workspace)),
        // In the early-Stop trace Codex sends the same terminal notification without the user item.
        transformTranscript: (transcript) => ({
          ...transcript,
          entries: transcript.entries.filter(
            (entry) =>
              received ||
              entry.type !== "emit_inbound" ||
              (entry.label !== "item/started" && entry.label !== "item/completed"),
          ),
        }),
      });
      const projection = [...result.projections.values()][0];
      assert.equal(projection?.providerTurns[0]?.promptDropped, received ? undefined : true);
    }),
  );
});
