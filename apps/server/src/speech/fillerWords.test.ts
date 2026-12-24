import { expect, it } from "vite-plus/test";
import { removeSpeechFillerWords } from "./fillerWords.ts";

it.each([
  ["I like it, um.", "I like it."],
  ["Is it done, um?", "Is it done?"],
  ["Um, is it done?", "is it done?"],
  ["Um. We should ship.", "We should ship."],
  ["We should, uh, ship it.", "We should, ship it."],
  ["Ship it. Um. Then rest.", "Ship it. Then rest."],
  ["It works, uh, um!", "It works!"],
  ["Open hmm.ai now", "Open hmm.ai now"],
  ["Add um !important here", "Add !important here"],
  ["Set um ?!:root here", "Set ?!:root here"],
  ["First um\n\nuh second.", "First\n\nsecond."],
  ["The album is a drum.", "The album is a drum."],
  ["Um.", ""],
])("removes English fillers but keeps sentence punctuation: %s", (text, expected) => {
  expect(removeSpeechFillerWords(text, "en")).toBe(expected);
});

// Reading the rest of the run from every mark takes minutes here, past the test timeout.
it("reads a long run of marks after a filler once", () => {
  const marks = "!?:;".repeat(100_000);
  expect(removeSpeechFillerWords(`It works um${marks}`, "en")).toBe(`It works${marks}`);
});

it("keeps the correction cue beside removed fillers", () => {
  expect(removeSpeechFillerWords("Make it red, uh, um, blue.", "en", "um")).toBe(
    "Make it red, um, blue.",
  );
});

it("removes Polish hesitations only from Polish dictation", () => {
  expect(removeSpeechFillerWords("To jest, yyy, gotowe, eeee.", "pl-PL")).toBe("To jest, gotowe.");
  expect(removeSpeechFillerWords("Chodzi o IEEE i yyyy.", "en")).toBe("Chodzi o IEEE i yyyy.");
});
