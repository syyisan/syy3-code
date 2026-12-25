import { graphemePrefix } from "@t3tools/shared/graphemes";

export function formatDiagnosticsDuration(value: number): string {
  const milliseconds = Math.round(value);
  if (milliseconds < 1_000) return `${milliseconds} ms`;
  return `${(value / 1_000).toFixed(value >= 10_000 ? 1 : 2).replace(/\.0+$/, "")} s`;
}

export function formatProcessName({
  command,
  name,
}: {
  readonly command: string;
  readonly name?: string;
}): string {
  if (name) return name;
  const firstToken = command.trim().split(/\s+/)[0];
  if (!firstToken) return command;
  const normalized = firstToken.replace(/^['"]|['"]$/g, "");
  const segments = normalized.split(/[\\/]/).filter(Boolean);
  return segments.at(-1) ?? normalized;
}

export function formatShortProcessName(process: {
  readonly command: string;
  readonly name?: string;
}): string {
  const name = formatProcessName(process);
  return name.length > 42 ? `${graphemePrefix(name, 39)}...` : name;
}
