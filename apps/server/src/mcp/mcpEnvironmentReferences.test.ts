import type { ResolvedMcpServer } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import {
  environmentReferenceNames,
  expandEnvironmentReferences,
} from "./mcpEnvironmentReferences.ts";

const stdio = (name: string, ...args: ReadonlyArray<string>): ResolvedMcpServer => ({
  name,
  transport: { type: "stdio", command: "${BIN}/serve", args, env: [] },
});
const environment: Readonly<Record<string, string>> = { BIN: "/opt", EMPTY: "", NESTED: "${BIN}" };
const argumentsOf = (...args: ReadonlyArray<string>) => {
  const { servers, missing } = expandEnvironmentReferences(
    [stdio("notes", ...args)],
    (name) => environment[name],
  );
  const transport = servers[0]?.transport;
  return { args: transport?.type === "stdio" ? transport.args : undefined, missing };
};

it("fills in the forms agents' own configs use, defaults included", () => {
  expect(
    argumentsOf("${BIN}", "${env:BIN}/x", "a${BIN}b${BIN}", "${UNSET:-one}", "${EMPTY:-two}").args,
  ).toEqual(["/opt", "/opt/x", "a/optb/opt", "one", "two"]);
  // An empty variable is set, and a value is not expanded a second time.
  expect(argumentsOf("${EMPTY}", "${NESTED}").args).toEqual(["", "${BIN}"]);
  // Anything else stays as written.
  expect(argumentsOf("$BIN", "${}", "${1A}", "${a.b}").args).toEqual([
    "$BIN",
    "${}",
    "${1A}",
    "${a.b}",
  ]);
});

it("leaves out only the server naming an unset variable, and names each once", () => {
  const servers = [
    stdio("docs", "${TOKEN}", "${TOKEN}", "${KEY}", "${X:-fallback}"),
    stdio("notes"),
  ];
  expect(environmentReferenceNames(servers)).toEqual(["BIN", "TOKEN", "KEY", "X"]);
  const expanded = expandEnvironmentReferences(servers, (name) => environment[name]);
  expect(expanded.servers.map(({ name }) => name)).toEqual(["notes"]);
  expect(expanded.missing).toEqual(new Map([["docs", ["TOKEN", "KEY"]]]));
});

it("fills in an OAuth client's ID and secret, and leaves its server out without them", () => {
  const mail = (clientId: string, value: string): ResolvedMcpServer => ({
    name: "mail",
    transport: {
      type: "http",
      url: "https://mail.example.test/mcp",
      headers: [],
      oauth: {
        clientId,
        issuer: "https://accounts.example.test",
        clientSecret: { value, sensitive: true },
      },
    },
  });
  const lookup = (name: string) => ({ ID: "id", SECRET: "secret" })[name];
  const servers = [mail("${ID}", "${SECRET}")];
  expect(environmentReferenceNames(servers)).toEqual(["ID", "SECRET"]);
  // What settings wrote stays beside it.
  expect(expandEnvironmentReferences(servers, lookup).servers).toEqual([
    { ...mail("id", "secret"), configured: servers[0]!.transport },
  ]);
  expect(expandEnvironmentReferences([mail("${NO_ID}", "${NO_SECRET}")], lookup)).toEqual({
    servers: [],
    missing: new Map([["mail", ["NO_ID", "NO_SECRET"]]]),
    values: [],
  });
});
