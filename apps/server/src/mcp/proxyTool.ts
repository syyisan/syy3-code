import { APP_NAME } from "@t3tools/shared/appIdentity";
import { McpSchema } from "effect/ai";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import { TOOL_CALL } from "./McpToolExposure.ts";

export const proxyTool = new McpSchema.Tool({
  name: TOOL_CALL,
  description: `Invoke any ${APP_NAME} MCP tool by exact name (find schemas with tool_search first).`,
  inputSchema: {
    type: "object",
    properties: {
      name: { type: "string", description: "Exact T3 MCP tool name." },
      arguments: { type: "object", description: "Arguments object for that tool." },
    },
    required: ["name"],
  },
  annotations: {
    readOnlyHint: false,
    openWorldHint: false,
  },
});

const MAX_NAMED_ARGUMENTS = 5;
const MAX_ARGUMENT_NAME_CHARS = 64;

export const unknownArgumentsMessage = (unknown: ReadonlyArray<string>, acceptedText: string) => {
  const named = unknown
    .slice(0, MAX_NAMED_ARGUMENTS)
    .map((key) =>
      JSON.stringify(
        key.length <= MAX_ARGUMENT_NAME_CHARS
          ? key
          : `${graphemePrefix(key, MAX_ARGUMENT_NAME_CHARS)}…`,
      ),
    );
  const more = unknown.length > named.length ? ` and ${unknown.length - named.length} more` : "";
  return `Unknown argument${unknown.length === 1 ? "" : "s"} ${named.join(", ")}${more}. Accepted arguments: ${acceptedText}.`;
};

export function proxyToolArgumentError(input: Readonly<Record<string, unknown>>) {
  const unknown = Object.keys(input).filter(
    (key) => key !== "name" && key !== "arguments" && key !== "toolSummary",
  );
  return unknown.length === 0 ? undefined : unknownArgumentsMessage(unknown, "name, arguments");
}
