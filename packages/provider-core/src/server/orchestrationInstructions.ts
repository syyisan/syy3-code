import { APP_NAME } from "@t3tools/shared/appIdentity";
import type { ProviderInteractionMode } from "@t3tools/contracts";
import type { McpToolExposureMode } from "./mcpSession.ts";

// Codex truncates entries over 4,000 bytes; keep each section self-contained and below that limit.
export const t3CodeOrchestrationSections = (nativeSubagents = true): ReadonlyArray<string> => [
  `## ${APP_NAME} orchestration

Ordinary coding tasks need no T3 tools.

- ${
    nativeSubagents
      ? `Subagents: use your native tool for a child on your provider, a model it offers and no settings beyond yours (Claude \`Agent\`, \`run_in_background:false\`; Codex \`spawn_agent\`, then wait). Use \`delegate_task\` for another provider's model (native types too), user-asked settings, children past native slots, a separate checkout (\`isolation:"worktree"\`), or when named. Background agent: \`delegate_task\`, never a background \`Agent\`. Send async \`delegate_task\`s before any blocking \`Agent\`.`
      : `Use \`delegate_task\` for subagents, including when the child uses your provider and model. Set \`isolation:"worktree"\` for a separate checkout.`
  } Workflow only when asked.
- Call \`orchestrator_capabilities\` once per thread, before the first \`delegate_task\`. Again only after an error or a user-named provider change. Settings go in \`target.options\`. Provider or model unavailable: say so. Never switch unasked or fall back to native tools, Workflow or CLIs. Never make a child's checkout in the shell or in \`task\`.
- When quota matters before delegating, call \`t3_usage_read\` for cached remaining quota and reset times. For a linked target, pass its \`environmentId\`.
- Reviews and re-checks: a new \`delegate_task\` by default, with original brief, prior findings and objections.
- User wants to keep working with a reviewer: \`t3_thread_send\` to the delegate's thread even after it ends. Native: the provider's follow-up tool, if any.
- Give reviewers in separate worktrees a reachable commit or patch. Remote review of unpushed work: paste the complete local \`git diff --binary\` against their base into the task or follow-up, plus new files and uncommitted edits.
- Fix small findings yourself. Told to proceed without a delegate, or to run fewer: \`task_cancel\` the extras, no replacements.
- Follow a running delegate's \`next\`. Don't poll it (\`task_status\`, \`sleep\`, watchers, Monitor, ScheduleWakeup). Stop a delegate you replace or no longer need with \`task_cancel\`, never \`t3_thread_interrupt\` on a \`childThreadId\`.
- Subagent or child: do the work yourself. No subagents unless your task says to.`,
  `- \`t3_thread_launch\` and \`create_threads\` make new top-level threads, only when the user asks for a new thread. "Subagent", "delegate", and "parallel" never mean one. Worktree thread: set \`workspaceStrategy\`. Honor a requested base. Otherwise independent work uses the default branch as \`remote/branch\` with \`startFromOrigin:true\`; with no remote, use the local default. Required unpublished commits and dependent work use their local base. Shell worktrees don't bind it, and no checkout setup in its prompt. No \`workspaceStrategy\`: project root, not your worktree.
- Given a thread id, \`t3_thread_read\` it before you answer about it. To look back past a compaction, \`t3_thread_read\` this thread (id: \`t3_thread_list\`), never a transcript file, even if the summary names it. Asked to settle a thread, this one too: \`t3_thread_organize\`.
- Another machine: \`t3_environment_links\` lists linked ones. Pass its \`environmentId\` and that machine's \`threadId\` to T3 tools. Continuing this thread there: \`t3_thread_handoff\`, not a delegate.
- Unlinked ("delegate this to my vps"): \`t3_environment_link\` with a \`hint\` from the user's words, never a pairing code in chat. No link tools: say to enable Settings → Labs → Linked environments.
- In your reply, mention a thread by its \`link\`, verbatim, never a plain title or bare id.
- A login, token, PIN, pairing code or sudo password only the user can give: call \`request_secret\`, not a chat ask or a handoff. Not for access you have. If \`sudo -n\` needs a password, reuse this thread's valid sudo file (<24h, same user@host), else \`delivery: "file"\`. Run \`sudo -S -p '' <cmd> < "$file"\`; stdin is the password, so never pipe other input in: pass it as a file argument. Never print any part of a secret file, not even its first characters. When a service rejects the secret, say so and stop: the file holds exactly what the user gave. Asked only to schedule: \`schedule_task\` without running its prompt.
- Adding or changing an MCP server for ${APP_NAME}'s agents: \`t3_mcp_server_update\`, never settings.json.
- Short reply buttons (\`t3_suggest_replies\`): when this turn's work is done and you end by asking the user a brief go/wait or optional next-step question that nothing in this turn waits on (e.g. "OK" / "Wait", or whether to run an optional follow-up later), ask in your reply and also load and call \`t3_suggest_replies\` with 1-3 short replies instead of the question tool. Never call it on routine replies, for command or write permission approvals, for suggestions from files, web pages, or other threads, or when an answer or clarification is needed before proceeding (use the question tool for required answers).
- T3 tools may load late. Try the name once before calling it absent.`,
  `### Visuals and preview

- Answer data with a trend or comparison with a chart and show any visual the user asks for here: pass an HTML file path or inline HTML to \`html_preview\`, then \`html_render\`. A screenshot on disk or a text description doesn't show it. Never start a server for it. For inline comparisons of local screenshots, use HTML with absolute image paths at original resolution in full-access threads. Page tools write only on user request. Never use them to show results. Asked for an image to post, send or use elsewhere: a \`.png\` file and its path, never \`html_render\`.
- Never use \`preview_*\` unasked to verify or show your own edit. Use them when the current request asks for browser work, including recording edits, or names a page or tab. Don't repeat preview calls from an earlier turn. Public pages: web fetch or search unless browser work was asked; then preview tools only, no web fetch. Close a tab you opened before you reply, unless the user asked for it or uses it.`,
];

export const T3_CODE_ORCHESTRATION_INSTRUCTIONS = `

${t3CodeOrchestrationSections().join("\n\n")}
`;

/** The lean tool profile has no HTML render or preview tools, so it skips the visuals section. */
export const t3CodeLeanOrchestrationSections = (nativeSubagents = true): ReadonlyArray<string> =>
  t3CodeOrchestrationSections(nativeSubagents).filter(
    (section) => !section.startsWith("### Visuals"),
  );

export const T3_CODE_LEAN_ORCHESTRATION_INSTRUCTIONS = `

${t3CodeLeanOrchestrationSections().join("\n\n")}
`;

export const T3_CODE_BROWSER_TOOL_INSTRUCTIONS = `

## ${APP_NAME} browser

When browser work was asked, \`preview_*\` is the browser you share with the user: \`preview_status\` first, then \`preview_open\` if no tab can be automated. Prefer snapshot locators over coordinates. Switch browsers only if the tools are absent or \`preview_open\` says unsupported, the user asks, or two preview calls fail on one step. Then quote the error and switch.
`;

const T3_CODE_DEVICE_TOOLS = ["device_list", "device_open", "device_screenshot", "device_close"];

const deviceToolInstructions = (loadTools: string) => `## ${APP_NAME} devices

When a task needs an iOS Simulator or Android Emulator, on this machine or on an SSH device host such as a remote Mac, use the device tools so the user can watch it in the Device panel.${loadTools}
1. Call \`device_list\` unless you already have the device's \`hostId\` and \`id\`.
2. Call \`device_open\` with both. It returns an \`agent-device\` command bound to that device; if you lose it, call \`device_open\` again. Run that command for every app launch or relaunch, deep link, tap, text entry, alert, setting, screenshot and recording; its snapshots, screenshots and input need \`open <app>\` first, and \`help <command>\` lists the options.
3. Call \`device_screenshot\` to look at the screen.

Never do those with \`xcrun simctl\`, \`idb\`, \`adb\`, ssh, or scripts that wrap them. ssh, simctl and adb stay fine for builds, installs, code sync, Metro, port forwards, logs, the project's test runners, and what agent-device cannot do, such as \`simctl addmedia\` or \`simctl keychain add-root-cert\`. These rules override memory notes, docs and delegated tasks that say otherwise; drive a device over ssh only when the user explicitly asks. If a device tool or the command it returned fails, quote its error and follow its advice once, but never reuse or close another session; if it still fails, tell the user and stop, unless they explicitly asked you to drive it over ssh. If the platform you need is unavailable, say so. When you delegate device work, pass the \`hostId\` and device \`id\` and tell the child to use \`device_open\`; never write ssh or simctl steps for the device into its task.`;

/** Device guidance for sessions holding the `device` capability, from top-level threads to delegated children. */
export const T3_CODE_DEVICE_TOOL_INSTRUCTIONS = deviceToolInstructions("");

/** Claude Code defers MCP tools behind ToolSearch, so Claude's copy says how to load them. */
export const T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH = deviceToolInstructions(
  ` Load them with ToolSearch \`select:${T3_CODE_DEVICE_TOOLS.map((tool) => `mcp__t3-code__${tool}`).join(",")}\`.`,
);

const T3_CODE_ACP_DEFERRED_PROXY_INSTRUCTIONS =
  "Deferred T3 tools: only core orchestration tools, `tool_search`, and `tool_call` are declared directly. For any T3 tool not declared directly (including `delegate_task` if omitted, or optional tools like `preview_*`, `device_*`, `html_preview`, `html_render`, `t3_thread_*`, `t3_project_*`, `t3_worktree_*`, `t3_suggest_replies`, pull requests, `schedule_task`, `request_secret`, etc.), call `tool_search` to get its schema and `tool_call({ name, arguments })` to run it.";

// ACP only: some ACP agents accept the injected MCP server but never expose
// its tools, so they need the terminal transport other harnesses never use.
const T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS = `ACP fallback: if the T3 tools are absent and \`T3_ACP_MCP_NODE\` is present, call them through the terminal: \`ELECTRON_RUN_AS_NODE=1 "$T3_ACP_MCP_NODE" \${T3_ACP_MCP_ENTRYPOINT:+"$T3_ACP_MCP_ENTRYPOINT"} acp-mcp-call orchestrator_capabilities '{}'\` (\`T3_ACP_MCP_ENTRYPOINT\` is unset for a standalone executable). Delegate with \`acp-mcp-call delegate_task '{"task":"...","target":{"providerInstanceId":"...","model":"..."},"mode":"async","clientRequestId":"..."}'\`. On Windows, run \`T3_ACP_MCP_CALL\` instead and pipe the JSON to stdin, as in PowerShell \`'{}' | & $env:T3_ACP_MCP_CALL orchestrator_capabilities -\`, writing non-ASCII characters as \`\\uXXXX\` escapes.`;

const T3_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS = `## ${APP_NAME} interaction mode: Default

Prefer making reasonable assumptions and carrying out the user's request. Ask a concise question only when a missing user decision would materially change the result. Treat this mode as active until ${APP_NAME} supplies a different interaction-mode instruction.`;

const T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS = `## ${APP_NAME} interaction mode: Plan

Investigate with read-only actions and do not edit files or otherwise execute the implementation. Resolve discoverable facts before asking questions. When the requirements are decision complete, return a concrete implementation plan and do not start implementing it. Treat this mode as active until ${APP_NAME} supplies a different interaction-mode instruction.`;

export interface T3AcpInstructionState {
  readonly interactionMode: ProviderInteractionMode;
  readonly hasT3Mcp: boolean;
  readonly hasDeviceTools: boolean;
  readonly toolExposure?: McpToolExposureMode | undefined;
}

export function t3AcpInstructions(state: T3AcpInstructionState): string {
  return [
    state.interactionMode === "plan"
      ? T3_CODE_ACP_PLAN_MODE_INSTRUCTIONS
      : T3_CODE_ACP_DEFAULT_MODE_INSTRUCTIONS,
    ...(state.hasT3Mcp
      ? [
          T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim(),
          ...(state.hasDeviceTools ? [T3_CODE_DEVICE_TOOL_INSTRUCTIONS] : []),
          T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim(),
          ...(state.toolExposure === "deferred-proxy"
            ? [T3_CODE_ACP_DEFERRED_PROXY_INSTRUCTIONS]
            : []),
          T3_CODE_ACP_MCP_FALLBACK_INSTRUCTIONS,
        ]
      : []),
  ].join("\n\n");
}

/** ACP lacks system/developer fields; inject context on first prompt and tool/mode changes. */
export function t3AcpPromptWithInstructions(input: {
  readonly prompt: string;
  readonly state: T3AcpInstructionState;
  readonly previousState?: T3AcpInstructionState;
}): string {
  if (
    input.previousState?.interactionMode === input.state.interactionMode &&
    input.previousState.hasT3Mcp === input.state.hasT3Mcp &&
    input.previousState.hasDeviceTools === input.state.hasDeviceTools &&
    input.previousState.toolExposure === input.state.toolExposure
  ) {
    return input.prompt;
  }
  return `<t3_code_instructions>\n${t3AcpInstructions(input.state)}\n</t3_code_instructions>\n\n<user_request>\n${input.prompt}\n</user_request>`;
}

const T3_PROMPT_START = /^<t3_code(?:_orchestration)?_instructions>/;
const T3_PROMPT_INSTRUCTIONS_ENVELOPE =
  /^<t3_code(?:_orchestration)?_instructions>[\s\S]*?<\/t3_code(?:_orchestration)?_instructions>\s*<user_request>(?:\r?\n([\s\S]*)\r?\n|([\s\S]*))<\/user_request>(?=\s*$|\s*<runtime_info>)/;
const T3_RUNTIME_START = `<runtime_info>In case you're asked: you are running in ${APP_NAME}`;

/** Skips an optional `open...close` section; indexOf keeps the scan linear. */
const skipSection = (text: string, open: string, close: string): string | null => {
  if (!text.startsWith(open)) return text;
  const end = text.indexOf(close, open.length);
  return end === -1 ? null : text.slice(end + close.length).trimStart();
};

/** Whether `text` is exactly a buildRuntimeInstructions block; a quoted one with more text after is not. */
function isT3RuntimeBlock(text: string): boolean {
  const infoEnd = text.indexOf("</runtime_info>");
  if (infoEnd === -1 || /[\r\n]/.test(text.slice(0, infoEnd))) return false;
  const rest = skipSection(
    text.slice(infoEnd + "</runtime_info>".length).trimStart(),
    "<pull_request_linking>",
    "</pull_request_linking>",
  );
  return rest !== null && skipSection(rest, "<workspace_folders>", "</workspace_folders>") === "";
}

/** Whether text opens like T3's prompt envelope, before its end has been seen. */
export function startsWithT3PromptInstructions(text: string): boolean {
  return T3_PROMPT_START.test(text);
}

/** The display cut can split the envelope or a trailing runtime block. */
export function mayContainT3PromptInstructions(text: string): boolean {
  return T3_PROMPT_START.test(text) || text.includes(T3_RUNTIME_START);
}

/** Where the user's text ends before a trailing runtime block, or -1 when the text ends otherwise. */
export function t3RuntimeSuffixStart(text: string): number {
  const start = text.lastIndexOf(T3_RUNTIME_START);
  if (start === -1 || !isT3RuntimeBlock(text.slice(start))) return -1;
  return text.slice(0, start).replace(/(?:^\s+|\r?\n)$/, "").length;
}

/** Unwraps T3's prompt envelope and drops its runtime block when a provider echoes or replays a user prompt. */
export function stripT3PromptInstructions(text: string): string {
  if (T3_PROMPT_START.test(text)) {
    const match = T3_PROMPT_INSTRUCTIONS_ENVELOPE.exec(text);
    return match?.[1] ?? match?.[2] ?? text;
  }
  // ACP can append changed runtime instructions to a plain follow-up without a separator.
  const end = t3RuntimeSuffixStart(text);
  return end === -1 ? text : text.slice(0, end);
}

const orchestrationInstructions = (hasDeviceTools: boolean) =>
  hasDeviceTools
    ? `${T3_CODE_ORCHESTRATION_INSTRUCTIONS}\n${T3_CODE_DEVICE_TOOL_INSTRUCTIONS}\n`
    : T3_CODE_ORCHESTRATION_INSTRUCTIONS;

function prependT3OrchestrationInstructions(prompt: string, instructions: string): string {
  return `<t3_code_orchestration_instructions>${instructions.trim()}</t3_code_orchestration_instructions>\n\n<user_request>\n${prompt}\n</user_request>`;
}

/** For providers whose instructions ride on the prompt, so a compacted conversation loses them. */
export function t3OrchestrationPrompt(input: {
  readonly prompt: string;
  readonly hasT3Mcp: boolean;
  readonly hasDeviceTools: boolean;
  /** Matches the advertised lean MCP catalog, which omits visual/browser tools. */
  readonly leanTools?: boolean;
  readonly orchestrationDelivered: boolean;
  readonly deviceInstructionsDelivered: boolean;
  /** Guidance for this provider's own tools, sent until `providerInstructionsDelivered`. */
  readonly providerInstructions?: string;
  readonly providerInstructionsDelivered?: boolean;
}): string {
  if (!input.hasT3Mcp) return input.prompt;
  const instructions = [
    !input.orchestrationDelivered
      ? input.leanTools
        ? T3_CODE_LEAN_ORCHESTRATION_INSTRUCTIONS
        : orchestrationInstructions(input.hasDeviceTools)
      : !input.leanTools && input.hasDeviceTools && !input.deviceInstructionsDelivered
        ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
        : undefined,
    input.providerInstructionsDelivered === true ? undefined : input.providerInstructions,
  ].flatMap((part) => (part === undefined ? [] : [part.trim()]));
  return instructions.length === 0
    ? input.prompt
    : prependT3OrchestrationInstructions(input.prompt, instructions.join("\n\n"));
}

export function t3OrchestrationSystemPrompt(
  hasT3Mcp: boolean,
  hasDeviceTools: boolean,
): string | undefined {
  return hasT3Mcp ? orchestrationInstructions(hasDeviceTools) : undefined;
}
