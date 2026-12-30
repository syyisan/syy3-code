import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ServerSettings,
  type ServerSettingsPatch,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";

const fake = vi.hoisted(() => ({
  supported: true,
  settings: null as ServerSettings | null,
  patches: [] as Array<ServerSettingsPatch>,
  projects: [] as Array<unknown>,
}));

vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: ((_id: unknown, select: (settings: ServerSettings) => unknown) =>
    select(fake.settings!)) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useServerConfigs: (() => ({
    get: () => ({ environment: { capabilities: { repositoryAccounts: fake.supported } } }),
  })) as never,
}));
vi.mock(import("../../state/projects"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentProjects: {
      ...actual.environmentProjects,
      projectsAtom: Atom.make(() => fake.projects) as never,
    },
  };
});
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      updateSettings: {
        ...actual.serverEnvironment.updateSettings,
        permissionAtom: () => Atom.make(true),
      } as never,
    },
  };
});
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: (() => async (value: { input: { patch: ServerSettingsPatch } }) => {
    fake.patches.push(value.input.patch);
    fake.settings = applyServerSettingsPatch(fake.settings!, value.input.patch);
    return AsyncResult.success(undefined);
  }) as never,
}));

import { SourceControlAccountSettings } from "./SourceControlAccountSettings";

const environmentId = EnvironmentId.make("account-overrides-test");
const github = SourceControlProviderKind.make("github");

const withHosts = (hosts: Record<string, unknown>) =>
  applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, { sourceControlHosts: { github: { hosts } } });

const savedHosts = () => fake.settings!.sourceControlHosts.github?.hosts;

function renderAccounts(
  options: { readonly settings?: ServerSettings; readonly supported?: boolean } = {},
) {
  fake.supported = options.supported ?? true;
  fake.settings = options.settings ?? DEFAULT_SERVER_SETTINGS;
  fake.patches = [];
  fake.projects = [
    {
      environmentId,
      repositoryIdentity: {
        canonicalKey: "github.com/acme/web",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "https://github.com/Acme/Web.git",
        },
        provider: github,
        owner: "Acme",
        name: "Web",
      },
    },
  ];
  const definition = sourceControlClients.find("github");
  if (!definition?.credentials) throw new Error("GitHub credentials are required for this test");
  return render(
    <AppAtomRegistryProvider>
      <SourceControlAccountSettings
        environmentId={environmentId}
        definition={definition}
        credentials={definition.credentials}
        auth={{
          status: "authenticated",
          account: Option.some("personal"),
          host: Option.some("github.com"),
          detail: Option.none(),
          accounts: [
            { host: "github.com", account: "personal", active: true, authenticated: true },
            { host: "github.com", account: "work", active: false, authenticated: true },
          ],
        }}
        onSaved={vi.fn()}
      />
    </AppAtomRegistryProvider>,
  );
}

it("adds a login for an owner and removes it again", async () => {
  await using screen = await renderAccounts();
  await expect
    .element(screen.getByText("Every repository uses the default account."))
    .toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Add override" }));
  await userEvent.click(page.getByRole("menuitem", { name: "Acme", exact: true }));
  await expect
    .poll(savedHosts)
    .toEqual({ "github.com": { enabled: true, owners: { acme: "work" } } });

  await userEvent.click(screen.getByRole("button", { name: "Remove override for Acme" }));
  await expect.poll(savedHosts).toEqual({});
  expect(fake.patches.at(-1)).toEqual({
    setSourceControlAccount: {
      kind: "github",
      host: "github.com",
      change: { rule: { map: "owners", key: "Acme", account: null } },
    },
  });
});

it("says a repository cannot be read while its login is signed out", async () => {
  await using screen = await renderAccounts({
    settings: withHosts({
      "github.com": { enabled: true, repositories: { "acme/web": "gone" } },
    }),
  });
  await expect
    .element(
      screen.getByText(
        "This login is not signed in on the server, so Acme/Web can't be read or changed. Choose another login or remove the override.",
        { exact: true },
      ),
    )
    .toBeVisible();
});

it("does not offer overrides on a server that would ignore them", async () => {
  await using screen = await renderAccounts({ supported: false });
  await expect.element(screen.getByText("Account", { exact: true })).toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Add override" }))
    .not.toBeInTheDocument();
});
