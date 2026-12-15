const BEFORE =
  "Claude started without these MCP servers because one of them never finished connecting: ";

/** The notice Claude leaves in a thread; clients read the names back to translate it. */
export const mcpServersLeftOutMessage = (servers: ReadonlyArray<string>): string =>
  `${BEFORE}${servers.join(", ")}`;

export const mcpServersLeftOutNames = (message: string): string | null =>
  message.startsWith(BEFORE) ? message.slice(BEFORE.length) : null;
