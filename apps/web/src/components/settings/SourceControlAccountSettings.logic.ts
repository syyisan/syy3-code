import type { SourceControlProviderAuth } from "@t3tools/contracts";
import {
  type AccountRuleLabels,
  type HostCredentialSettings,
  hostAccountRuleFor,
} from "@t3tools/client-runtime/source-control-clients";

export type DiscoveredAccount = NonNullable<SourceControlProviderAuth["accounts"]>[number];

export interface HostAccountGroup {
  readonly host: string;
  readonly activeAccount: string | null;
  readonly selectable: ReadonlyArray<string>;
  readonly broken: ReadonlyArray<DiscoveredAccount>;
  readonly environmentVariable: string | null;
}

export function groupHostAccounts(
  accounts: ReadonlyArray<DiscoveredAccount>,
): ReadonlyArray<HostAccountGroup> {
  const hosts = [...new Set(accounts.map((entry) => entry.host))];
  return hosts.map((host) => {
    const entries = accounts.filter((entry) => entry.host === host);
    const stored = entries.filter((entry) => entry.environmentVariable === undefined);
    const selectable = stored.filter((entry) => entry.authenticated);
    return {
      host,
      activeAccount: (selectable.find((entry) => entry.active) ?? selectable[0])?.account ?? null,
      selectable: selectable.map((entry) => entry.account),
      broken: stored.filter((entry) => !entry.authenticated),
      environmentVariable:
        entries.find((entry) => entry.environmentVariable)?.environmentVariable ?? null,
    };
  });
}

/** A host with no discovered login. Its saved rules stay listed so they can be cleared. */
export function emptyHostAccountGroup(host: string): HostAccountGroup {
  return { host, activeAccount: null, selectable: [], broken: [], environmentVariable: null };
}

type HostChoice = HostCredentialSettings["hosts"][string];
type AccountRules = Readonly<Record<string, string>>;

const hasRules = (rules: AccountRules | undefined): rules is AccountRules =>
  rules !== undefined && Object.keys(rules).length > 0;

/** The discovered hosts, then every other host that still has saved rules. */
export function withSavedRuleHosts(
  groups: ReadonlyArray<HostAccountGroup>,
  hosts: HostCredentialSettings["hosts"],
): ReadonlyArray<HostAccountGroup> {
  const saved = Object.entries(hosts)
    .filter(
      ([host, choice]) =>
        !groups.some((group) => group.host === host) &&
        (hasRules(choice.owners) || hasRules(choice.repositories)),
    )
    .map(([host]) => emptyHostAccountGroup(host));
  return [...groups, ...saved];
}

export function nextHostAccountChoices(
  current: HostCredentialSettings["hosts"],
  host: string,
  change: {
    readonly enabled?: boolean;
    readonly account?: string | null;
    readonly owners?: AccountRules;
    readonly repositories?: AccountRules;
  },
): HostCredentialSettings["hosts"] {
  const previous = Object.hasOwn(current, host) ? current[host] : undefined;
  const enabled = change.enabled ?? previous?.enabled ?? true;
  const account = change.account === undefined ? previous?.account : (change.account ?? undefined);
  // The server keeps rules a patch does not name, so removing the last one sends an empty map.
  const owners = change.owners ?? previous?.owners;
  const repositories = change.repositories ?? previous?.repositories;
  const { [host]: _replaced, ...rest } = current;
  if (enabled && account === undefined && owners === undefined && repositories === undefined) {
    return rest;
  }
  return {
    ...rest,
    [host]: {
      enabled,
      ...(account === undefined ? {} : { account }),
      ...(owners === undefined ? {} : { owners }),
      ...(repositories === undefined ? {} : { repositories }),
    },
  };
}

/** Sets or, with `null`, clears the login for an owner or `owner/name` repository. */
export function nextAccountRules(
  current: AccountRules | undefined,
  key: string,
  account: string | null,
): AccountRules {
  const normalized = key.trim().toLowerCase();
  const { [normalized]: _replaced, ...rest } = current ?? {};
  return account === null ? rest : { ...rest, [normalized]: account };
}

const sorted = (values: Iterable<string>) =>
  [...values].toSorted((left, right) => left.localeCompare(right));

/** The owners and repositories of a host's projects that have no rule yet, sorted. */
export function accountRuleCandidates(
  labels: AccountRuleLabels,
  choice: HostChoice | undefined,
): { readonly owners: ReadonlyArray<string>; readonly repositories: ReadonlyArray<string> } {
  const unruled = (names: ReadonlyMap<string, string>, rules: AccountRules | undefined) =>
    sorted([...names].filter(([key]) => !Object.hasOwn(rules ?? {}, key)).map(([, name]) => name));
  return {
    owners: unruled(labels.owners, choice?.owners),
    repositories: unruled(labels.repositories, choice?.repositories),
  };
}

/** The saved rules on a host, owners first, each list sorted. */
export function accountOverrides(
  labels: AccountRuleLabels,
  choice: HostChoice | undefined,
): ReadonlyArray<{
  readonly kind: "owner" | "repository";
  readonly name: string;
  readonly account: string;
}> {
  const entries = (
    kind: "owner" | "repository",
    names: ReadonlyMap<string, string>,
    rules: AccountRules | undefined,
  ) =>
    sorted(Object.keys(rules ?? {})).map((key) => ({
      kind,
      name: names.get(key) ?? key,
      account: rules![key]!,
    }));
  return [
    ...entries("owner", labels.owners, choice?.owners),
    ...entries("repository", labels.repositories, choice?.repositories),
  ];
}

/** The login a new override starts on: the first one that differs from what it reads as now. */
export function newOverrideAccount(
  group: HostAccountGroup,
  choice: HostChoice | undefined,
  kind: "owner" | "repository",
  name: string,
): string | null {
  const rule = kind === "owner" ? undefined : hostAccountRuleFor(choice, name);
  const current = rule ?? hostDefaultAccount(group, choice);
  return group.selectable.find((account) => account !== current) ?? group.selectable[0] ?? null;
}

/** The CLI login a repository without a rule is read as: the host's pin, else the active one. */
export function hostDefaultAccount(
  group: HostAccountGroup,
  choice: HostChoice | undefined,
): string | null {
  const pinned = choice?.account;
  return pinned !== undefined && group.selectable.includes(pinned) ? pinned : group.activeAccount;
}
