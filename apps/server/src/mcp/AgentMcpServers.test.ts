import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type AgentMcpServerImportInput,
  type ServerSettings as ServerSettingsValue,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Node cannot make a named pipe itself.
import * as NodeChildProcess from "node:child_process";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentMcpServers from "./AgentMcpServers.ts";
import { parseClaudeJson, parseCodexToml } from "./AgentMcpServers.ts";

type Settings = Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0];

/** Runs `use` with the agents' configs in a home of its own, never this machine's. */
const inHome = <A, E>(
  files: Record<string, string>,
  use: (
    home: string,
  ) => Effect.Effect<
    A,
    E,
    | AgentMcpServers.AgentMcpServers
    | ServerSettings.ServerSettingsService
    | NodeServices.NodeServices
  >,
  settings: (home: string) => Settings = () => ({}),
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    for (const [file, text] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(path.join(home, file)), { recursive: true });
      yield* fs.writeFileString(path.join(home, file), text);
    }
    return yield* use(home).pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provide(
        AgentMcpServers.layer.pipe(
          Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest(settings(home))),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

const list = Effect.flatMap(AgentMcpServers.AgentMcpServers, (service) => service.list);
const importUnlisted = (input: AgentMcpServerImportInput) =>
  Effect.flatMap(AgentMcpServers.AgentMcpServers, (service) => service.importServer(input));
/** As a client does: from the list it shows, unless the input names another reading. */
const importServer = Effect.fnUntraced(function* (input: AgentMcpServerImportInput) {
  if (input.from.version !== undefined) return yield* importUnlisted(input);
  const version = (yield* list).servers.find(({ name }) => name === input.from.name)?.version;
  assert.isDefined(version);
  return yield* importUnlisted({ ...input, from: { ...input.from, version } });
});

const claudeFile = (mcpServers: unknown) => ({ ".claude.json": JSON.stringify({ mcpServers }) });
const fromClaude = (name: string) => ({ name, file: "~/.claude.json" });

const listed = (mcpServers: unknown) =>
  inHome(claudeFile(mcpServers), () => list).pipe(Effect.map(({ servers }) => servers));

it.effect("brings references along and leaves written values behind", () =>
  Effect.gen(function* () {
    const [server] = yield* listed({
      tracker: {
        type: "http",
        url: "https://tracker.example/mcp",
        headers: {
          Authorization: "Bearer sk-live-123",
          "X-Team": "${TEAM_ID}",
          "X-Key": "${KEY:-sk-live-456}",
          "X-Debug": "",
        },
      },
    });
    assert.deepStrictEqual(server?.transport, {
      type: "http",
      url: "https://tracker.example/mcp",
      headers: [
        { name: "Authorization", value: "", sensitive: true },
        { name: "X-Team", value: "${TEAM_ID}", sensitive: false },
        { name: "X-Key", value: "", sensitive: true },
        { name: "X-Debug", value: "", sensitive: false },
      ],
    });
    assert.deepStrictEqual(server?.valuesToEnter, ["Authorization header", "X-Key header"]);
  }),
);

it.effect("never lists or logs a key, wherever a config writes it", () =>
  Effect.gen(function* () {
    // Each holds the marker as part of a key the listing has to leave behind.
    const key = "sk-test-LEAK0123456789abcdef";
    const plain = "LEAK-correct horse";
    const entries: Record<string, unknown> = {
      env: { command: "a", env: { ANY: plain } },
      header: { url: "https://a.example/mcp", headers: { "X-Any": plain } },
      flag: { command: "a", args: ["--api-key", plain, "--verbose"] },
      joined: { command: "a", args: [`--password=${plain}`, `API_TOKEN=${plain}`] },
      positional: { command: "a", args: [key] },
      fallback: { command: "a", args: ["${KEY:-LEAKx}", `\${THING:-${key}}`] },
      remote: {
        command: "npx",
        args: ["mcp-remote", "https://a.example/mcp", "--header", `X-Whatever: ${plain}`],
      },
      shell: {
        command: "sh",
        args: ["-c", `TOKEN=LEAKa1 run --secret LEAKb2 'x' "password": "LEAK c"`],
      },
      json: { command: "a", args: [`{"config":{"apiKey":"${plain}"}}`] },
      database: { command: "a", args: ["postgres://me:LEAKpass@db.example/app"] },
      bare: { command: `env API_KEY=LEAKq a` },
      query: { url: `https://a.example/mcp?team=x&api_key=LEAKz&v=${key}#token=LEAKh` },
      user: { url: "https://LEAKuser@a.example/mcp" },
      path: { url: "https://a.example/s/LEAK0a1b2c3d4e5f6a7b/mcp" },
      encoded: { url: "https://a.example/mcp?api%5Fkey=LEAKz&%zz=1" },
      shortPath: { url: "https://a.example/u/LEAK1a2b/mcp" },
      namedPath: { url: "https://a.example/token/LEAK12/mcp" },
      padded: { command: "a", args: ["login", "dXNLEAKcjpwYXNzd29yZA=="] },
      unpadded: { command: "a", args: ["aB3/xLEAK9Qz+7vT2pLm"] },
      uuid: { url: "https://a.example/00000000-1ea4-4bbb-8ccc-0123456789ab/mcp" },
      oauth: { url: "https://a.example/mcp", oauth: { clientId: "id", clientSecret: "LEAKo" } },
      huge: { command: "a", args: [`${"x ".repeat(9000)}LEAKlong`] },
      odd: { command: "a", args: [{ LEAK: "x" }], env: { A: { LEAK: "x" } }, "LEAK a key!": 1 },
    };
    const logs: Array<unknown> = [];
    const listing = yield* inHome(
      {
        ...claudeFile(entries),
        ".codex/config.toml": `token = "LEAKtoml" = broken`,
        ".cursor/mcp.json": `{"mcpServers": {"LEAKjson" "x"`,
      },
      () => list,
    ).pipe(
      Effect.provide(
        Logger.layer([Logger.make((entry) => void logs.push(entry.message, entry.cause))]),
      ),
    );
    assert.deepStrictEqual(
      listing.servers.map(({ name }) => name),
      Object.keys(entries),
    );
    assert.notInclude(JSON.stringify([listing, logs]), "LEAK");
    assert.notInclude(JSON.stringify(listing), "1ea4");
    assert.deepStrictEqual(
      listing.unread?.map(({ file, reason }) => [file, reason]),
      [
        ["~/.codex/config.toml", "invalid"],
        ["~/.cursor/mcp.json", "invalid"],
      ],
    );
  }),
);

it.effect("names the variable that stands in for a key, and leaves ordinary text alone", () =>
  Effect.gen(function* () {
    const plain = [
      "-y",
      "@modelcontextprotocol/server-filesystem@2025.8.21",
      "/home/me/projects/2024-reports",
      "--token-file",
      "/run/secrets/token.txt",
      "--api-key",
      "${TRACKER_KEY}",
      "--port=8080",
      "ghcr.io/me/mcp@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      "https://mcp.example/v1/mcp?project=shop",
      "https://mcp.example/auth/v1/server42/2025-06-18",
      "https://mcp.example/workspaces/00000000-1ea4-4bbb-8ccc-0123456789ab/mcp",
      "src/Users/MyProjects/app2server",
      "oauth2-proxy-server-v2",
    ];
    const servers = yield* listed({
      plain: { command: "npx", args: plain },
      "my tracker": {
        command: "tracker",
        args: ["--api-key", "abc", "--api-key=def", "--port", 8080],
      },
      page: { url: "https://page.example/mcp?token=abc" },
    });
    assert.deepStrictEqual(
      servers.map(({ transport, keysToSet }) => [
        transport?.type === "stdio" ? transport.args : transport?.url,
        keysToSet,
      ]),
      [
        [plain, undefined],
        [
          [
            "--api-key",
            "${MY_TRACKER_API_KEY}",
            "--api-key=${MY_TRACKER_API_KEY_2}",
            "--port",
            "8080",
          ],
          ["MY_TRACKER_API_KEY", "MY_TRACKER_API_KEY_2"],
        ],
        ["https://page.example/mcp?token=${PAGE_TOKEN}", ["PAGE_TOKEN"]],
      ],
    );
  }),
);

it.effect("says which references an agent and syy3code may read differently", () =>
  Effect.gen(function* () {
    const args = ["${A}", "${env:B}", "${C:-d}", "${workspaceFolder}", "${input:x}"];
    const json = JSON.stringify({ mcpServers: { s: { command: "s", args } } });
    const { servers } = yield* inHome(
      {
        ".claude.json": json,
        ".codex/config.toml":
          '[mcp_servers.c]\ncommand = "c"\nenv_vars = ["HOME"]\nenv = { X = "${X}" }',
        ".cursor/mcp.json": JSON.stringify({ mcpServers: { cursor: { command: "s", args } } }),
      },
      () => list,
    );
    assert.deepStrictEqual(
      servers.map(({ name, referencesToCheck }) => [name, referencesToCheck]),
      [
        ["s", ["${env:B}"]],
        ["c", ["${X}"]],
        ["cursor", ["${workspaceFolder}"]],
      ],
    );
  }),
);

it.effect("keeps the other agents' servers when one config is broken, huge or not a file", () =>
  Effect.gen(function* () {
    const good = (name: string) => JSON.stringify({ mcpServers: { [name]: { command: "x" } } });
    const { servers, unread } = yield* inHome(
      {
        ".claude.json": `{"mcpServers": {"half": {"command": "x"}, `,
        ".codex/config.toml": `# ${"x".repeat(AgentMcpServers.MAX_CONFIG_BYTES)}`,
        ".kiro/settings/mcp.json/a-folder": "",
        ".gemini/config/mcp_config.json": "",
        "dotfiles/cursor.json": `\uFEFF${good("linked")}`,
        ".fx/mcp.json": JSON.stringify({
          mcpServers: {
            fine: { command: "x" },
            text: "x",
            none: null,
            list: [],
            empty: {},
            n: { url: 5 },
          },
        }),
      },
      (home) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fs.makeDirectory(path.join(home, ".cursor"));
          yield* fs.symlink(
            path.join(home, "dotfiles", "cursor.json"),
            path.join(home, ".cursor", "mcp.json"),
          );
          // A link that leads nowhere is a missing file.
          yield* fs.makeDirectory(path.join(home, ".gemini", "antigravity"));
          yield* fs.symlink(
            path.join(home, "gone"),
            path.join(home, ".gemini", "antigravity", "mcp_config.json"),
          );
          return yield* list;
        }),
    );
    assert.deepStrictEqual(
      servers.map(({ name }) => name),
      ["linked", "fine"],
    );
    assert.deepStrictEqual(
      unread?.map(({ agent, reason }) => [agent, reason]),
      [
        ["Claude", "invalid"],
        ["Codex", "too-large"],
        ["Kiro", "unreadable"],
      ],
    );
  }),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "doesn't wait on a pipe in a config's place",
  () =>
    Effect.gen(function* () {
      const { unread } = yield* inHome({}, (home) =>
        Effect.sync(() => NodeChildProcess.execFileSync("mkfifo", [`${home}/.claude.json`])).pipe(
          Effect.andThen(list),
        ),
      );
      assert.deepStrictEqual(
        unread?.map(({ reason }) => reason),
        ["unreadable"],
      );
    }),
);

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "doesn't wait on a pipe that takes a config's place while it is read",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped();
      const file = `${home}/.claude.json`;
      yield* fs.writeFileString(file, claudeFile({ notes: { command: "x" } })[".claude.json"]);
      const swapping = FileSystem.FileSystem.of({
        ...fs,
        stat: (path) =>
          fs
            .stat(path)
            .pipe(
              Effect.tap(() =>
                path === file
                  ? fs
                      .remove(file)
                      .pipe(
                        Effect.andThen(
                          Effect.sync(() => NodeChildProcess.execFileSync("mkfifo", [file])),
                        ),
                      )
                  : Effect.void,
              ),
            ),
      });
      const { servers } = yield* list.pipe(
        Effect.provide(
          AgentMcpServers.layer.pipe(
            Layer.provide(Layer.succeed(FileSystem.FileSystem, swapping)),
            Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
          ),
        ),
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(HostProcess.Environment, {}),
      );
      assert.deepStrictEqual(
        servers.map(({ name }) => name),
        ["notes"],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("lists servers apart when only their written values differ", () =>
  Effect.gen(function* () {
    const file = (token: string) =>
      JSON.stringify({ mcpServers: { notes: { command: "notes", env: { TOKEN: token } } } });
    const { servers } = yield* inHome(
      { ".claude.json": file("one"), ".cursor/mcp.json": file("two"), ".fx/mcp.json": file("one") },
      () => list,
    );
    assert.deepStrictEqual(
      servers.map(({ sources }) => sources.map(({ agent }) => agent)),
      [["Claude", "fx"], ["Cursor"]],
    );
  }),
);

it.effect("says which look-alike a saved server is not a copy of", () =>
  Effect.gen(function* () {
    const stdio = (token: string) => ({ command: "notes", env: { TOKEN: token } });
    const http = (token: string, header = "Key") => ({
      url: "https://notes.example/mcp",
      headers: { [header]: token },
    });
    const respelled = (token: string) => http(token, "KEY");
    for (const [entry, other, saved] of [
      [stdio, stdio, { type: "stdio", command: "notes", args: [], env: [["TOKEN", "LEAKtwo"]] }],
      ...[http, respelled].map(
        (other) =>
          [
            http,
            other,
            { type: "http", url: "https://notes.example/mcp", headers: [["key", "LEAKtwo"]] },
          ] as const,
      ),
    ] as const) {
      const variables = (entries: ReadonlyArray<readonly [string, string]>) =>
        entries.map(([name, value]) => ({ name, value, sensitive: true }));
      const file = (notes: unknown) => JSON.stringify({ mcpServers: { notes } });
      const { servers } = yield* inHome(
        { ".claude.json": file(entry("LEAKone")), ".cursor/mcp.json": file(other("LEAKtwo")) },
        () => list,
        () => ({
          mcpServers: {
            notes: {
              enabled: true,
              transport:
                saved.type === "stdio"
                  ? { ...saved, env: variables(saved.env) }
                  : { ...saved, headers: variables(saved.headers) },
            },
            // Holds a value typed by the user, so it could be a copy of either.
            typed: { enabled: true, transport: { ...saved, env: [], headers: [] } as never },
          },
        }),
      );
      assert.deepStrictEqual(
        servers.map(({ sources, notSavedAs }) => [sources[0]?.agent, notSavedAs]),
        [
          ["Claude", ["notes"]],
          ["Cursor", undefined],
        ],
      );
      assert.notInclude(JSON.stringify(servers), "LEAK");
    }
  }),
);

const kept = (name: string, from = name) => ({
  name,
  value: "",
  sensitive: true,
  valueRedacted: true,
  ...(from === name ? {} : { storedAs: { server: "notes", variable: from } }),
});

/** The real settings service, whose file and secret store sit in a folder of their own. */
const inRealSettings = <A, E>(
  files: Record<string, string>,
  use: (
    home: string,
    settingsPath: string,
  ) => Effect.Effect<
    A,
    E,
    | AgentMcpServers.AgentMcpServers
    | ServerSettings.ServerSettingsService
    | ServerSecretStore.ServerSecretStore
    | NodeServices.NodeServices
  >,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    for (const [file, text] of Object.entries(files)) {
      yield* fs.writeFileString(path.join(home, file), text);
    }
    return yield* Effect.gen(function* () {
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      return yield* use(home, settingsPath);
    }).pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provide(
        AgentMcpServers.layer.pipe(
          Layer.provideMerge(ServerSettings.layer),
          Layer.provideMerge(ServerSecretStore.layer),
          Layer.provide(ManagedPolicy.layerTest()),
          Layer.provideMerge(Layer.fresh(SqlitePersistence.layerMemory)),
          Layer.provideMerge(
            Layer.fresh(ServerConfig.layerTest(home, { prefix: "t3code-agent-mcp-" })),
          ),
        ),
      ),
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)));

it.effect(
  "copies written values straight into the secret store, leaving the config as it is",
  () => {
    const files = claudeFile({
      notes: { command: "notes", env: { NOTES_TOKEN: "LEAKtoken", TEAM: "${TEAM}" } },
    });
    return inRealSettings(files, (home, settingsPath) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* importServer({
          from: fromClaude("notes"),
          name: "notes",
          server: {
            enabled: false,
            transport: {
              type: "stdio",
              command: "notes",
              args: [],
              env: [
                kept("RENAMED", "NOTES_TOKEN"),
                { name: "TEAM", value: "${TEAM}", sensitive: false },
              ],
            },
          },
        });
        const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
        const transport = settings.mcpServers["notes" as never]?.transport;
        assert.deepStrictEqual(
          transport?.type === "stdio"
            ? transport.env.map(({ name, value }) => [name, value])
            : null,
          [
            ["RENAMED", "LEAKtoken"],
            // Written as it is, for the session to fill in.
            ["TEAM", "${TEAM}"],
          ],
        );
        assert.isFalse(settings.mcpServers["notes" as never]?.enabled);
        const saved = yield* fs.readFileString(settingsPath);
        assert.include(saved, "RENAMED");
        assert.notInclude(saved, "LEAK");
        assert.notInclude(
          JSON.stringify(
            ServerSettings.redactServerSettingsForClient(settings, { secretReferences: true }),
          ),
          "LEAK",
        );
        assert.strictEqual(yield* fs.readFileString(`${home}/.claude.json`), files[".claude.json"]);
      }),
    );
  },
);

const mail = { url: "https://mail.example/mcp?token=LEAKurl", headers: { "X-Key": "LEAKkey" } };
const shownMail = "https://mail.example/mcp?token=${MAIL_TOKEN}";
const mailImport = (
  url: string,
  headers = [kept("X-Key")],
  name = "mail",
): AgentMcpServerImportInput => ({
  from: fromClaude("mail"),
  name,
  server: { enabled: true, transport: { type: "http", url, headers } },
});

it.effect("sends no written value to another address, nor one the config doesn't hold", () =>
  inHome(claudeFile({ mail }), () =>
    Effect.gen(function* () {
      const refused = [
        mailImport("https://elsewhere.example/mcp"),
        // A name for the key could stand for any part of the address.
        mailImport("https://${HOST}/mcp"),
        mailImport(shownMail, [kept("X-Other")]),
        { ...mailImport(shownMail), from: { name: "mail", file: "~/.ssh/config" } },
        { ...mailImport(shownMail), from: { ...fromClaude("mail"), project: "~/shop" } },
        {
          ...mailImport(shownMail),
          server: {
            enabled: true,
            transport: { type: "stdio" as const, command: "x", args: [], env: [kept("X-Key")] },
          },
        },
      ];
      for (const input of refused) {
        const error = yield* importServer(input).pipe(Effect.flip);
        assert.include(error, { _tag: "AgentMcpServerImportError", reason: "changed" });
        assert.notInclude(JSON.stringify(error), "LEAK");
      }
      const settings = yield* ServerSettings.ServerSettingsService;
      assert.deepStrictEqual((yield* settings.getSettings).mcpServers, {});
      // Nor to a client that doesn't say which reading the user saw, though typed values are its own.
      assert.include(yield* importUnlisted(mailImport(shownMail)).pipe(Effect.flip), {
        reason: "changed",
      });
      // The address as it was listed, and one typed again elsewhere, are fine. HTTP header names
      // are the same in any case.
      yield* importServer(mailImport(shownMail, [kept("x-key")]));
      yield* importUnlisted(
        mailImport(
          "https://elsewhere.example/mcp",
          [{ name: "X-Key", value: "typed", sensitive: true } as never],
          "mail-2",
        ),
      );
      assert.deepStrictEqual(
        Object.values((yield* settings.getSettings).mcpServers).map(
          ({ transport }) =>
            transport.type === "http" && [transport.url, transport.headers[0]?.value],
        ),
        [
          [shownMail, "LEAKkey"],
          ["https://elsewhere.example/mcp", "typed"],
        ],
      );
    }),
  ),
);

it.effect("copies written values only as listed, and only for the listed command line", () => {
  const args = ["--key", "sk-LEAK0123456789", ""];
  const files = (token: string) =>
    claudeFile({ notes: { command: "notes", args, env: { TOKEN: token } } });
  return inHome(files("LEAKone"), (home) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const settings = yield* ServerSettings.ServerSettingsService;
      const saved = settings.getSettings.pipe(Effect.map(({ mcpServers }) => mcpServers));
      const [shown] = (yield* list).servers;
      const transport = shown?.transport;
      if (transport?.type !== "stdio") return assert.fail("no notes server");
      assert.isString(shown?.version);
      const copy = (
        patch: Partial<typeof transport> = {},
        version = shown?.version,
      ): AgentMcpServerImportInput => ({
        from: { ...fromClaude("notes"), ...(version === undefined ? {} : { version }) },
        name: "notes",
        server: {
          enabled: true,
          transport: { ...transport, env: [kept("TOKEN")], ...patch },
        },
      });
      const refusedReason = (input: AgentMcpServerImportInput) =>
        importServer(input).pipe(
          Effect.flip,
          Effect.map((error) => ("reason" in error ? error.reason : error._tag)),
        );
      for (const patch of [
        { command: "other" },
        { args: ["--print"] },
        { args: transport.args.slice(0, 2) },
      ]) {
        assert.strictEqual(yield* refusedReason(copy(patch)), "changed");
      }

      // The same command line with another value since it was listed.
      yield* fs.writeFileString(`${home}/.claude.json`, files("LEAKtwo")[".claude.json"]);
      assert.strictEqual(yield* refusedReason(copy()), "changed");
      assert.deepStrictEqual(yield* saved, {});
      const again = (yield* list).servers[0]?.version;
      assert.notStrictEqual(again, shown?.version);
      yield* importServer(copy({}, again));
      const copied = (yield* saved)["notes" as never]?.["transport"] as typeof transport;
      assert.strictEqual(copied.env[0]?.value, "LEAKtwo");

      // Values typed again go anywhere.
      yield* importServer({
        ...copy(
          { command: "other", env: [{ name: "TOKEN", value: "typed", sensitive: true }] },
          again,
        ),
        name: "notes-2",
      });
    }),
  );
});

it.effect("never copies over a server that is already there", () =>
  inHome(
    claudeFile({ mail }),
    () =>
      Effect.gen(function* () {
        const settings = yield* ServerSettings.ServerSettingsService;
        const before: ServerSettingsValue = yield* settings.getSettings;
        const error = yield* importServer(mailImport(shownMail)).pipe(Effect.flip);
        assert.include(error, { reason: "name-taken" });
        assert.deepStrictEqual((yield* settings.getSettings).mcpServers, before.mcpServers);
      }),
    () => ({
      mcpServers: {
        mail: { enabled: true, transport: { type: "stdio", command: "mine", args: [], env: [] } },
      },
    }),
  ),
);

it("reads Codex's passed-through variables and bearer token as references", () => {
  const servers = parseCodexToml(`
[mcp_servers.notes]
command = "notes-mcp"
args = ["--stdio"]
env_vars = ["NOTES_HOME", "NOTES_TEAM", { name = "NOTES_LOG", source = "local" }, "not a name"]
cwd = "/srv"

[mcp_servers.notes.env]
NOTES_TEAM = "written"

[mcp_servers.tracker]
url = "https://tracker.example/mcp"
bearer_token_env_var = "TRACKER_TOKEN"
enabled = false
`);
  assert.deepStrictEqual(
    servers.map(({ name, transport, dropped, disabled }) => ({
      name,
      transport,
      dropped,
      disabled,
    })),
    [
      {
        name: "notes",
        transport: {
          type: "stdio",
          command: "notes-mcp",
          args: ["--stdio"],
          // The value written out wins over the one passed through; an unset one is skipped.
          env: [
            { name: "NOTES_TEAM", value: "written", sensitive: true },
            { name: "NOTES_HOME", value: "${NOTES_HOME:-}", sensitive: false },
            { name: "NOTES_LOG", value: "${NOTES_LOG:-}", sensitive: false },
          ],
        },
        dropped: ["cwd", "env_vars"],
        disabled: false,
      },
      {
        name: "tracker",
        transport: {
          type: "http",
          url: "https://tracker.example/mcp",
          headers: [{ name: "Authorization", value: "Bearer ${TRACKER_TOKEN}", sensitive: false }],
        },
        dropped: [],
        disabled: true,
      },
    ],
  );
});

it("reads the servers of one project with its folder", () => {
  const servers = parseClaudeJson(
    JSON.stringify({ projects: { "/srv/shop": { mcpServers: { shop: { command: "x" } } } } }),
  );
  assert.deepStrictEqual(
    servers.map(({ name, project }) => [name, project]),
    [["shop", "/srv/shop"]],
  );
});

it("keeps a Codex server with blank names, reading only the header it keeps", () => {
  const servers = parseCodexToml(`
[mcp_servers.notes]
command = "notes-mcp"
env_vars = ["   ", " NOTES_HOME "]

[mcp_servers.api]
url = "https://api.example/mcp"

[mcp_servers.api.http_headers]
"   " = "sk-blank"
" X-Api-Key " = "sk-one"
"x-api-key" = "sk-two"

[mcp_servers.api.env_http_headers]
"" = "TENANT_ID"
`);
  assert.deepStrictEqual(
    servers.map(({ name, transport }) => ({ name, transport })),
    [
      {
        name: "notes",
        transport: {
          type: "stdio",
          command: "notes-mcp",
          args: [],
          env: [{ name: "NOTES_HOME", value: "${NOTES_HOME:-}", sensitive: false }],
        },
      },
      {
        name: "api",
        transport: {
          type: "http",
          url: "https://api.example/mcp",
          headers: [{ name: "X-Api-Key", value: "sk-one", sensitive: true }],
        },
      },
    ],
  );
});

it.effect("lists a server several agents share once, with each file", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const notes = { command: "notes-mcp", args: [] };
    yield* fs.writeFileString(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          notes,
          old: { type: "sse", url: "https://old.example" },
          live: { type: "ws", url: "wss://live.example" },
        },
      }),
    );
    yield* fs.makeDirectory(path.join(home, ".cursor"));
    // Cursor allows comments.
    yield* fs.writeFileString(
      path.join(home, ".cursor", "mcp.json"),
      `{ // mine\n "mcpServers": ${JSON.stringify({ notes })} }`,
    );
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers.list.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, { CURSOR_CONFIG_DIR: path.join(home, "cli") }),
    );
    assert.deepStrictEqual(
      servers.map(({ name, unsupported, sources }) => ({ name, unsupported, sources })),
      [
        {
          name: "notes",
          unsupported: undefined,
          sources: [
            {
              agent: "Claude",
              driver: ProviderDriverKind.make("claudeAgent"),
              file: "~/.claude.json",
            },
            {
              agent: "Cursor",
              driver: ProviderDriverKind.make("cursor"),
              file: "~/.cursor/mcp.json",
            },
          ],
        },
        {
          name: "old",
          unsupported: "sse",
          sources: [
            {
              agent: "Claude",
              driver: ProviderDriverKind.make("claudeAgent"),
              file: "~/.claude.json",
            },
          ],
        },
      ],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      AgentMcpServers.layer.pipe(
        Layer.provideMerge(ServerSettings.ServerSettingsService.layerTest()),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("reads each enabled provider instance's own home, not the default one", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const server = (arg: string) => ({ command: "echo", args: [arg] });
    yield* fs.writeFileString(
      path.join(home, ".claude.json"),
      JSON.stringify({ mcpServers: { "server-a": server("a") } }),
    );
    yield* fs.makeDirectory(path.join(home, ".claude_personal"));
    yield* fs.writeFileString(
      path.join(home, ".claude_personal", ".claude.json"),
      JSON.stringify({ mcpServers: { "server-b": server("b") } }),
    );
    yield* fs.makeDirectory(path.join(home, ".codex"));
    yield* fs.writeFileString(
      path.join(home, ".codex", "config.toml"),
      '[mcp_servers.codex-default]\ncommand = "echo"\n',
    );
    yield* fs.makeDirectory(path.join(home, ".codex-t3-native"));
    yield* fs.writeFileString(
      path.join(home, ".codex-t3-native", "config.toml"),
      '[mcp_servers.codex-native]\ncommand = "echo"\n',
    );
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers.list.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {}),
    );
    assert.deepStrictEqual(servers.map(({ name }) => name).toSorted(), [
      "codex-native",
      "server-b",
    ]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      AgentMcpServers.layer.pipe(
        Layer.provideMerge(
          ServerSettings.ServerSettingsService.layerTest({
            providerInstances: {
              [ProviderInstanceId.make("claudeAgent")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: false,
              },
              [ProviderInstanceId.make("claude_personal")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                config: { homePath: "~/.claude_personal" },
              },
              [ProviderInstanceId.make("codex")]: {
                driver: ProviderDriverKind.make("codex"),
                config: { homePath: "~/.codex-t3-native" },
              },
            },
          }),
        ),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect("reads the profile an fx instance's own FX_HOME names, beside the default one", () =>
  Effect.gen(function* () {
    const file = (name: string) => JSON.stringify({ mcpServers: { [name]: { command: "x" } } });
    const instance = (home: string, folder: string, enabled = true) => ({
      driver: ProviderDriverKind.make("fx"),
      enabled,
      environment: [{ name: "FX_HOME", value: `${home}/${folder}`, sensitive: false }],
    });
    const { servers } = yield* inHome(
      {
        ".fx/mcp.json": file("default"),
        "fx-work/mcp.json": file("work"),
        "fx-off/mcp.json": file("off"),
      },
      () => list,
      (home) => ({
        providerInstances: {
          [ProviderInstanceId.make("fx_work")]: instance(home, "fx-work"),
          [ProviderInstanceId.make("fx_off")]: instance(home, "fx-off", false),
        },
      }),
    );
    assert.deepStrictEqual(
      servers.map(({ name }) => name),
      ["default", "work"],
    );
  }),
);

it.effect("reads CODEX_HOME's config for a shadow home with no home path, as Codex does", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    const codexHome = path.join(home, "data-codex");
    yield* fs.makeDirectory(codexHome);
    yield* fs.writeFileString(
      path.join(codexHome, "config.toml"),
      '[mcp_servers.from-codex-home]\ncommand = "echo"\n',
    );
    yield* fs.makeDirectory(path.join(home, ".codex"));
    yield* fs.writeFileString(
      path.join(home, ".codex", "config.toml"),
      '[mcp_servers.from-default-home]\ncommand = "echo"\n',
    );
    const agentServers = yield* AgentMcpServers.AgentMcpServers;
    const { servers } = yield* agentServers.list.pipe(
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, { CODEX_HOME: codexHome }),
    );
    assert.deepStrictEqual(
      servers.map(({ name }) => name),
      ["from-codex-home"],
    );
  }).pipe(
    Effect.scoped,
    Effect.provide(
      AgentMcpServers.layer.pipe(
        Layer.provideMerge(
          ServerSettings.ServerSettingsService.layerTest({
            providerInstances: {
              [ProviderInstanceId.make("claudeAgent")]: {
                driver: ProviderDriverKind.make("claudeAgent"),
                enabled: false,
              },
              [ProviderInstanceId.make("codex")]: {
                driver: ProviderDriverKind.make("codex"),
                config: { setupMode: "existing", shadowHomePath: "~/.codex-work" },
              },
            },
          }),
        ),
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

const serverNamesWith = (
  settings: (home: string) => Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0],
  files: Record<string, string>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped();
    for (const [file, text] of Object.entries(files)) {
      yield* fs.makeDirectory(path.dirname(path.join(home, file)), { recursive: true });
      yield* fs.writeFileString(path.join(home, file), text);
    }
    const { servers } = yield* AgentMcpServers.AgentMcpServers.pipe(
      Effect.flatMap((agentServers) => agentServers.list),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.provide(
        AgentMcpServers.layer.pipe(
          Layer.provide(ServerSettings.ServerSettingsService.layerTest(settings(home))),
        ),
      ),
    );
    return servers.map(({ name }) => name);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

it.effect("reads an instance turned off machine-wide but enabled for a project", () =>
  Effect.gen(function* () {
    const names = yield* serverNamesWith(
      () => ({
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
          },
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
          },
        },
        projectSettingsOverrides: {
          [ProjectId.make("project-1")]: {
            providerInstances: { [ProviderInstanceId.make("claudeAgent")]: { enabled: true } },
          },
        },
      }),
      { ".claude.json": JSON.stringify({ mcpServers: { "project-only": { command: "echo" } } }) },
    );
    assert.deepStrictEqual(names, ["project-only"]);
  }),
);

it.effect("reads managed Codex's own home, not an instance CODEX_HOME it overrides", () =>
  Effect.gen(function* () {
    const names = yield* serverNamesWith(
      (home) => ({
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            enabled: false,
          },
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            config: { setupMode: "managed" },
            environment: [{ name: "CODEX_HOME", value: `${home}/other`, sensitive: false }],
          },
        },
      }),
      {
        ".codex/config.toml": '[mcp_servers.managed-home]\ncommand = "echo"\n',
        "other/config.toml": '[mcp_servers.other-home]\ncommand = "echo"\n',
      },
    );
    assert.deepStrictEqual(names, ["managed-home"]);
  }),
);

it.effect("expands ~/ in an instance CLAUDE_CONFIG_DIR as Claude's launch does", () =>
  Effect.gen(function* () {
    const names = yield* serverNamesWith(
      () => ({
        providerInstances: {
          [ProviderInstanceId.make("claudeAgent")]: {
            driver: ProviderDriverKind.make("claudeAgent"),
            environment: [
              { name: "CLAUDE_CONFIG_DIR", value: "~/custom-claude", sensitive: false },
            ],
          },
          [ProviderInstanceId.make("codex")]: {
            driver: ProviderDriverKind.make("codex"),
            enabled: false,
          },
        },
      }),
      {
        "custom-claude/.claude.json": JSON.stringify({
          mcpServers: { "custom-home": { command: "echo" } },
        }),
      },
    );
    assert.deepStrictEqual(names, ["custom-home"]);
  }),
);
