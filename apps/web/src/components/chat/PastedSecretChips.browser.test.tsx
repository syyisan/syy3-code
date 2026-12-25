import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId, RunId, SecretProviderId, ThreadId, TurnItemId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { AddSecretDialog } from "./AddSecretDialog";
import { PastedSecretChips, SecretDestination } from "./PastedSecretChips";
import { SecretRequestCard } from "./SecretRequestCard";

const local = EnvironmentId.make("environment-local");
const remote = EnvironmentId.make("environment-remote");

const connection = vi.hoisted(() => ({
  current: null as null | { target: unknown; profile: unknown },
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: (() =>
    connection.current && {
      entry: { ...connection.current, enabled: true },
      connection: { phase: "connected" },
    }) as never,
  usePrimaryEnvironmentId: () => local,
  useEnvironmentLabel: (id) => (id === remote ? "Build server" : "This computer"),
}));

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => true,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const config = Atom.make({
    featureFlags: { secretProviders: true },
    pastedSecretReferences: true,
    secretRequestReferences: true,
    settings: {
      secretProviders: {
        work: { kind: "one_password", label: "Work vault", config: { account: "work" } },
      },
    },
  });
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => config) as never },
  };
});

it("names the machine a key goes to only when it is another one", async () => {
  await using screen = await render(<SecretDestination environmentId={remote} sendsValue />);
  expect(screen.container.textContent).toBe("The key is saved on Build server.");
  await screen.rerender(<SecretDestination environmentId={local} sendsValue />);
  expect(screen.container.textContent).toBe("");
});

const UNENCRYPTED =
  "This connection is not encrypted. Others on the network could read the key while it is sent.";

const added = (httpBaseUrl: string, serverIdentityKey?: string) => {
  const route = { environmentId: remote, label: "Build server", connectionId: "build-server" };
  return {
    target: new BearerConnectionTarget(route),
    profile: Option.some(
      new BearerConnectionProfile({
        ...route,
        httpBaseUrl,
        wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
        ...(serverIdentityKey === undefined ? {} : { serverIdentityKey }),
      }),
    ),
  };
};
const ownServer = (httpBaseUrl: string) => ({
  target: new PrimaryConnectionTarget({
    environmentId: local,
    label: "This computer",
    httpBaseUrl,
    wsBaseUrl: httpBaseUrl.replace(/^http/, "ws"),
  }),
  profile: Option.none(),
});

it.each([
  ["another machine over plain HTTP", remote, added("http://192.168.1.20:3773"), true],
  ["the page's own server over plain HTTP", local, ownServer("http://192.168.1.20:3773"), true],
  ["this machine", local, ownServer("http://127.0.0.1:3773"), false],
  ["localhost", remote, added("http://localhost:3773"), false],
  ["HTTPS", remote, added("https://build.example.test"), false],
  ["Tailscale", remote, added("http://100.100.1.2:3773"), false],
  ["end-to-end encryption", remote, added("http://192.168.1.20:3773", "pinned-key"), false],
])("says whether a key crosses the network in the clear: %s", async (_, id, route, warns) => {
  connection.current = route;
  await using screen = await render(<SecretDestination environmentId={id} sendsValue />);
  if (warns) expect(screen.container.textContent).toContain(UNENCRYPTED);
  else expect(screen.container.textContent).not.toContain(UNENCRYPTED);
});

const pickWorkVault = async () => {
  await userEvent.click(page.getByRole("combobox"));
  await userEvent.click(page.getByRole("option", { name: "Work vault" }));
};

it("does not warn in the dialog while a secret provider reads the value on the server", async () => {
  connection.current = added("http://192.168.1.20:3773");
  await using _screen = await render(
    <AddSecretDialog environmentId={remote} takenNames={[]} onAdd={vi.fn()} close={vi.fn()} />,
  );
  await expect.element(page.getByText(UNENCRYPTED)).toBeVisible();
  await pickWorkVault();
  await expect.element(page.getByText(UNENCRYPTED)).not.toBeInTheDocument();
  await expect.element(page.getByText("The key is saved on Build server.")).toBeVisible();
});

it("does not warn on a request card while a secret provider reads the value", async () => {
  connection.current = added("http://192.168.1.20:3773");
  const at = DateTime.makeUnsafe("2026-12-24T00:00:00.000Z");
  await using _screen = await render(
    <SecretRequestCard
      environmentId={remote}
      visibility="local"
      item={{
        id: TurnItemId.make("secret-1"),
        threadId: ThreadId.make("thread-secret"),
        runId: RunId.make("run-1"),
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "running",
        title: null,
        startedAt: at,
        completedAt: null,
        updatedAt: at,
        type: "secret_request",
        label: "DEPLOY_TOKEN",
        reason: "Needed to deploy.",
        secretStatus: "pending",
      }}
    />,
  );
  await expect.element(page.getByText(UNENCRYPTED)).toBeVisible();
  await pickWorkVault();
  await expect.element(page.getByText(UNENCRYPTED)).not.toBeInTheDocument();
});

it("warns beside waiting keys only when one of them is sent as a value", async () => {
  connection.current = added("http://192.168.1.20:3773");
  const reference = "op://vault/item/field";
  const read = {
    id: 1,
    name: "FROM_VAULT",
    value: reference,
    text: reference,
    reference: { provider: SecretProviderId.make("work"), reference },
  };
  const typed = { id: 2, name: "TYPED", value: "made-up", text: "made-up" };
  const chips = (items: ReadonlyArray<typeof typed>) => (
    <PastedSecretChips
      environmentId={remote}
      items={items}
      savedNames={[]}
      busy={false}
      onRemove={vi.fn()}
      onPlain={vi.fn()}
      onRename={vi.fn()}
      onReplace={vi.fn()}
    />
  );
  await using screen = await render(chips([read, typed]));
  expect(screen.container.textContent).toContain(UNENCRYPTED);
  await screen.rerender(chips([read]));
  expect(screen.container.textContent).toContain("The key is saved on Build server.");
  expect(screen.container.textContent).not.toContain(UNENCRYPTED);
});
