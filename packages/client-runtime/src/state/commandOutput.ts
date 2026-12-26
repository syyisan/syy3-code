import type { OrchestrationV2CommandOutputFrame } from "@t3tools/contracts";
import {
  appendTerminalOutput,
  EMPTY_TERMINAL_OUTPUT,
  type TerminalOutputState,
} from "@t3tools/shared/terminalOutput";

/** One command row's output as a client holds it. */
export interface CommandOutputView {
  readonly output: TerminalOutputState;
  readonly savedOutputPath?: string | null | undefined;
  /** False once the command settled and `output` is final. */
  readonly running: boolean;
}

// Older servers used blank rows and a screen clear to separate scrollback from the live screen.
const LEGACY_SCROLLBACK_BOUNDARY = "\n".repeat(63) + "\u001b[2J";

export const EMPTY_COMMAND_OUTPUT: CommandOutputView = {
  output: EMPTY_TERMINAL_OUTPUT,
  running: true,
};

/**
 * Applies one server frame. A `replace` carries the whole bounded tail (the
 * first frame, a viewer that fell behind, or the final output); an `append`
 * is raw terminal text normalized with the same rules the server uses.
 */
export function applyCommandOutputFrame(
  view: CommandOutputView,
  frame: OrchestrationV2CommandOutputFrame,
): CommandOutputView {
  const base = frame.kind === "replace" ? EMPTY_TERMINAL_OUTPUT : view.output;
  const text =
    frame.kind === "replace" && frame.running
      ? frame.text.replace(LEGACY_SCROLLBACK_BOUNDARY, "")
      : frame.text;
  return {
    output: appendTerminalOutput({ ...base, truncated: base.truncated || frame.truncated }, text),
    savedOutputPath: frame.savedOutputPath,
    running: frame.running,
  };
}
