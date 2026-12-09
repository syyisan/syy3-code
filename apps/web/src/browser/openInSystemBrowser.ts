import { AuthTerminalOperateScope, type EnvironmentId } from "@t3tools/contracts";
import { isWildcardHost } from "@t3tools/shared/hostClassification";
import { isLoopbackHost } from "@t3tools/shared/preview";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { isElectron } from "~/env";
import { m } from "~/i18n/messages";
import { readLocalApi } from "~/localApi";
import { readEnvironment } from "~/state/environments";
import {
  canForwardPorts,
  forwardedUrl,
  forwardPort,
  readForwardLocality,
  SameMachinePortForwardError,
} from "~/state/portForwards";
import { readEnvironmentScope } from "~/state/session";

import {
  resolveReachableExternalServerUrl,
  tunnelsEnvironmentLoopback,
} from "./browserTargetResolver";

const isSameMachinePortForwardError = Schema.is(SameMachinePortForwardError);

/** The port of an http(s) URL on a loopback or wildcard host; null for any other URL. */
export function loopbackWebPort(url: string): number | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (!isLoopbackHost(parsed.hostname) && !isWildcardHost(parsed.hostname)) return null;
    return Number(parsed.port || (parsed.protocol === "https:" ? 443 : 80));
  } catch {
    return null;
  }
}

/**
 * Opens a URL from an environment's output in the system browser. That browser reaches another
 * machine's loopback only through a desktop forward or the environment's private address, so
 * those URLs open through one or not at all.
 */
export async function openInSystemBrowser(
  url: string,
  environmentId: EnvironmentId | null,
): Promise<void> {
  const api = readLocalApi();
  if (!api) throw new Error(m(msg("Link opening is unavailable.")));
  const port = loopbackWebPort(url);
  if (environmentId === null || port === null) {
    await api.shell.openExternal(url);
    return;
  }
  const unreachable = () =>
    new Error(
      m(
        msg(
          "localhost:{port} runs on another machine, and port forwarding isn't available for it right now.",
          { port },
        ),
      ),
    );
  if (!isElectron) {
    // No forward on the web: use the environment's own private address, or refuse.
    let reachable: string;
    try {
      reachable = resolveReachableExternalServerUrl(environmentId, url);
    } catch {
      throw unreachable();
    }
    await api.shell.openExternal(reachable);
    return;
  }
  const environment = readEnvironment(environmentId);
  if (!tunnelsEnvironmentLoopback(environment?.entry.target)) {
    await api.shell.openExternal(url);
    return;
  }
  const forwardable =
    readEnvironmentScope(environmentId, AuthTerminalOperateScope) &&
    environment?.connection.phase === "connected" &&
    canForwardPorts(environment);
  if (!forwardable) throw unreachable();
  if (readForwardLocality(environmentId) === "local") {
    await api.shell.openExternal(url);
    return;
  }
  // Starting a forward runs the probe; only a confirmed local environment opens directly.
  let forward;
  try {
    forward = await forwardPort(environmentId, port);
  } catch (error) {
    if (isSameMachinePortForwardError(error)) {
      await api.shell.openExternal(url);
      return;
    }
    throw error;
  }
  await api.shell.openExternal(forwardedUrl(forward, url));
}
