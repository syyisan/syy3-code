import { describe, expect, it } from "vite-plus/test";

import { definition, parsePullRequestUrl } from "./definition.ts";

describe("TanStack Source definition", () => {
  it("reads pull requests and commits only on its own host", () => {
    expect(
      definition.parseCommitUrl?.(
        new URL(
          "https://source.tanstack.com/@TanStack/router/commit/cebaf84a4fe3776f27359ef1d978f0650d6b0e51",
        ),
      ),
    ).toMatchObject({ repository: "tanstack/router" });
    for (const url of [
      "https://github.com/TanStack/router/pull/1",
      "https://source.tanstack.com.evil.test/@TanStack/router/pull/1",
      "https://source.tanstack.com/@TanStack/router/pull/0",
    ])
      expect(parsePullRequestUrl(url), url).toBeNull();
    // Some clients send the owner's `@` percent-encoded.
    expect(
      definition.parseIssueUrl?.(new URL("https://source.tanstack.com/%40TanStack/ai/issues/12")),
    ).toEqual({ host: "source.tanstack.com", scope: "tanstack/ai", key: "12" });
  });

  it("builds links with the owner's @ and reads src's checkout command", () => {
    expect(
      definition.changeRequestUrl({
        host: "source.tanstack.com",
        repository: "TanStack/router",
        number: 7,
      }),
    ).toBe("https://source.tanstack.com/@TanStack/router/pull/7");
    // A stored link or an older client may name the repository as the web spells it.
    for (const repository of ["@TanStack/router", "%40TanStack/router"])
      expect(
        definition.changeRequestUrl({ host: "source.tanstack.com", repository, number: 7 }),
        repository,
      ).toBe("https://source.tanstack.com/@TanStack/router/pull/7");
    expect(definition.checkoutCommandArgument("src pr checkout 7")).toBe("7");
    expect(definition.checkoutCommandArgument("gh pr checkout 7")).toBeNull();
  });

  it("files a private pull request's companion link under the public repository", () => {
    expect(
      parsePullRequestUrl("https://source.tanstack.com/@acme/web.private/pull/42"),
    ).toMatchObject({
      host: "source.tanstack.com",
      repository: "acme/web",
      number: 42,
      repositoryUrl: "https://source.tanstack.com/@acme/web",
    });
    expect(
      definition.changeRequestUrl({
        host: "source.tanstack.com",
        repository: "acme/web.private",
        number: 42,
        webUrl: "https://source.tanstack.com/@acme/web.private",
      }),
    ).toBe("https://source.tanstack.com/@acme/web/pull/42");
  });

  it.each(["tanstack/router", "@tanstack/router", "%40tanstack/router", "tanstack/router.private"])(
    "keys %s as the API's owner/name",
    (repository) => {
      expect(definition.canonicalRepositoryKey?.(`source.tanstack.com/${repository}`)).toBe(
        "source.tanstack.com/tanstack/router",
      );
      expect(definition.canonicalRepositoryKey?.(`github.com/${repository}`)).toBeNull();
    },
  );

  it("reads repository URLs from page routes with or without an @ owner marker", () => {
    const repoUrl = (url: string) => definition.repositoryUrlFromPage?.(new URL(url)) ?? null;
    for (const [pageUrl, expected] of [
      [
        "https://source.tanstack.com/TanStack/router/blob/main/README.md",
        "https://source.tanstack.com/TanStack/router",
      ],
      [
        "https://source.tanstack.com/%40TanStack/router/pull/3",
        "https://source.tanstack.com/@TanStack/router",
      ],
      [
        "https://source.tanstack.com/@TanStack/router/releases",
        "https://source.tanstack.com/@TanStack/router",
      ],
      [
        "https://source.tanstack.com/@TanStack/router#get-involved",
        "https://source.tanstack.com/@TanStack/router",
      ],
      [
        "https://source.tanstack.com/TanStack/router/commits/main",
        "https://source.tanstack.com/TanStack/router",
      ],
    ] as const) {
      expect(repoUrl(pageUrl), pageUrl).toBe(expected);
    }
    for (const pageUrl of [
      "https://source.tanstack.com/TanStack/router/settings",
      "https://source.tanstack.com/@/router/tree/main",
      "https://source.tanstack.com/%41TanStack/router/tree/main",
      "https://source.tanstack.com/SETTINGS/tokens/releases",
    ]) {
      expect(repoUrl(pageUrl), pageUrl).toBeNull();
    }
  });
});
