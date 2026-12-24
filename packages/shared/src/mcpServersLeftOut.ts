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
