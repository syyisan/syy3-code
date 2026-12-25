import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  SecretRequestAnswerInput,
  SecretStorePastedInput,
  secretRequestPageUrl,
} from "./secretRequest.ts";

const decodePasted = Schema.decodeUnknownExit(SecretStorePastedInput);
const decodeAnswer = Schema.decodeUnknownExit(SecretRequestAnswerInput);

describe("secretRequestPageUrl", () => {
  it("opens only http and https pages", () => {
    expect(secretRequestPageUrl("https://accounts.google.com/o/oauth2/auth?x=1")?.host).toBe(
      "accounts.google.com",
    );
    expect(secretRequestPageUrl("javascript:alert(1)")).toBeNull();
    expect(secretRequestPageUrl("https://?state=x")).toBeNull();
    expect(secretRequestPageUrl("not a url")).toBeNull();
  });
});

it("keeps a pasted key's edges on the wire and refuses blank or oversized ones", () => {
  const value = "-----BEGIN FIXTURE-----\nZml4\n-----END FIXTURE-----\n";
  expect(decodePasted({ threadId: "thread", value })).toEqual(
    Exit.succeed({ threadId: "thread", value }),
  );
  for (const refused of [" \n", "x".repeat(4097)])
    expect(Exit.isFailure(decodePasted({ threadId: "thread", value: refused }))).toBe(true);
});

it("a refused payload's error never quotes the secret", () => {
  const key = "sk-or-v1-FAKE0001";
  const refusals: ReadonlyArray<Exit.Exit<unknown, unknown>> = [
    decodePasted({ threadId: "", value: key }),
    decodePasted({
      threadId: "thread",
      value: key.repeat(300),
    }),
    decodeAnswer({
      threadId: "thread",
      turnItemId: "item",
      answer: { type: "save", values: { token: key, code: "" } },
    }),
    decodeAnswer({
      threadId: "thread",
      turnItemId: "item",
      answer: { type: "unknown", secret: key },
    }),
  ];
  for (const refusal of refusals) {
    expect(Exit.isFailure(refusal)).toBe(true);
    expect(String(refusal)).not.toContain(key);
  }
});
