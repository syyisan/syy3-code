import {
  BearerConnectionProfile,
  BearerConnectionTarget,
  PrimaryConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { SecretDestination } from "./PastedSecretChips";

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

it("names the machine a key goes to only when it is another one", async () => {
  await using screen = await render(<SecretDestination environmentId={remote} />);
  expect(screen.container.textContent).toBe("The key is saved on Build server.");
  await screen.rerender(<SecretDestination environmentId={local} />);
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
  await using screen = await render(<SecretDestination environmentId={id} />);
  if (warns) expect(screen.container.textContent).toContain(UNENCRYPTED);
  else expect(screen.container.textContent).not.toContain(UNENCRYPTED);
});
