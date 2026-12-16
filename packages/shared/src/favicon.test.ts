import { describe, expect, it } from "@effect/vitest";

import { faviconUrlForOrigin, toolActivityFaviconUrl } from "./favicon.ts";

describe("faviconUrlForOrigin", () => {
  it.each([
    "https://github.com:8443/pingdotgg/t3code?private=query",
    "https://example.com",
    null,
    "invalid URL",
    "file:///tmp/private",
  ])("never returns a remote favicon URL for %s", (origin) => {
    expect(faviconUrlForOrigin(origin, 64)).toBeNull();
  });
});

describe("toolActivityFaviconUrl", () => {
  it("never derives remote favicon URLs from the page origin", () => {
    expect(
      toolActivityFaviconUrl({ pageUrl: "https://example.com/docs/page?q=1" }, "light"),
    ).toBeNull();
    expect(toolActivityFaviconUrl({ pageUrl: "http://localhost:5173/app" }, "light")).toBeNull();
    expect(
      toolActivityFaviconUrl({ pageUrl: "https://github.com/pingdotgg/t3code" }, "light"),
    ).toBeNull();
    expect(
      toolActivityFaviconUrl({ pageUrl: "https://github.com/pingdotgg/t3code" }, "dark"),
    ).toBeNull();
  });

  it("accepts only inline data: URLs and rejects remote or extension URLs", () => {
    const lightData = "data:image/png;base64,iVBORw0KGgo=";
    const darkData = "data:image/svg+xml;base64,PHN2Zy8+";
    expect(
      toolActivityFaviconUrl(
        { pageUrl: "https://example.com/docs", faviconUrl: "https://example.com/icon.png" },
        "light",
      ),
    ).toBeNull();
    expect(
      toolActivityFaviconUrl(
        { pageUrl: "https://example.com/docs", faviconUrl: "chrome-extension://example/_favicon/" },
        "light",
      ),
    ).toBeNull();
    expect(
      toolActivityFaviconUrl(
        { pageUrl: "https://example.com/docs", faviconUrl: lightData, faviconUrlDark: darkData },
        "light",
      ),
    ).toBe(lightData);
    expect(
      toolActivityFaviconUrl(
        { pageUrl: "https://example.com/docs", faviconUrl: lightData, faviconUrlDark: darkData },
        "dark",
      ),
    ).toBe(darkData);
  });
});
