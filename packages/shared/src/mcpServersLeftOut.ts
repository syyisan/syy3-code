import { APP_NAME } from "./appIdentity.ts";

const BEFORE =
  "Claude started without these MCP servers because one of them never finished connecting: ";
const AFTER =
  ". To use them again, fix or turn off the server that can't connect. Then let this thread sit idle for a few minutes with no background work, and send a message.";

/** The notice Claude leaves in a thread; clients read the names back to translate it. */
export const mcpServersLeftOutMessage = (servers: ReadonlyArray<string>): string =>
  `${BEFORE}${servers.join(", ")}${AFTER}`;

export const mcpServersLeftOutNames = (message: string): string | null =>
  message.startsWith(BEFORE) && message.endsWith(AFTER)
    ? message.slice(BEFORE.length, -AFTER.length)
    : null;

const UNSET_BEFORE =
  "The agent started without these MCP servers because an environment variable they name isn't set: ";
const UNSET_AFTER = `. Set the variable in your shell profile, or in the environment ${APP_NAME} runs in and restart ${APP_NAME}. Then choose Restart agent session in the command palette and send a message.`;

/** The notice for servers left out over an unset variable, each as `server (VARIABLE)`. */
export const mcpVariablesUnsetMessage = (servers: ReadonlyArray<string>): string =>
  `${UNSET_BEFORE}${servers.join(", ")}${UNSET_AFTER}`;

export const mcpVariablesUnsetNames = (message: string): string | null =>
  message.startsWith(UNSET_BEFORE) && message.endsWith(UNSET_AFTER)
    ? message.slice(UNSET_BEFORE.length, -UNSET_AFTER.length)
    : null;
