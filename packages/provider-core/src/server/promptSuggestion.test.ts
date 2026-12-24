import { assert, describe, it } from "@effect/vitest";
import { MessageId, RunId, ScheduledTaskId, ThreadId } from "@t3tools/contracts";
import { ATTACHMENT_ONLY_BOOTSTRAP_PROMPT } from "@t3tools/shared/composerContextReferences";

import {
  canSuggestPrompt,
  offerablePromptSuggestion,
  promptSuggestionSource,
  repeatsAttachmentPrompt,
} from "./promptSuggestion.ts";

describe("repeatsAttachmentPrompt", () => {
  it("rejects the attachment-only placeholder after a text-only turn", () => {
    const turn = {
      message: {
        messageId: MessageId.make("message:follow-up"),
        text: "Thanks, now fix the bug.",
        attachments: [],
        createdBy: "user",
        creationSource: "server",
      },
    } as const;
    assert.isTrue(repeatsAttachmentPrompt(turn, ATTACHMENT_ONLY_BOOTSTRAP_PROMPT));
    assert.isTrue(
      repeatsAttachmentPrompt(turn, `Ultrathink:\n${ATTACHMENT_ONLY_BOOTSTRAP_PROMPT}`),
    );
    assert.isTrue(
      repeatsAttachmentPrompt(turn, "[User attached one or more files without additional text.]"),
    );
    assert.isFalse(repeatsAttachmentPrompt(turn, "Run the tests."));
  });
});

type Turn = Parameters<typeof promptSuggestionSource>[0];

const message = {
  messageId: MessageId.make("message:prompt"),
  text: "Add a subtract function.",
  attachments: [],
  createdBy: "user",
  creationSource: "web",
} as const;
const threadId = ThreadId.make("thread:root");
const turn = {
  appThread: {
    id: threadId,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  },
  message,
} as unknown as Turn;

describe("canSuggestPrompt", () => {
  it.each([
    ["a web prompt", turn, true],
    ["a mobile prompt", { ...turn, message: { ...message, creationSource: "mobile" } }, true],
    [
      "a question card answer",
      {
        ...turn,
        message: {
          ...message,
          creationSource: "server",
          messageId: MessageId.make("async-answer:request-1"),
        },
      },
      true,
    ],
    ["a server prompt", { ...turn, message: { ...message, creationSource: "server" } }, false],
    [
      "an agent prompt",
      { ...turn, message: { ...message, createdBy: "agent", creationSource: "mcp" } },
      false,
    ],
    [
      "a scheduled task",
      { ...turn, message: { ...message, scheduledTaskId: ScheduledTaskId.make("task:ci") } },
      false,
    ],
    ["a compaction command", { ...turn, message: { ...message, text: "/compact" } }, false],
    ["a resumed turn", { ...turn, resume: true }, false],
    [
      "a restart continuation",
      { ...turn, restartContinuationOfRunId: RunId.make("run:before-restart") },
      false,
    ],
  ] as ReadonlyArray<[string, Turn, boolean]>)("after %s", (_name, input, expected) => {
    assert.equal(canSuggestPrompt(input), expected);
  });

  it("follows the steer the agent took last, not the opening prompt", () => {
    const agentMessage = { ...message, createdBy: "agent", creationSource: "mcp" } as const;
    const agentTurn = { ...turn, message: agentMessage };
    assert.isTrue(canSuggestPrompt(promptSuggestionSource(agentTurn, message)));
    assert.isFalse(canSuggestPrompt(promptSuggestionSource(turn, agentMessage)));
  });
});

describe("offerablePromptSuggestion", () => {
  it("drops empty replies and imitated notifications", () => {
    assert.equal(offerablePromptSuggestion(turn, "  Run the tests\n"), "Run the tests");
    for (const text of [
      "",
      " - ",
      "…",
      "Delegated task (Read) [completed]",
      "Update on pull request #12: merged",
    ]) {
      assert.isNull(offerablePromptSuggestion(turn, text));
    }
  });
});
