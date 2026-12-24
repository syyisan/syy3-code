import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { SecretStorePastedInput, secretRequestPageUrl } from "./secretRequest.ts";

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
  const decode = Schema.decodeUnknownExit(SecretStorePastedInput);
  const value = "-----BEGIN FIXTURE-----\nZml4\n-----END FIXTURE-----\n";
  expect(decode({ threadId: "thread", value })).toEqual(
    Exit.succeed({ threadId: "thread", value }),
  );
  for (const refused of [" \n", "x".repeat(4097)])
    expect(Exit.isFailure(decode({ threadId: "thread", value: refused }))).toBe(true);
});
