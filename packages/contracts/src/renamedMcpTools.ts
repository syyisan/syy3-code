/**
 * This fork's own T3 MCP tools that were renamed, as [name before, name now]. The names before are
 * still in saved prompts, approvals and past threads, and linked environments of older versions
 * call them. Compare tool names only after `currentMcpToolName`.
 */
export const RENAMED_MCP_TOOLS: ReadonlyArray<readonly [before: string, now: string]> = [
  ["t3_usage_read", "syy3_usage_read"],
  ["t3_suggest_replies", "syy3_suggest_replies"],
  ["notify_user", "syy3_notify_user"],
];

const NOW = new Map(RENAMED_MCP_TOOLS);
const BEFORE = new Map(RENAMED_MCP_TOOLS.map(([before, now]) => [now, before]));

/** A bare tool name, without a server prefix, as the server lists it now. */
export const currentMcpToolName = (name: string): string => NOW.get(name) ?? name;

/** The name every version of the server answers to. */
export const compatibleMcpToolName = (name: string): string => BEFORE.get(name) ?? name;

const QUALIFIED = new RegExp(
  `(?<![\\w-])(mcp__t3[-_]code__)(${[...NOW.keys()].join("|")})(?![\\w-])`,
  "g",
);

/** `text` with each `mcp__t3-code__<tool>` in it, as in a saved tool rule, under its name now. */
export const withCurrentMcpToolNames = (text: string): string =>
  text.replace(QUALIFIED, (_, server: string, tool: string) => server + currentMcpToolName(tool));
