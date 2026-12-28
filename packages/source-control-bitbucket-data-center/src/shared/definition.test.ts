import * as Bitbucket from "@t3tools/source-control-bitbucket/shared/definition";
import { makeSourceControlDefinitionRegistry } from "@t3tools/source-control-core/shared/definition";
import { describe, expect, it } from "vite-plus/test";

import { definition, normalizeBitbucketDataCenterUrl } from "./definition.ts";

const registry = makeSourceControlDefinitionRegistry([Bitbucket.definition, definition], {
  recognizeRemotesIn: [definition.kind, Bitbucket.definition.kind],
});

describe("Bitbucket Data Center addresses", () => {
  it("uses HTTPS by default and accepts explicitly configured internal HTTP", () => {
    expect(normalizeBitbucketDataCenterUrl("git.internal:8443/bitbucket/")).toBe(
      "https://git.internal:8443/bitbucket",
    );
    expect(normalizeBitbucketDataCenterUrl("http://127.0.0.1:7990/bitbucket")).toBe(
      "http://127.0.0.1:7990/bitbucket",
    );
    for (const invalid of [
      "https://api.bitbucket.org",
      "https://bitbucket.org.",
      "https://user:password@git.internal",
      "https://git.internal?token=secret",
      "ssh://git.internal",
    ]) {
      expect(normalizeBitbucketDataCenterUrl(invalid)).toBeNull();
    }
  });

  it.each([
    [
      "https://git.acme.test/projects/WEB/repos/shop/pull-requests/7/overview",
      "git.acme.test",
      "web/shop",
    ],
    [
      "https://git.acme.test:8443/users/mo/repos/shop/pull-requests/7",
      "git.acme.test:8443",
      "~mo/shop",
    ],
    [
      "https://acme.test/bitbucket/projects/WEB/repos/shop/pull-requests/7/diff",
      "acme.test",
      "web/shop",
    ],
  ])("reads the pull request at %s on any host", (url, authority, repository) => {
    const parsed = registry.parseChangeRequestUrl(url);
    expect(parsed?.definition.kind).toBe("bitbucket-data-center");
    expect(parsed?.link).toMatchObject({ authority, repository, number: 7 });
    expect(
      definition.changeRequestUrl({ ...parsed!.link, webUrl: parsed!.link.repositoryUrl }),
    ).toBe(url.replace(/\/(?:overview|diff)$/u, ""));
  });

  it.each([
    ["https://bitbucket.acme.test/scm/web/shop.git", "bitbucket"],
    ["ssh://git@bitbucket.acme.test:7999/web/shop.git", "bitbucket"],
    // Hosts and shapes that were Bitbucket Cloud's before Data Center had a kind of its own.
    ["git@bitbucket.org:web/shop.git", "bitbucket"],
    ["https://bitbucket.acme.test/web/shop.git", "bitbucket"],
    ["https://git.acme.test/scm/web/shop.git", "unknown"],
  ])("recognizes %s as %s", (remote, kind) => {
    expect(registry.recognizeRemote(remote)?.kind).toBe(kind);
  });

  it("matches the same configured repository over HTTP and SSH", () => {
    const link = registry.parseChangeRequestUrl(
      "https://bitbucket.acme.test/projects/WEB/repos/shop/pull-requests/7",
    )!.link;
    for (const remoteUrl of [
      "https://bitbucket.acme.test/scm/web/shop.git",
      "ssh://git@bitbucket.acme.test:7999/web/shop.git",
    ]) {
      const canonicalKey = "bitbucket.acme.test/web/shop";
      expect(
        definition.isChangeRequestInRepository(
          {
            canonicalKey,
            displayName: canonicalKey.split("/").slice(1).join("/"),
            locator: { source: "git-remote", remoteName: "origin", remoteUrl },
          },
          link,
        ),
      ).toBe(true);
    }
    // Another host may have a group named `scm`.
    expect(registry.canonicalRepositoryKey("git.acme.test/scm/web/shop")).toBe(
      "git.acme.test/scm/web/shop",
    );
  });
});
