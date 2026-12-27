import {
  type AgentMcpServer,
  type AgentMcpServerImportInput,
  McpServerName,
  sameMcpServerOrigin,
  type McpServerConfig,
  type McpServerConfigWrite,
  type McpServerOAuth,
  type McpServerTransport,
  type McpServerVariable,
  type ProjectId,
} from "@t3tools/contracts";
import { isWebUrl } from "@t3tools/shared/url";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { type ArgumentRow, commandArgumentsEqual, newArgumentRow } from "./argumentRows.ts";

/** What the form was opened for. With a project, that project's own server. */
export type McpServerFormMode =
  | { readonly kind: "add"; readonly projectId?: ProjectId | undefined }
  | {
      readonly kind: "edit";
      readonly name: string;
      readonly config: McpServerConfig;
      readonly projectId?: ProjectId | undefined;
    }
  | {
      readonly kind: "import";
      /** A free name to suggest for it. */
      readonly name: string;
      readonly server: AgentMcpServer;
      /** Only the environment's list takes a copy. */
      readonly projectId?: undefined;
    };

/** An environment variable or header being edited. */
export interface McpVariableDraft {
  readonly id: number;
  readonly name: string;
  readonly value: string;
  readonly sensitive: boolean;
  /** The name the environment saved its secret value under; the value isn't sent to clients. */
  readonly savedAs?: string;
}

export interface McpServerDraft {
  readonly name: string;
  readonly kind: "stdio" | "http";
  readonly command: string;
  readonly args: ReadonlyArray<ArgumentRow>;
  /** The saved arguments, kept exactly while the rows above say the same. */
  readonly savedArgs?: ReadonlyArray<string>;
  readonly url: string;
  /** The address the saved secrets were entered for. */
  readonly savedUrl?: string;
  readonly variables: ReadonlyArray<McpVariableDraft>;
  /** The saved OAuth client, which the form carries along but doesn't edit. */
  readonly savedOAuth?: McpServerOAuth;
}

let nextVariableId = 0;
export const newVariableDraft = (): McpVariableDraft => ({
  id: nextVariableId++,
  name: "",
  value: "",
  sensitive: true,
});

export function initialDraft(mode: McpServerFormMode): McpServerDraft {
  if (mode.kind === "add") return draftOf("");
  if (mode.kind === "edit") return draftOf(mode.name, mode.config.transport);
  const draft = draftOf(mode.name, mode.server.transport);
  return {
    ...draft,
    // A value written in the agent's config is listed as empty. The environment copies it itself.
    variables: draft.variables.map((variable) =>
      variable.sensitive && variable.value.length === 0
        ? { ...variable, savedAs: variable.name }
        : variable,
    ),
  };
}

export function draftOf(name: string, transport?: McpServerTransport): McpServerDraft {
  const variables = (
    transport === undefined ? [] : transport.type === "stdio" ? transport.env : transport.headers
  ).map((variable) => ({
    id: nextVariableId++,
    name: variable.name,
    value: variable.value,
    sensitive: variable.sensitive,
    ...(variable.valueRedacted === true ? { savedAs: variable.name } : {}),
  }));
  return {
    name,
    kind: transport?.type ?? "stdio",
    command: transport?.type === "stdio" ? transport.command : "",
    args: transport?.type === "stdio" ? transport.args.map((arg) => newArgumentRow(arg)) : [],
    ...(transport?.type === "stdio" ? { savedArgs: transport.args } : {}),
    url: transport?.type === "http" ? transport.url : "",
    ...(transport?.type === "http" ? { savedUrl: transport.url } : {}),
    ...(transport?.type === "http" && transport.oauth !== undefined
      ? { savedOAuth: transport.oauth }
      : {}),
    variables,
  };
}

/** Saved secrets belong to the address they were entered for, so another origin never gets them. */
const keepsSavedSecrets = ({ url, savedUrl }: McpServerDraft) =>
  savedUrl === undefined || sameMcpServerOrigin(savedUrl, url.trim());

/** A saved secret the user hasn't replaced: the server keeps it when it comes back empty. */
export const keepsSavedValue = (draft: McpServerDraft, variable: McpVariableDraft) =>
  variable.savedAs !== undefined && variable.value.length === 0 && keepsSavedSecrets(draft);

export type McpServerDraftProblem =
  | { readonly field: "name"; readonly reason: "invalid" | "taken" }
  | { readonly field: "command" | "url"; readonly reason: "missing" | "invalid" }
  | {
      readonly field: "variable";
      readonly id: number;
      readonly reason: "name" | "duplicate" | "value";
    };

export function draftProblemCopy(problem: McpServerDraftProblem): string {
  switch (problem.field) {
    case "name":
      return problem.reason === "taken"
        ? msg("There is already a server with this name.")
        : msg(
            "Use up to 48 lowercase letters, digits, - and _, starting with a letter. t3-code and t3-code-direct are taken.",
          );
    case "command":
      return msg("Enter the command that starts the server.");
    case "url":
      return problem.reason === "missing"
        ? msg("Enter the server's URL.")
        : msg("Enter an http:// or https:// URL.");
    case "variable":
      return problem.reason === "name"
        ? msg("Give it a name without spaces.")
        : problem.reason === "duplicate"
          ? msg("This name is already used above.")
          : msg("Enter a value, or remove it.");
  }
}

const isServerName = Schema.is(McpServerName);
const VARIABLE_NAME = /^[^\s=:]+$/;
// The server expands `${NAME}`, `${NAME:-default}` and `${env:NAME}` when a session starts.
const ENVIRONMENT_REFERENCE = /\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}/g;

/** Whether `url` is an http(s) URL once expanded. A leading reference can supply the scheme. */
function isHttpUrl(url: string) {
  if (url.search(ENVIRONMENT_REFERENCE) === 0) return true;
  // A port needs digits, but a numeric last host label (`mcp.0`) is parsed as a bad IPv4.
  const filled = url.replace(ENVIRONMENT_REFERENCE, (_, offset: number) =>
    /:\d*$/.test(url.slice(0, offset)) ? "0" : "x",
  );
  return isWebUrl(filled);
}

/** What a new address leaves behind, for the form to say before the save. */
export function secretsLeftBehind(
  draft: McpServerDraft,
): { readonly values: boolean; readonly oauth: boolean } | null {
  if (keepsSavedSecrets(draft) || !isHttpUrl(draft.url.trim())) return null;
  const left = {
    values: draft.variables.some(({ savedAs }) => savedAs !== undefined),
    oauth: draft.savedOAuth !== undefined,
  };
  return left.values || left.oauth ? left : null;
}

/** The first thing stopping a save, if any. `taken` holds the other servers' names. */
export function draftProblem(
  draft: McpServerDraft,
  taken: ReadonlySet<string>,
): McpServerDraftProblem | undefined {
  const name = draft.name.trim();
  if (!isServerName(name)) return { field: "name", reason: "invalid" };
  if (taken.has(name)) return { field: "name", reason: "taken" };
  if (draft.kind === "stdio" && draft.command.trim().length === 0) {
    return { field: "command", reason: "missing" };
  }
  if (draft.kind === "http") {
    const url = draft.url.trim();
    if (url.length === 0) return { field: "url", reason: "missing" };
    if (!isHttpUrl(url)) return { field: "url", reason: "invalid" };
  }
  const seen = new Set<string>();
  for (const variable of draft.variables) {
    const variableName = variable.name.trim();
    if (!VARIABLE_NAME.test(variableName)) {
      return { field: "variable", id: variable.id, reason: "name" };
    }
    const key = draft.kind === "http" ? variableName.toLowerCase() : variableName;
    if (seen.has(key)) return { field: "variable", id: variable.id, reason: "duplicate" };
    seen.add(key);
    if (variable.value.length === 0 && variable.sensitive && !keepsSavedValue(draft, variable)) {
      return { field: "variable", id: variable.id, reason: "value" };
    }
  }
  return undefined;
}

function variableOf(draft: McpServerDraft, variable: McpVariableDraft): McpServerVariable {
  const name = variable.name.trim();
  const { savedAs } = variable;
  if (savedAs === undefined || !keepsSavedValue(draft, variable)) {
    return { name, value: variable.value, sensitive: variable.sensitive };
  }
  return {
    name,
    value: "",
    sensitive: true,
    valueRedacted: true,
    // A renamed variable tells the server where its secret was saved, so the save moves it.
    ...(savedAs === name ? {} : { storedAs: { server: draft.name.trim(), variable: savedAs } }),
  };
}

/** A row left blank isn't an argument, but a saved server can have an empty one. */
function argumentsOf({ args, savedArgs }: McpServerDraft): ReadonlyArray<string> {
  const values = args.map(({ value }) => value);
  return savedArgs !== undefined && commandArgumentsEqual(values, savedArgs)
    ? savedArgs
    : values.filter((value) => value.trim().length > 0);
}

/** The config to save. `previous` is the server being edited: its switch carries over. */
export function draftConfig(
  draft: McpServerDraft,
  previous?: Pick<McpServerConfig, "enabled">,
): McpServerConfigWrite {
  const variables = draft.variables.map((variable) => variableOf(draft, variable));
  const enabled = previous?.enabled ?? true;
  if (draft.kind === "stdio") {
    const command = draft.command.trim();
    return {
      enabled,
      transport: { type: "stdio", command, args: argumentsOf(draft), env: variables },
    };
  }
  const url = draft.url.trim();
  // Left out, the server keeps its OAuth client while the URL is the same, and drops it otherwise.
  const moves = url !== draft.savedUrl && keepsSavedSecrets(draft);
  return {
    enabled,
    transport: {
      type: "http",
      url,
      headers: variables,
      ...(moves && draft.savedOAuth !== undefined ? { oauth: draft.savedOAuth } : {}),
    },
  };
}

/** What to send to copy an agent's server, or undefined when nothing says where it came from. */
export function agentMcpServerImport(
  draft: McpServerDraft,
  server: AgentMcpServer,
): AgentMcpServerImportInput | undefined {
  const source = server.sources[0];
  if (source === undefined) return undefined;
  return {
    from: {
      name: server.name,
      file: source.file,
      ...(source.project === undefined ? {} : { project: source.project }),
    },
    name: McpServerName.make(draft.name.trim()),
    // Off only when every agent that names it has it switched off.
    server: draftConfig(draft, {
      enabled: server.sources.some(({ disabled }) => disabled !== true),
    }),
  };
}
