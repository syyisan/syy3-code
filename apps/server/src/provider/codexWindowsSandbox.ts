import type { OrchestrationV2WindowsSandboxSetup } from "@t3tools/contracts";

// Codex reports this as the whole output of a command it never started, so a command that merely
// prints the text does not match.
const SETUP_REFRESH_FAILURE = /^[^\r\n]*\bhelper_unknown_error: setup refresh had errors\s*$/;

export const WINDOWS_SANDBOX_SETUP_TITLE =
  "Codex could not prepare its Windows sandbox, so it can't run commands";

export function isWindowsSandboxSetupFailure(item: {
  readonly status: string;
  readonly exitCode?: number | null | undefined;
  readonly aggregatedOutput?: string | null | undefined;
}): boolean {
  return (
    item.status === "failed" &&
    (item.exitCode == null || item.exitCode === -1) &&
    SETUP_REFRESH_FAILURE.test(item.aggregatedOutput ?? "")
  );
}

/** No command for a drive root, where /R would take every file, or for a path a shell would expand. */
export function windowsSandboxSetup(folder: string): OrchestrationV2WindowsSandboxSetup {
  const path = folder.replace(/[\\/]+$/, "");
  return /^[a-z]:[\\/][^"$`%]+$/i.test(path)
    ? { folder, takeOwnershipCommand: `takeown /F "${path}" /R /SKIPSL` }
    : { folder };
}

/** For clients that don't show their own translated steps. */
export function windowsSandboxSetupMessage(setup: OrchestrationV2WindowsSandboxSetup): string {
  return [
    `${WINDOWS_SANDBOX_SETUP_TITLE}.`,
    `Possible cause: your Windows account does not own ${setup.folder}, or the .git or .agents folder in it. This happens when the folder was created from an administrator terminal.`,
    "To fix it, clone the project into a new folder from a normal (not administrator) terminal and add that folder as a project.",
    ...(setup.takeOwnershipCommand === undefined
      ? []
      : [
          `Or make yourself the owner: open a terminal as administrator with the same Windows account, run the following command, then send your message again.\n${setup.takeOwnershipCommand}`,
        ]),
  ].join("\n\n");
}
