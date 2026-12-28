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
  type ServerSettings,
} from "@t3tools/contracts";
import { MCP_VARIABLE, mcpServerStartsEagerly } from "@t3tools/shared/agentTools";
import { isWebUrl } from "@t3tools/shared/url";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";

import { type ArgumentRow, commandArgumentsEqual, savedArgumentRow } from "./argumentRows.ts";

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
  /** The command an agent's config gives its values to. An edited server keeps them either way. */
  readonly savedCommand?: string;
  readonly variables: ReadonlyArray<McpVariableDraft>;
  /** A client registered with the server's sign-in, for servers that don't register one. */
  readonly oauth: McpOAuthDraft;
  readonly savedOAuth?: McpServerOAuth;
  /** Whether a command server starts with every session instead of on first use. */
  readonly eager: boolean;
  /** `eager` when an edit began; unset for a new server. */
  readonly openedEager?: boolean;
}

export interface McpOAuthDraft {
  /** The user's own client. Off, the environment registers one itself. */
  readonly manual: boolean;
  readonly clientId: string;
  /** Typed here; empty keeps a saved one, which clients never see. */
  readonly clientSecret: string;
  readonly issuer: string;
  readonly tokenEndpoint: string;
}

let nextVariableId = 0;
export const newVariableDraft = (): McpVariableDraft => ({
  id: nextVariableId++,
  name: "",
  value: "",
  sensitive: true,
});

export function initialDraft(
  mode: McpServerFormMode,
  settings: ServerSettings | null,
): McpServerDraft {
  if (mode.kind === "add") return draftOf("");
  if (mode.kind === "edit") {
    const eager = settings !== null && mcpServerStartsEagerly(settings, mode.projectId, mode.name);
    return { ...draftOf(mode.name, mode.config.transport), eager, openedEager: eager };
  }
  const draft = draftOf(mode.name, mode.server.transport);
  return {
    ...draft,
    ...(draft.kind === "stdio" ? { savedCommand: draft.command } : {}),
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
    args: transport?.type === "stdio" ? transport.args.map(savedArgumentRow) : [],
    ...(transport?.type === "stdio" ? { savedArgs: transport.args } : {}),
    url: transport?.type === "http" ? transport.url : "",
    ...(transport?.type === "http" ? { savedUrl: transport.url } : {}),
    ...(transport?.type === "http" && transport.oauth !== undefined
      ? { savedOAuth: transport.oauth }
      : {}),
    oauth: oauthDraftOf(transport?.type === "http" ? transport.oauth : undefined),
    variables,
    eager: false,
  };
}

/** The startup choice to save, or undefined to leave the environment's own. */
export const draftStartup = (draft: McpServerDraft): boolean | undefined =>
  draft.kind === "stdio" && draft.eager !== draft.openedEager ? draft.eager : undefined;

const oauthDraftOf = (oauth: McpServerOAuth | undefined): McpOAuthDraft => ({
  manual: oauth !== undefined,
  clientId: oauth?.clientId ?? "",
  // Empty when the environment holds it.
  clientSecret: oauth?.clientSecret?.value ?? "",
  issuer: oauth?.issuer ?? "",
  tokenEndpoint: oauth?.tokenEndpoint ?? "",
});

/** Saved secrets belong to the address they were entered for, so another origin never gets them. */
const keepsSavedSecrets = (draft: McpServerDraft) => {
  const { command, savedArgs, savedCommand, url, savedUrl } = draft;
  if (savedCommand !== undefined) {
    return (
      command.trim() === savedCommand.trim() &&
      commandArgumentsEqual(argumentsOf(draft), savedArgs ?? [])
    );
  }
  return savedUrl === undefined || sameMcpServerOrigin(savedUrl, url.trim());
};

/** A saved secret the user hasn't replaced: the server keeps it when it comes back empty. */
export const keepsSavedValue = (draft: McpServerDraft, variable: McpVariableDraft) =>
  variable.savedAs !== undefined && variable.value.length === 0 && keepsSavedSecrets(draft);

const hasSavedClientSecret = ({ savedOAuth }: McpServerDraft) =>
  savedOAuth?.clientSecret?.valueRedacted === true;

/** Whether the saved client secret still goes where it was entered for. */
export const keepsSavedClientSecret = (draft: McpServerDraft) =>
  hasSavedClientSecret(draft) &&
  keepsSavedSecrets(draft) &&
  draft.oauth.clientId.trim() === draft.savedOAuth?.clientId &&
  draft.oauth.issuer.trim() === (draft.savedOAuth?.issuer ?? "") &&
  draft.oauth.tokenEndpoint.trim() === (draft.savedOAuth?.tokenEndpoint ?? "");

export type McpServerDraftProblem =
  | { readonly field: "name"; readonly reason: "invalid" | "taken" }
  | { readonly field: "command" | "url"; readonly reason: "missing" | "invalid" }
  | {
      readonly field: "clientId" | "clientSecret" | "issuer" | "tokenEndpoint";
      readonly reason: "missing" | "invalid";
    }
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
    case "clientId":
      return msg("Enter the client ID you registered.");
    case "clientSecret":
      return msg(
        "Enter the client secret again. The saved one belongs to the address it was entered for.",
      );
    case "issuer":
    case "tokenEndpoint":
      return msg("Enter an http:// or https:// URL.");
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

/** Whether `url` is an http(s) URL once expanded. A leading reference can supply the scheme. */
function isHttpUrl(url: string) {
  if (url.search(MCP_VARIABLE) === 0) return true;
  // A port needs digits, but a numeric last host label (`mcp.0`) is parsed as a bad IPv4.
  const filled = url.replace(MCP_VARIABLE, (_match, _name, _default, offset: number) =>
    /:\d*$/.test(url.slice(0, offset)) ? "0" : "x",
  );
  return isWebUrl(filled);
}

/** Whether a new address or command leaves saved secrets behind, for the form to say before the save. */
export const secretsLeftBehind = (draft: McpServerDraft): boolean =>
  !keepsSavedSecrets(draft) &&
  (draft.kind === "stdio" || isHttpUrl(draft.url.trim())) &&
  (draft.variables.some(({ savedAs }) => savedAs !== undefined) ||
    (draft.oauth.manual && hasSavedClientSecret(draft)));

function oauthProblem(draft: McpServerDraft): McpServerDraftProblem | undefined {
  const { oauth } = draft;
  if (!oauth.manual) return undefined;
  if (oauth.clientId.trim().length === 0) return { field: "clientId", reason: "missing" };
  for (const field of ["issuer", "tokenEndpoint"] as const) {
    const value = oauth[field].trim();
    if (value.length > 0 && !isHttpUrl(value)) return { field, reason: "invalid" };
  }
  // The same client still needs its secret; another one may have none.
  return oauth.clientSecret.length === 0 &&
    oauth.clientId.trim() === draft.savedOAuth?.clientId &&
    hasSavedClientSecret(draft) &&
    !keepsSavedClientSecret(draft)
    ? { field: "clientSecret", reason: "missing" }
    : undefined;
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
  return draft.kind === "http" ? oauthProblem(draft) : undefined;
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
    : args.flatMap(({ value, saved }) => (saved || value.trim().length > 0 ? [value] : []));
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
  const oauth = oauthOf(draft);
  return {
    enabled,
    transport: {
      type: "http",
      url,
      headers: variables,
      // Left out, the environment would keep the saved client while the URL is the same.
      ...(oauth !== undefined ? { oauth } : draft.savedOAuth === undefined ? {} : { oauth: null }),
    },
  };
}

/** The registered client, or none: the environment then registers one when the server allows it. */
function oauthOf(draft: McpServerDraft): McpServerOAuth | undefined {
  const { oauth } = draft;
  if (!oauth.manual) return undefined;
  const clientId = oauth.clientId.trim();
  const issuer = oauth.issuer.trim();
  const tokenEndpoint = oauth.tokenEndpoint.trim();
  const clientSecret =
    oauth.clientSecret.length > 0
      ? { value: oauth.clientSecret, sensitive: true }
      : keepsSavedClientSecret(draft)
        ? { value: "", sensitive: true, valueRedacted: true }
        : undefined;
  return {
    clientId,
    ...(issuer.length === 0 ? {} : { issuer }),
    ...(tokenEndpoint.length === 0 ? {} : { tokenEndpoint }),
    ...(clientSecret === undefined ? {} : { clientSecret }),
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
      ...(server.version === undefined ? {} : { version: server.version }),
    },
    name: McpServerName.make(draft.name.trim()),
    // Off only when every agent that names it has it switched off.
    server: draftConfig(draft, {
      enabled: server.sources.some(({ disabled }) => disabled !== true),
    }),
  };
}
