import type { ProviderInstallState, ServerProvider } from "@t3tools/contracts";
import { msg } from "gt-i18n";

const VENDORS: Readonly<Record<string, string>> = {
  antigravity: "Google",
  claudeAgent: "Anthropic",
  codex: "OpenAI",
};

/**
 * Said before an install that runs the vendor's own script, which works outside the app's folder.
 * Null where the server downloads a copy of its own: Codex for a ChatGPT account, and an
 * Antigravity runtime that is already there or goes next to an installed CLI.
 */
export function vendorInstallerNote(
  provider: Pick<ServerProvider, "driver" | "installed" | "runtimePaths">,
  installation: Pick<ProviderInstallState, "canRemove"> | null,
): string | null {
  const vendor = VENDORS[provider.driver];
  return vendor === undefined ||
    provider.installed ||
    // Only a Codex that the server manages names its folders.
    provider.runtimePaths !== undefined ||
    installation?.canRemove === true
    ? null
    : msg("Runs {vendor}'s installer, which may also change your shell profile.", { vendor });
}

/**
 * The same notice for an agent whose status does not show yet if its CLI is there, such as one
 * that is off: Set up turns it on first, and installs only what is missing.
 */
export function possibleVendorInstallerNote(driver: ServerProvider["driver"]): string | null {
  const vendor = VENDORS[driver];
  return vendor === undefined
    ? null
    : msg(
        "If it is not installed, runs {vendor}'s installer, which may also change your shell profile.",
        { vendor },
      );
}
