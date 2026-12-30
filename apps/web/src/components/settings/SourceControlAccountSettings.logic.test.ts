import { describe, expect, it } from "vite-plus/test";

import {
  accountOverrides,
  accountRuleCandidates,
  emptyHostAccountGroup,
  groupHostAccounts,
  newOverrideAccount,
  nextAccountRules,
  nextHostAccountChoices,
  withSavedRuleHosts,
} from "./SourceControlAccountSettings.logic";
import { accountRuleLabels } from "@t3tools/client-runtime/source-control-clients";
import { type RepositoryIdentity, SourceControlProviderKind } from "@t3tools/contracts";

describe("groupHostAccounts", () => {
  it("groups logins by host, keeping broken and environment logins out of the picker", () => {
    expect(
      groupHostAccounts([
        { host: "github.com", account: "personal", active: true, authenticated: true },
        { host: "github.com", account: "work", active: false, authenticated: true },
        { host: "github.com", account: "old", active: false, authenticated: false, error: "bad" },
        {
          host: "github.com",
          account: "bot",
          active: false,
          authenticated: true,
          environmentVariable: "GH_TOKEN",
        },
        { host: "ghe.acme.test", account: "jm", active: false, authenticated: true },
      ]),
    ).toEqual([
      {
        host: "github.com",
        activeAccount: "personal",
        selectable: ["personal", "work"],
        broken: [
          { host: "github.com", account: "old", active: false, authenticated: false, error: "bad" },
        ],
        environmentVariable: "GH_TOKEN",
      },
      {
        host: "ghe.acme.test",
        activeAccount: "jm",
        selectable: ["jm"],
        broken: [],
        environmentVariable: null,
      },
    ]);
  });
});

describe("nextHostAccountChoices", () => {
  it("pins an account, keeps other hosts, and drops a host back on the CLI defaults", () => {
    const other = { "ghe.acme.test": { enabled: false } };
    const pinned = nextHostAccountChoices(other, "github.com", { account: "work" });
    expect(pinned).toEqual({ ...other, "github.com": { enabled: true, account: "work" } });

    const disabled = nextHostAccountChoices(pinned, "github.com", { enabled: false });
    expect(disabled["github.com"]).toEqual({ enabled: false, account: "work" });

    expect(
      nextHostAccountChoices(disabled, "github.com", { enabled: true, account: null }),
    ).toEqual(other);
  });
});

describe("account rules", () => {
  it("keeps rules through a host change, and names the emptied ones so the server drops them", () => {
    const owners = nextAccountRules(undefined, "Acme", "work");
    const repositories = nextAccountRules(undefined, "Acme/Handbook", "docs");
    const ruled = nextHostAccountChoices(
      nextHostAccountChoices({}, "github.com", { owners }),
      "github.com",
      { repositories },
    );
    const pinned = nextHostAccountChoices(ruled, "github.com", { account: "personal" });
    expect(pinned).toEqual({
      "github.com": {
        enabled: true,
        account: "personal",
        owners: { acme: "work" },
        repositories: { "acme/handbook": "docs" },
      },
    });

    const cleared = nextHostAccountChoices(pinned, "github.com", {
      account: null,
      owners: nextAccountRules(owners, "acme", null),
      repositories: nextAccountRules(repositories, "acme/handbook", null),
    });
    expect(cleared).toEqual({ "github.com": { enabled: true, owners: {}, repositories: {} } });
  });

  it("starts a new override on a login other than the one it reads as now", () => {
    const group = {
      ...emptyHostAccountGroup("github.com"),
      activeAccount: "personal",
      selectable: ["personal", "work"],
    };
    const choice = { enabled: true, owners: { acme: "work" } };
    expect(newOverrideAccount(group, choice, "owner", "other")).toBe("work");
    expect(newOverrideAccount(group, choice, "repository", "acme/web")).toBe("personal");
  });

  it("offers a host's owners and repositories as they are spelled, until they have a rule", () => {
    const identity = (host: string, owner: string, name: string): RepositoryIdentity => ({
      canonicalKey: `${host}/${owner}/${name}`.toLowerCase(),
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: `https://${host}/${owner}/${name}.git`,
      },
      provider: SourceControlProviderKind.make("github"),
      owner,
      name,
    });
    const labels = accountRuleLabels(SourceControlProviderKind.make("github"), "github.com", [
      identity("github.com", "Acme", "Web"),
      identity("github.com", "Acme", "api"),
      identity("ghe.acme.test", "Other", "tool"),
    ]);
    const choice = { enabled: true, repositories: { "acme/web": "work", "gone/repo": "work" } };
    expect(accountRuleCandidates(labels, choice)).toEqual({
      owners: ["Acme"],
      repositories: ["Acme/api"],
    });
    expect(accountOverrides(labels, choice)).toEqual([
      { kind: "repository", name: "Acme/Web", account: "work" },
      { kind: "repository", name: "gone/repo", account: "work" },
    ]);
  });
});

describe("withSavedRuleHosts", () => {
  it("keeps a host gh no longer lists while it has rules, so they can be cleared", () => {
    const discovered = [{ ...emptyHostAccountGroup("github.com"), selectable: ["personal"] }];
    expect(
      withSavedRuleHosts(discovered, {
        "github.com": { enabled: true, owners: { acme: "work" } },
        "ghe.acme.test": { enabled: true, repositories: { "acme/web": "work" } },
        "ghe.other.test": { enabled: true, account: "pinned" },
      }).map((group) => group.host),
    ).toEqual(["github.com", "ghe.acme.test"]);
  });
});
