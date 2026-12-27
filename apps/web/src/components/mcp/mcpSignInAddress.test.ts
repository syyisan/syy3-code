import { describe, expect, it } from "vite-plus/test";

import { mcpSignInPage, readPastedAddress } from "./mcpSignInAddress";

const returnsTo = "http://127.0.0.1:41234/callback";
const page = `https://login.example/authorize?client_id=c&state=s1&redirect_uri=${encodeURIComponent(returnsTo)}`;

describe("mcpSignInPage", () => {
  it("shows where the page is without what belongs to this sign-in", () => {
    expect(mcpSignInPage(page)).toEqual({ address: "https://login.example/authorize", returnsTo });
  });

  it("shows the host that opens, not one written before it", () => {
    expect(mcpSignInPage("https://accounts.example@evil.example/a")?.address).toBe(
      "https://evil.example/a",
    );
  });

  it("promises no return address when a hosted page comes between", () => {
    expect(
      mcpSignInPage("https://login.example/a?redirect_uri=https%3A%2F%2Fhop.example%2Fcb")
        ?.returnsTo,
    ).toBeNull();
  });

  it.each(["javascript:alert(1)", "file:///etc/passwd", "vscode://open", "login.example"])(
    "opens nothing but a web page: %s",
    (url) => expect(mcpSignInPage(url)).toBeNull(),
  );
});

describe("readPastedAddress", () => {
  it.each([
    [`${returnsTo}?code=c&state=s1`, `${returnsTo}?code=c&state=s1`],
    [`  127.0.0.1:41234/callback?code=c&state=s1\n`, `${returnsTo}?code=c&state=s1`],
    // The environment explains any failure but a refusal.
    [`${returnsTo}?error=server_error&state=s1`, `${returnsTo}?error=server_error&state=s1`],
  ])("takes %j", (pasted, address) => {
    expect(readPastedAddress(page, pasted)).toEqual({ address });
  });

  it.each([
    ["This site can't be reached", "not-address"],
    ["https://login.example/consent?x=1", "sign-in-page"],
    ["https://news.example/", "other-address"],
    ["http://127.0.0.1:40000/callback?code=c&state=s1", "other-address"],
    [`${returnsTo}?code=c&state=s0`, "other-attempt"],
    [returnsTo, "incomplete"],
    [`${returnsTo}?code=c`, "incomplete"],
    [`${returnsTo}?state=s1`, "incomplete"],
    [`${returnsTo}?error=access_denied&state=s1`, "declined"],
  ])("says what is wrong with %j", (pasted, problem) => {
    expect(readPastedAddress(page, pasted)).toEqual({ problem });
  });

  it("sends any address when the page doesn't say where it returns", () => {
    const address = "https://hop.example/cb?code=c";
    expect(readPastedAddress("https://login.example/authorize", address)).toEqual({ address });
  });
});
