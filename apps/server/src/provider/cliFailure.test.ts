import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import { describe, expect, it } from "vite-plus/test";

import {
  describeCliFailure,
  logCliFailure,
  makeCliOutputTail,
  redactCliOutput,
} from "./cliFailure.ts";

describe("redactCliOutput", () => {
  it.each([
    "http://alice:hunter2pass@proxy.example:8080",
    "socks5://alice:hunter2pass@proxy.example:1080",
    "proxy alice:hunter2pass@proxy.example:3128 refused",
    "https://claude.ai/oauth/authorize?code=hunter2pass&state=x",
    "API_KEY=hunter2pass",
    "Authorization: Bearer hunter2pass",
    "\u001b[31mtoken: hunter2pass\u001b[0m",
    "signed in as hunter2pass@example.com",
    "code hunter2pass00000000000000000000000",
    "socks5://alice:pa/hunter2pass@proxy.example:1080",
    "http://alice:12/hunter2pass@proxy.example:1080",
    "proxy alice:pa/hunter2pass@proxy.example:3128 refused",
    '{"refresh_token":"a\\"hunter2pass"}',
    String.raw`body: "{\"access_token\":\"hunter2pass\",\"ok\":true}"`,
    "open localhost:1455/callback?code=hunter2pass&state=x",
    "AWS_ACCESS_KEY=hunter2pass",
    "GITHUB_PAT: hunter2pass",
    "npm publish --token hunter2pass",
    'cli --api-key "hunter2pass"',
    "password: correct horse hunter2pass",
  ])("removes the secret from %j", (line) => {
    const redacted = redactCliOutput(line);
    expect(redacted).not.toContain("hunter2pass");
    expect(redacted).not.toContain("alice");
  });

  it("removes values the process got from its environment and a pasted code", () => {
    const redacted = redactCliOutput("user bob, password s3cret!, key plainvalue, code ab#cd", {
      env: { HTTPS_PROXY: "http://bob:s3cret!@proxy.example", VENDOR_TOKEN: "plainvalue" },
      secrets: ["ab#cd"],
    });
    expect(redacted).not.toMatch(/s3cret|plainvalue|ab#cd/);
    const named = redactCliOutput("tried pa/ss, signingvalue and patvalue1", {
      env: {
        ALL_PROXY: "socks5://bob:pa/ss@proxy.example",
        SIGNING_KEY: "signingvalue",
        GITLAB_PAT: "patvalue1",
      },
    });
    expect(named).not.toMatch(/pa\/ss|signingvalue|patvalue1/);
  });

  it.each([
    "curl: (6) Could not resolve host: claude.ai",
    "GET https://registry.example/@scope/cli failed: exit code=1",
    "PATH=/usr/bin, no key found",
    "error: unknown option --token",
  ])("keeps the words that explain the failure: %s", (line) => {
    expect(redactCliOutput(line)).toBe(line);
  });

  it("logs only the end of a long output, without a line the limit cut in two", () =>
    Effect.gen(function* () {
      const entries: Array<unknown> = [];
      yield* logCliFailure("failed", { output: `token ${"x ".repeat(20_000)}\nlast line` }).pipe(
        Effect.provide(
          Logger.layer([Logger.make(({ message }) => entries.push(message))], {
            mergeWithExisting: false,
          }),
        ),
      );
      expect(entries).toEqual([["failed", { output: "last line" }]]);
    }).pipe(Effect.runPromise));
});

it("drops a line the size limit cut in two", () => {
  const tail = makeCliOutputTail();
  tail.push(`token=${"x".repeat(20_000)}\nlast line`);
  expect(tail.read()).toBe("last line");
});

describe("describeCliFailure", () => {
  it.each([
    ["curl: (5) Could not resolve proxy: proxy.example", /proxy server's name/],
    ["curl: (56) CONNECT tunnel failed, response 407 from proxy", /user name and password/],
    ["curl: (6) Could not resolve host: claude.ai", /DNS/],
    ["getaddrinfo ENOTFOUND claude.ai", /DNS/],
    ["curl: (60) SSL certificate problem: self-signed certificate", /not trusted/],
    ["irm : Unable to connect to the remote server", /did not answer/],
    ["curl: (22) The requested URL returned error: 403", /HTTP 403/],
    ["sh: 1: curl: not found", /curl is not installed/],
    ["mkdir: cannot create directory: Permission denied", /permission/],
    ["write error: No space left on device", /disk is full/],
  ])("explains %j", (output, reason) => {
    expect(describeCliFailure(output)).toMatch(reason);
  });

  it("stays silent about output it does not know", () => {
    expect(describeCliFailure("Unsupported platform")).toBeUndefined();
  });
});
