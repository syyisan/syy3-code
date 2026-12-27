/**
 * Reads agents' own config files, which hold keys: a written value never leaves for a client, a log
 * or an error (parse errors quote the file). Read-only, and nothing here runs or connects to a server.
 */
// @effect-diagnostics nodeBuiltinImport:off -- FileSystem can't open without waiting on a pipe.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import {
  type AgentMcpServer,
  AgentMcpServerImportError,
  type AgentMcpServerImportInput,
  type AgentMcpServers as AgentMcpServerListing,
  type AgentMcpServerSource,
  ClaudeSettings,
  CodexSettings,
  McpServerTransport,
  type McpServerVariable,
  ProviderDriverKind,
  type ProviderInstanceConfigMap,
  resolveProviderInstanceEnabled,
  sameMcpServerOrigin,
  type ServerSettings,
  type ServerSettingsError,
  type UnreadAgentMcpFile,
} from "@t3tools/contracts";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { parse as parseJsonc, type ParseError } from "jsonc-parser";
import { parse as parseToml } from "smol-toml";

import { resolveAntigravityUserHome } from "../provider/Drivers/AntigravitySkills.ts";
import { resolveClaudeHomePath } from "../provider/Drivers/ClaudeHome.ts";
import { resolveCodexHomeLayout } from "../provider/Drivers/CodexHomeLayout.ts";
import { deriveProviderInstanceConfigMap } from "../provider/ProviderInstanceRegistryHydration.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import {
  isPlainReference,
  keyReplacer,
  REFERENCE,
  referencesReadDifferently,
} from "./agentMcpServerKeys.ts";

/** Claude keeps its history in `.claude.json`, which grows to several megabytes. */
export const MAX_CONFIG_BYTES = 16 * 1024 * 1024;

/** One server as one config file states it, keys included: never sent or logged as it is. */
export interface FoundMcpServer {
  readonly name: string;
  /** Written values are `sensitive`; a plain reference or "" isn't. */
  readonly transport?: McpServerTransport;
  readonly unsupported?: "sse";
  readonly dropped: ReadonlyArray<string>;
  readonly referencesToCheck: ReadonlyArray<string>;
  readonly disabled: boolean;
  /** The folder of the one project the server applies to. */
  readonly project?: string;
}

const decodeTransport = Schema.decodeUnknownOption(McpServerTransport);
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const stringOf = (value: unknown) => (typeof value === "string" ? value : undefined);
/** A number or a switch left unquoted reads as its text. */
const textOf = (value: unknown) =>
  typeof value === "number" || typeof value === "boolean" ? String(value) : stringOf(value);

const headerKey = (name: string) => name.toLowerCase();

/** One entry per name, the first winning: a value written out beats one passed through. */
function firstByName<A extends { readonly name: string }>(
  entries: ReadonlyArray<A>,
  key: (name: string) => string = (name) => name,
): ReadonlyArray<A> {
  const seen = new Set<string>();
  return entries.filter((entry) => {
    const name = key(entry.name);
    if (seen.has(name)) return false;
    seen.add(name);
    return true;
  });
}

/** A config entry being read, noting what a copy would leave out. */
function entryReader(entry: Record<string, unknown>, known: ReadonlySet<string>) {
  // A name only: anything else could be a value in the wrong place.
  const dropped = new Set(
    Object.keys(entry).filter((key) => !known.has(key) && /^[\w-]{1,48}$/.test(key)),
  );
  return {
    dropped,
    args: () => {
      if (entry.args === undefined) return [];
      const args = (Array.isArray(entry.args) ? entry.args : [undefined]).map(textOf);
      if (args.includes(undefined)) dropped.add("args");
      return args.filter((arg) => arg !== undefined);
    },
    /** A blank name would fail the whole server's decode, so it is skipped. */
    variables: (field: string): ReadonlyArray<McpServerVariable> => {
      const values = entry[field];
      if (values === undefined) return [];
      if (!isRecord(values)) dropped.add(field);
      return Object.entries(isRecord(values) ? values : {}).flatMap(([rawName, written]) => {
        const name = rawName.trim();
        const value = textOf(written);
        if (value === undefined) dropped.add(field);
        if (name === "" || value === undefined) return [];
        return [{ name, value, sensitive: value !== "" && !isPlainReference(value) }];
      });
    },
  };
}

const writtenText = (transport: McpServerTransport): ReadonlyArray<string> =>
  transport.type === "stdio"
    ? [transport.command, ...transport.args, ...transport.env.map(({ value }) => value)]
    : [transport.url, ...transport.headers.map(({ value }) => value)];

// The `mcpServers` shape Claude, Cursor, Kiro, Antigravity and fx share.
const JSON_ENTRY_KEYS = new Set([
  "type",
  "command",
  "args",
  "env",
  "url",
  "serverUrl",
  "httpUrl",
  "headers",
  "disabled",
  "enabled",
]);

type FillsReference = (reference: string) => boolean;

function jsonEntry(
  name: string,
  entry: unknown,
  agentFills: FillsReference,
  project?: string,
): FoundMcpServer | undefined {
  if (!isRecord(entry)) return undefined;
  const reader = entryReader(entry, JSON_ENTRY_KEYS);
  const common = {
    name,
    // As in a pasted settings.json entry: `enabled` wins over `disabled` when both are set.
    disabled: "enabled" in entry ? entry.enabled === false : entry.disabled === true,
    ...(project === undefined ? {} : { project }),
  };
  const command = stringOf(entry.command);
  const url = stringOf(entry.url) ?? stringOf(entry.serverUrl) ?? stringOf(entry.httpUrl);
  if (command === undefined && url === undefined) return undefined;
  if (command === undefined && entry.type === "sse") {
    return { ...common, unsupported: "sse", dropped: [], referencesToCheck: [] };
  }
  // Claude's WebSocket servers aren't HTTP ones, and there is no transport for them here.
  if (command === undefined && entry.type === "ws") return undefined;
  const transport = Option.getOrUndefined(
    decodeTransport(
      command !== undefined
        ? { type: "stdio", command, args: reader.args(), env: firstByName(reader.variables("env")) }
        : { type: "http", url, headers: firstByName(reader.variables("headers"), headerKey) },
    ),
  );
  if (transport === undefined) return undefined;
  return {
    ...common,
    transport,
    dropped: [...reader.dropped],
    referencesToCheck: referencesReadDifferently(writtenText(transport), agentFills),
  };
}

function jsonServers(
  servers: unknown,
  agentFills: FillsReference,
  project?: string,
): ReadonlyArray<FoundMcpServer> {
  if (!isRecord(servers)) return [];
  return Object.entries(servers).flatMap(
    ([name, entry]) => jsonEntry(name, entry, agentFills, project) ?? [],
  );
}

/** JSON with comments, as Cursor allows. Half a broken file would pass for the whole, so it throws. */
function parseJsonFile(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    const errors: Array<ParseError> = [];
    const value: unknown = parseJsonc(text, errors, { allowTrailingComma: true });
    if (errors.length > 0) throw new Error("not JSON");
    return value;
  }
}

/** A file with a top-level `mcpServers`. */
const parseMcpServersJson = (agentFills: FillsReference) => (text: string) => {
  const file = parseJsonFile(text);
  return isRecord(file) ? jsonServers(file.mcpServers, agentFills) : [];
};

const claudeFills: FillsReference = (reference) =>
  REFERENCE.test(reference) && !reference.startsWith("${env:");
const CURSOR_VARIABLES =
  /^\$\{(?:workspaceFolder|workspaceFolderBasename|userHome|pathSeparator)\}$/;
// Cursor's own variables look like environment ones to syy3code, so they count as read differently.
const cursorFills: FillsReference = (reference) =>
  reference === "${/}" || (REFERENCE.test(reference) && !CURSOR_VARIABLES.test(reference));
const kiroFills: FillsReference = (reference) =>
  REFERENCE.test(reference) && !reference.includes(":-");
/** Codex passes values as written; Antigravity and fx document no references. */
const fillsNone: FillsReference = () => false;

/** Claude's `.claude.json`: user servers, then each project's own. */
export function parseClaudeJson(text: string): ReadonlyArray<FoundMcpServer> {
  const file = parseJsonFile(text);
  if (!isRecord(file)) return [];
  const projects = isRecord(file.projects) ? Object.entries(file.projects) : [];
  return [
    ...jsonServers(file.mcpServers, claudeFills),
    ...projects.flatMap(([folder, project]) =>
      isRecord(project) ? jsonServers(project.mcpServers, claudeFills, folder) : [],
    ),
  ];
}

const CODEX_ENTRY_KEYS = new Set([
  "command",
  "args",
  "env",
  "env_vars",
  "url",
  "bearer_token_env_var",
  "http_headers",
  "env_http_headers",
  "enabled",
]);

/** Codex's `config.toml` `[mcp_servers.<name>]` tables. */
export function parseCodexToml(text: string): ReadonlyArray<FoundMcpServer> {
  const file: unknown = parseToml(text);
  if (!isRecord(file) || !isRecord(file.mcp_servers)) return [];
  return Object.entries(file.mcp_servers).flatMap(([name, entry]) => {
    if (!isRecord(entry)) return [];
    const reader = entryReader(entry, CODEX_ENTRY_KEYS);
    /** `suffix` `:-` is an empty default: Codex skips an unset variable and still starts. */
    const reference = (field: string, variable: string | undefined, suffix = "") => {
      const named = variable?.trim() ?? "";
      if (VARIABLE_NAME.test(named)) return `\${${named}${suffix}}`;
      if (named !== "") reader.dropped.add(field);
      return undefined;
    };
    const command = stringOf(entry.command);
    const url = stringOf(entry.url);
    const written =
      command === undefined ? reader.variables("http_headers") : reader.variables("env");
    let decoded: Option.Option<McpServerTransport>;
    if (command !== undefined) {
      const passedThrough = (Array.isArray(entry.env_vars) ? entry.env_vars : []).flatMap(
        (item) => {
          // Codex also takes `{ name, source }`; the server starts on this host either way.
          const variable = typeof item === "string" ? item : isRecord(item) && stringOf(item.name);
          const value = reference("env_vars", variable || undefined, ":-");
          return value && variable ? [{ name: variable.trim(), value }] : [];
        },
      );
      const env = firstByName([...written, ...passedThrough]);
      decoded = decodeTransport({ type: "stdio", command, args: reader.args(), env });
    } else if (url !== undefined) {
      const bearer = reference("bearer_token_env_var", stringOf(entry.bearer_token_env_var));
      const fromVariables = Object.entries(
        isRecord(entry.env_http_headers) ? entry.env_http_headers : {},
      ).flatMap(([header, variable]) => {
        const headerName = header.trim();
        const value = reference("env_http_headers", stringOf(variable), ":-");
        return headerName && value ? [{ name: headerName, value }] : [];
      });
      const headers = firstByName(
        [
          ...written,
          ...(bearer ? [{ name: "Authorization", value: `Bearer ${bearer}` }] : []),
          ...fromVariables,
        ],
        headerKey,
      );
      decoded = decodeTransport({ type: "http", url, headers });
    } else {
      return [];
    }
    if (Option.isNone(decoded)) return [];
    const transport = decoded.value;
    return [
      {
        name,
        transport,
        disabled: entry.enabled === false,
        dropped: [...reader.dropped],
        referencesToCheck: referencesReadDifferently(
          [
            ...(transport.type === "stdio"
              ? [transport.command, ...transport.args]
              : [transport.url]),
            ...written.map(({ value }) => value),
          ],
          fillsNone,
        ),
      },
    ];
  });
}

/** The server as a client may see it. */
function withoutKeys({
  name,
  transport,
  unsupported,
  referencesToCheck,
}: FoundMcpServer): Omit<AgentMcpServer, "sources" | "dropped"> {
  if (transport === undefined) {
    return { name, valuesToEnter: [], ...(unsupported === undefined ? {} : { unsupported }) };
  }
  const keys = keyReplacer(name);
  const valuesToEnter: Array<string> = [];
  const blank = (variables: ReadonlyArray<McpServerVariable>, label: (name: string) => string) =>
    variables.map((variable) => {
      if (!variable.sensitive) return variable;
      valuesToEnter.push(label(variable.name));
      return { ...variable, value: "" };
    });
  const shown: McpServerTransport =
    transport.type === "stdio"
      ? {
          type: "stdio",
          command: keys.inline(transport.command),
          args: keys.args(transport.args),
          env: blank(transport.env, (variable) => variable),
        }
      : {
          type: "http",
          url: keys.url(transport.url),
          headers: blank(transport.headers, (header) => `${header} header`),
        };
  return {
    name,
    transport: shown,
    valuesToEnter,
    ...(keys.variables.length === 0 ? {} : { keysToSet: keys.variables }),
    ...(referencesToCheck.length === 0 ? {} : { referencesToCheck }),
  };
}

interface ConfigFile {
  readonly agent: string;
  readonly driver: ProviderDriverKind;
  readonly path: string;
  readonly parse: (text: string) => ReadonlyArray<FoundMcpServer>;
}

const decodeClaudeSettings = Schema.decodeUnknownOption(ClaudeSettings);
const decodeCodexSettings = Schema.decodeUnknownOption(CodexSettings);

const configFiles = Effect.fn("AgentMcpServers.configFiles")(function* (
  providerInstances: ProviderInstanceConfigMap,
) {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const hostEnvironment = yield* HostProcess.Environment;
  const enabledInstances = (driver: "claudeAgent" | "codex" | "antigravity" | "fx") =>
    Object.values(providerInstances).filter(
      (instance) => instance.driver === driver && resolveProviderInstanceEnabled(instance),
    );
  const claudeFiles: Array<string> = [];
  for (const instance of enabledInstances("claudeAgent")) {
    const config = decodeClaudeSettings(instance.config ?? {});
    if (Option.isNone(config)) continue;
    // An instance's own environment can move its home, as it does when the agent starts.
    const environment = yield* mergeProviderInstanceEnvironment(
      instance.environment,
      hostEnvironment,
    );
    // Without CLAUDE_CONFIG_DIR, Claude keeps .claude.json in the home folder, not ~/.claude.
    const folder =
      config.value.homePath.trim().length > 0 || environment.CLAUDE_CONFIG_DIR?.trim()
        ? yield* resolveClaudeHomePath(config.value, environment)
        : home;
    claudeFiles.push(path.join(folder, ".claude.json"));
  }
  const codexFiles: Array<string> = [];
  for (const instance of enabledInstances("codex")) {
    const config = decodeCodexSettings(instance.config ?? {});
    if (Option.isNone(config)) continue;
    const environment = yield* mergeProviderInstanceEnvironment(
      instance.environment,
      hostEnvironment,
    );
    const codexHome = environment.CODEX_HOME?.trim();
    // Managed Codex keeps its configured shared home and sets CODEX_HOME itself at launch.
    const settings =
      config.value.setupMode !== "managed" && config.value.homePath.trim().length === 0 && codexHome
        ? { ...config.value, homePath: codexHome }
        : config.value;
    // A shadow home links the shared home's config.toml.
    const layout = yield* resolveCodexHomeLayout(settings);
    codexFiles.push(path.join(layout.sharedHomePath, "config.toml"));
  }
  const platform = yield* HostProcess.Platform;
  const antigravityFiles: Array<string> = [];
  for (const instance of enabledInstances("antigravity")) {
    const environment = yield* mergeProviderInstanceEnvironment(
      instance.environment,
      hostEnvironment,
    );
    // The instance's private home holds a copy of this one, which is where the user writes.
    const gemini = path.join(resolveAntigravityUserHome(platform, environment, home), ".gemini");
    antigravityFiles.push(path.join(gemini, "config", "mcp_config.json"));
  }
  const antigravityHome = path.join(home, ".gemini");
  antigravityFiles.push(
    path.join(antigravityHome, "config", "mcp_config.json"),
    // The Antigravity editor's.
    path.join(antigravityHome, "antigravity", "mcp_config.json"),
  );
  const fxFiles = [
    path.join(hostEnvironment.FX_HOME?.trim() || path.join(home, ".fx"), "mcp.json"),
  ];
  for (const instance of enabledInstances("fx")) {
    const environment = yield* mergeProviderInstanceEnvironment(
      instance.environment,
      hostEnvironment,
    );
    const profile = environment.FX_HOME?.trim();
    if (profile) fxFiles.push(path.join(profile, "mcp.json"));
  }
  const files = (
    agent: string,
    driver: string,
    paths: ReadonlyArray<string>,
    parse: ConfigFile["parse"],
  ): ReadonlyArray<ConfigFile> =>
    [...new Set(paths)].map((file) => ({
      agent,
      driver: ProviderDriverKind.make(driver),
      path: file,
      parse,
    }));
  return [
    ...files("Claude", "claudeAgent", claudeFiles, parseClaudeJson),
    ...files("Codex", "codex", codexFiles, parseCodexToml),
    // CURSOR_CONFIG_DIR moves only Cursor's cli-config.json; it loads MCP servers from here.
    ...files(
      "Cursor",
      "cursor",
      [path.join(home, ".cursor", "mcp.json")],
      parseMcpServersJson(cursorFills),
    ),
    ...files(
      "Kiro",
      "kiro",
      [path.join(home, ".kiro", "settings", "mcp.json")],
      parseMcpServersJson(kiroFills),
    ),
    ...files("Antigravity", "antigravity", antigravityFiles, parseMcpServersJson(fillsNone)),
    ...files("fx", "fx", fxFiles, parseMcpServersJson(fillsNone)),
  ];
});

type ReadText = { readonly text: string } | { readonly unread: UnreadAgentMcpFile["reason"] };

/**
 * A config file's text, empty when there is no such file, or why it wasn't read. What it is and how
 * large come from the opened file, so nothing put in its place meanwhile is read instead. Links are
 * followed: people keep these files in a dotfiles folder.
 */
async function readConfigFile(file: string): Promise<ReadText> {
  // Without O_NONBLOCK, opening a pipe would wait for a writer. Windows has neither.
  const handle = await NodeFSP.open(
    file,
    NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NONBLOCK ?? 0),
  );
  try {
    if (!(await handle.stat()).isFile()) return { unread: "unreadable" };
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    const stream = handle.createReadStream({ end: MAX_CONFIG_BYTES, autoClose: false });
    for await (const chunk of stream as AsyncIterable<Uint8Array>) {
      chunks.push(chunk);
      size += chunk.byteLength;
    }
    if (size > MAX_CONFIG_BYTES) return { unread: "too-large" };
    return {
      text: Buffer.concat(chunks)
        .toString("utf8")
        .replace(/^\uFEFF/, ""),
    };
  } finally {
    await handle.close();
  }
}

const readConfig = (file: string) =>
  Effect.promise(() =>
    readConfigFile(file).catch((error: NodeJS.ErrnoException): ReadText =>
      error.code === "ENOENT" ? { text: "" } : { unread: "unreadable" },
    ),
  );

interface ReadConfig {
  readonly source: Pick<AgentMcpServerSource, "agent" | "driver" | "file">;
  readonly servers: ReadonlyArray<FoundMcpServer>;
  readonly unread?: UnreadAgentMcpFile["reason"];
}

const readConfigs = Effect.fn("AgentMcpServers.readConfigs")(function* (
  providerInstances: ProviderInstanceConfigMap,
) {
  const path = yield* Path.Path;
  const home = path.normalize(yield* HostProcess.HomeDirectory);
  // Claude writes a project's folder with forward slashes on Windows too.
  const tilde = (file: string) => {
    const normal = path.normalize(file);
    return normal === home || normal.startsWith(`${home}${path.sep}`)
      ? `~${normal.slice(home.length).replaceAll(path.sep, "/")}`
      : file;
  };
  const configs: Array<ReadConfig> = [];
  for (const config of yield* configFiles(providerInstances)) {
    const source = { agent: config.agent, driver: config.driver, file: tilde(config.path) };
    const read = yield* readConfig(config.path);
    if ("unread" in read) {
      configs.push({ source, servers: [], unread: read.unread });
      continue;
    }
    // Antigravity writes an empty file before any server exists.
    if (read.text.trim() === "") continue;
    configs.push(
      yield* Effect.try({
        try: () => ({
          source,
          servers: config
            .parse(read.text)
            .map((server) =>
              server.project === undefined ? server : { ...server, project: tilde(server.project) },
            ),
        }),
        catch: () => "invalid" as const,
      }).pipe(Effect.orElseSucceed(() => ({ source, servers: [], unread: "invalid" as const }))),
    );
  }
  return configs;
});

type VersionOf = (server: FoundMcpServer) => string;

/** Whether a saved server holds every value this one has written out. */
function holdsWrittenValues(saved: McpServerTransport, found: FoundMcpServer): boolean {
  const { transport } = found;
  if (transport?.type !== saved.type) return false;
  const [written, own] =
    transport.type === "stdio" || saved.type === "stdio"
      ? [transport.type === "stdio" ? transport.env : [], saved.type === "stdio" ? saved.env : []]
      : [transport.headers, saved.headers];
  const key = saved.type === "stdio" ? (name: string) => name : headerKey;
  return written.every(
    (variable) =>
      !variable.sensitive ||
      own.some(({ name, value }) => key(name) === key(variable.name) && value === variable.value),
  );
}

/** What a client matches a saved server by: variables in any order, header names in any case. */
function shownTransport(server: FoundMcpServer): string {
  const { transport } = withoutKeys(server);
  if (transport === undefined) return "";
  const http = transport.type === "http";
  const variables = (http ? transport.headers : transport.env)
    .map((variable) => ({ ...variable, name: http ? headerKey(variable.name) : variable.name }))
    .toSorted((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
  return JSON.stringify(
    http ? { ...transport, headers: variables } : { ...transport, env: variables },
  );
}

/**
 * Two configs can differ only in a written value, which a client never sees. This says which of
 * them a saved server isn't a copy of, when it is one of the other.
 */
function notSavedAs(
  server: FoundMcpServer,
  listed: ReadonlyArray<FoundMcpServer>,
  saved: ServerSettings["mcpServers"],
): ReadonlyArray<string> {
  const shown = shownTransport(server);
  const alike = listed.filter((other) => other !== server && shownTransport(other) === shown);
  if (alike.length === 0) return [];
  return Object.entries(saved).flatMap(([name, { transport }]) =>
    !holdsWrittenValues(transport, server) &&
    alike.some((other) => holdsWrittenValues(transport, other))
      ? [name]
      : [],
  );
}

function listingOf(
  configs: ReadonlyArray<ReadConfig>,
  versionOf: VersionOf,
  saved: ServerSettings["mcpServers"],
): AgentMcpServerListing {
  const merged = new Map<
    string,
    {
      readonly server: FoundMcpServer;
      readonly sources: Array<AgentMcpServerSource>;
      readonly dropped: Set<string>;
      readonly references: Set<string>;
    }
  >();
  for (const { source, servers } of configs) {
    for (const server of servers) {
      const { name, transport, unsupported, project, disabled } = server;
      // Files name the same server when everything a copy saves matches, written values included:
      // two that differ only there are listed apart, so a copy never takes the wrong one's.
      const key = JSON.stringify([name, unsupported ?? null, transport ?? null]);
      const entry = merged.get(key) ?? {
        server,
        sources: [],
        dropped: new Set(),
        references: new Set(),
      };
      merged.set(key, entry);
      entry.sources.push({
        ...source,
        ...(project === undefined ? {} : { project }),
        ...(disabled ? { disabled } : {}),
      });
      for (const setting of server.dropped) entry.dropped.add(setting);
      for (const reference of server.referencesToCheck) entry.references.add(reference);
    }
  }
  const unread = configs.flatMap(({ source, unread: reason }) =>
    reason === undefined ? [] : [{ ...source, reason }],
  );
  const listed = [...merged.values()].map(({ server }) => server);
  return {
    servers: [...merged.values()].map(({ server, sources, dropped, references }) => {
      const others = notSavedAs(server, listed, saved);
      return {
        ...withoutKeys({ ...server, referencesToCheck: [...references] }),
        dropped: [...dropped],
        sources,
        version: versionOf(server),
        ...(others.length === 0 ? {} : { notSavedAs: others }),
      };
    }),
    ...(unread.length === 0 ? {} : { unread }),
  };
}

/**
 * The server to save, its kept values filled in from the agent's config. Undefined when they can't
 * be: the config doesn't have them for this address, or the client doesn't say which reading of it
 * the user saw.
 */
function filledIn(
  found: FoundMcpServer,
  { transport, enabled }: AgentMcpServerImportInput["server"],
  seen: string | undefined,
) {
  const from = found.transport;
  const own = from && (from.type === "stdio" ? from.env : from.headers);
  // Written values go only where the config sends them: to the same command line, or the same site.
  // Both come from what the client was shown, so they are compared with that.
  const shown = withoutKeys(found).transport;
  const sameAddress =
    transport.type === "stdio"
      ? shown?.type === "stdio" &&
        shown.command.trim() === transport.command.trim() &&
        shown.args.length === transport.args.length &&
        shown.args.every((arg, index) => arg === transport.args[index])
      : shown?.type === "http" && sameMcpServerOrigin(shown.url, transport.url);
  const key = transport.type === "stdio" ? (name: string) => name : headerKey;
  let missing = false;
  const fill = (variables: ReadonlyArray<McpServerVariable>) =>
    variables.map((variable) => {
      if (variable.valueRedacted !== true || variable.value !== "") return variable;
      const name = key(variable.storedAs?.variable ?? variable.name);
      const written = own?.find((entry) => key(entry.name) === name && entry.sensitive);
      if (written === undefined || !sameAddress || seen === undefined) missing = true;
      return { name: variable.name, value: written?.value ?? "", sensitive: true };
    });
  const filled =
    transport.type === "stdio"
      ? { ...transport, env: fill(transport.env) }
      : { ...transport, headers: fill(transport.headers) };
  return missing || from === undefined ? undefined : { enabled, transport: filled };
}

export class AgentMcpServers extends Context.Service<
  AgentMcpServers,
  {
    /**
     * Every server the agents' config files name, without the keys in them. A missing file names
     * none, and one that can't be read is reported without hiding the others.
     */
    readonly list: Effect.Effect<AgentMcpServerListing>;
    /** Adds one to the environment's servers, never over one that is there. */
    readonly importServer: (
      input: AgentMcpServerImportInput,
    ) => Effect.Effect<void, AgentMcpServerImportError | ServerSettingsError>;
  }
>()("t3/mcp/AgentMcpServers") {}

const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const serverSettings = yield* ServerSettingsService.ServerSettingsService;
  // The instances the registry runs, project-enabled ones included. Unreadable settings name no
  // instance, so none of their files is offered.
  const readSettings = serverSettings.getSettings.pipe(Effect.option);
  const configsFor = (settings: Option.Option<ServerSettings>) =>
    readConfigs(
      Option.match(settings, { onNone: () => ({}), onSome: deriveProviderInstanceConfigMap }),
    ).pipe(Effect.provideService(Path.Path, path));

  // Keyed, so what a client gets can't be used to guess the written values it covers.
  const versionKey = NodeCrypto.randomBytes(32);
  const versionOf: VersionOf = ({ name, transport }) =>
    NodeCrypto.createHmac("sha256", versionKey)
      .update(JSON.stringify([name, transport ?? null]))
      .digest("base64url");

  const list = Effect.gen(function* () {
    const settings = yield* readSettings;
    const saved = Option.match(settings, { onNone: () => ({}), onSome: (all) => all.mcpServers });
    return listingOf(yield* configsFor(settings), versionOf, saved);
  });

  const importServer = Effect.fn("AgentMcpServers.importServer")(function* ({
    from,
    name,
    server,
  }: AgentMcpServerImportInput) {
    // Only a file the listing reads can match, so a client can't point this at another.
    const found = (yield* configsFor(yield* readSettings))
      .filter(({ source }) => source.file === from.file)
      .flatMap(({ servers }) => servers)
      .find((entry) => entry.name === from.name && entry.project === from.project);
    const changed =
      found === undefined || (from.version !== undefined && from.version !== versionOf(found));
    const config = changed ? undefined : filledIn(found, server, from.version);
    if (config === undefined) return yield* new AgentMcpServerImportError({ reason: "changed" });
    let taken = false;
    yield* serverSettings.updateSettings(
      { mcpServers: { [name]: config } },
      (current) => !(taken = Object.hasOwn(current.mcpServers, name)),
    );
    if (taken) return yield* new AgentMcpServerImportError({ reason: "name-taken" });
  });

  return AgentMcpServers.of({ list, importServer });
});

export const layer = Layer.effect(AgentMcpServers, make);
