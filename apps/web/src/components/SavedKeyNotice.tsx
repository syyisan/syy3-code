import { useEffect } from "react";

import { type EnvironmentPresentation, usePrimaryEnvironment } from "../state/environments";
import { useConnectionDiagnosis } from "./settings/ConnectionDiagnosisDetails";
import { toastManager } from "./ui/toast";

/** Attempts a restarting host gets before its silence is worth explaining. */
const QUIET_ATTEMPTS = 2;

/**
 * Explains why this page's own server does not connect when the saved encryption key can be the
 * reason. Settings lists only added environments, and a browser with no cached threads has no
 * chat banner either, so without this the page stays empty and says nothing.
 */
export function SavedKeyNotice() {
  const environment = usePrimaryEnvironment();
  return environment === null ? null : <PrimarySavedKeyNotice environment={environment} />;
}

function PrimarySavedKeyNotice({ environment }: { readonly environment: EnvironmentPresentation }) {
  const { diagnosis, state } = useConnectionDiagnosis(environment);
  const settled = state.phase === "blocked" || state.attempt > QUIET_ATTEMPTS;
  const title = settled && diagnosis?.keyHelp ? diagnosis.headline : null;
  const description = diagnosis?.keyHelp ?? null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- toasts live outside React; this one follows the connection
  useEffect(() => {
    if (title === null) return;
    const toastId = toastManager.add({ type: "warning", title, description, timeout: 0 });
    return () => toastManager.close(toastId);
  }, [title, description]);

  return null;
}
