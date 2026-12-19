import {
  connectionRoutes,
  type ConnectionRoute,
  type ConnectionTarget,
} from "@t3tools/client-runtime/connection";
import {
  REMOTE_CAPABLE_EDITOR_IDS,
  type DesktopDiscoveredSshHost,
  type EditorId,
  type EnvironmentId,
  type RemoteOpenStatus,
  type RemoteOpenTarget,
  type RemoteOpenUnavailableReason,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { useAtomValue } from "@effect/atom-react";

import { browserClientOs, type BrowserIdentity } from "~/connection/clientMetadata";
import { isDesktopLocalConnectionTarget } from "~/connection/desktopLocal";
import { isLoopbackHostname } from "~/environments/primary/target";
import { useLocalStorage } from "~/hooks/useLocalStorage";
import { desktopSshHostsStateAtom } from "~/state/desktopSshHosts";
import { environmentPresentations } from "~/state/presentation";
import { hostEnvironmentIdAtom } from "~/state/primaryEnvironment";

export interface RemoteOpenHost {
  readonly kind: "ssh-alias" | RemoteOpenTarget["kind"];
  readonly host: string;
  readonly username?: string;
}

export type RemoteOpenState =
  | { readonly mode: "local-exec" }
  | { readonly mode: "remote-links"; readonly host: RemoteOpenHost }
  | {
      readonly mode: "remote-unavailable";
      /** False while the host has not answered its probe: the route is unknown, not absent. */
      readonly confirmed: boolean;
      readonly reasons: ReadonlyArray<RemoteOpenUnavailableReason>;
    };

export type RemoteOpenMode = RemoteOpenState["mode"];

export interface RemoteOpenResolution {
  readonly state: RemoteOpenState;
  readonly isResolved: boolean;
  /** Whether the state came from a saved SSH route, which the user can delete. */
  readonly hasSavedSshRoute?: boolean;
}

const LOCAL_EXEC: RemoteOpenState = { mode: "local-exec" };
const UNRESOLVED_REMOTE_OPEN: RemoteOpenResolution = {
  state: LOCAL_EXEC,
  isResolved: false,
};

function parseHostname(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}

function firstSshTarget(routes: ReadonlyArray<ConnectionRoute>) {
  for (const route of routes) {
    const profile = Option.getOrNull(route.profile);
    if (profile?._tag === "SshConnectionProfile" && profile.target.alias.length > 0) {
      return profile.target;
    }
  }
  return null;
}

export function resolveRemoteOpenState(input: {
  readonly target: ConnectionTarget | null;
  /** The environment's saved routes, preferred route first. */
  readonly routes: ReadonlyArray<ConnectionRoute>;
  readonly remoteOpenTargets: ReadonlyArray<RemoteOpenTarget> | undefined;
  /** Absent from older servers, whose empty target list is taken as final. */
  readonly remoteOpenStatus?: RemoteOpenStatus | undefined;
  /** This computer's `~/.ssh/config` hosts, when the desktop app can read them. */
  readonly sshConfigHosts?: ReadonlyArray<Pick<DesktopDiscoveredSshHost, "alias" | "hostname">>;
  readonly isDesktopRenderer: boolean;
  readonly hostEnvironmentId: string | null;
}): RemoteOpenState {
  const { target } = input;
  if (target === null || target.environmentId === input.hostEnvironmentId) {
    return LOCAL_EXEC;
  }
  if (target._tag === "PrimaryConnectionTarget") {
    // Desktop owns its primary even at a non-loopback WSL2 NAT address.
    if (input.isDesktopRenderer) {
      return LOCAL_EXEC;
    }
    const hostname = parseHostname(target.httpBaseUrl);
    if (hostname !== null && isLoopbackHostname(hostname)) {
      return LOCAL_EXEC;
    }
  } else if (isDesktopLocalConnectionTarget(target)) {
    return LOCAL_EXEC;
  }

  const sshTarget = firstSshTarget(input.routes);
  if (sshTarget !== null) {
    const { alias } = sshTarget;
    const userSeparator = alias.lastIndexOf("@");
    const host = userSeparator === -1 ? alias : alias.slice(userSeparator + 1);
    const username =
      sshTarget.username?.trim() || (userSeparator === -1 ? null : alias.slice(0, userSeparator));
    return {
      mode: "remote-links",
      host: {
        kind: "ssh-alias",
        host,
        ...(username === null ? {} : { username }),
      },
    };
  }
  const advertised = input.remoteOpenTargets ?? [];
  const firstAdvertised = advertised[0];
  if (firstAdvertised !== undefined) {
    // The user's own Host entry carries the IdentityFile and User the editor needs, which a
    // bare advertised name would bypass.
    const alias = matchingSshConfigAlias(advertised, input.sshConfigHosts ?? []);
    return {
      mode: "remote-links",
      host: alias === null ? firstAdvertised : { kind: "ssh-alias", host: alias },
    };
  }
  return {
    mode: "remote-unavailable",
    confirmed: input.remoteOpenStatus?.resolved ?? true,
    reasons: input.remoteOpenStatus?.unavailableReasons ?? [],
  };
}

function matchingSshConfigAlias(
  advertised: ReadonlyArray<RemoteOpenTarget>,
  sshConfigHosts: ReadonlyArray<Pick<DesktopDiscoveredSshHost, "alias" | "hostname">>,
): string | null {
  // Full names only: a bare machine name can be another machine's alias, and taking it
  // would also drop the advertised username.
  for (const { host: name } of advertised) {
    const lower = name.toLowerCase();
    const match = sshConfigHosts.find(
      (host) => host.alias.toLowerCase() === lower || host.hostname.toLowerCase() === lower,
    );
    if (match !== undefined) return match.alias;
  }
  return null;
}

/**
 * A snapshot the host has not probed for (a reconnect's first one, a timed-out `server.getConfig`,
 * any empty one from an older server) says nothing about the route, so it keeps what was known.
 */
export function retainKnownRemoteOpenState(
  previous: RemoteOpenState | null,
  next: RemoteOpenState,
  probed: boolean,
  savedSshRouteRemoved = false,
): RemoteOpenState {
  if (probed || previous === null || next.mode !== "remote-unavailable") return next;
  if (savedSshRouteRemoved && previous.mode === "remote-links") return next;
  if (previous.mode === "remote-links") return previous;
  return previous.mode === "remote-unavailable" && previous.confirmed ? previous : next;
}

function remoteOpenStatesEqual(previous: RemoteOpenState, next: RemoteOpenState): boolean {
  if (previous.mode !== next.mode) return false;
  if (previous.mode === "remote-unavailable" && next.mode === "remote-unavailable") {
    return previous.confirmed === next.confirmed && previous.reasons.join() === next.reasons.join();
  }
  if (previous.mode !== "remote-links" || next.mode !== "remote-links") return true;
  return (
    previous.host.kind === next.host.kind &&
    previous.host.host === next.host.host &&
    previous.host.username === next.host.username
  );
}

function sshConfigHosts(
  result: AsyncResult.AsyncResult<ReadonlyArray<DesktopDiscoveredSshHost>, unknown>,
): ReadonlyArray<DesktopDiscoveredSshHost> {
  return AsyncResult.getOrElse(result, () => []).filter((host) => host.source === "ssh-config");
}

// Config pushes recreate presentations; preserve equal resolutions to avoid re-rendering file links.
const remoteOpenResolutionAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): RemoteOpenResolution => {
    const presentation = get(environmentPresentations.presentationAtom(environmentId));
    const entry = presentation?.entry ?? null;
    if (entry === null) {
      return UNRESOLVED_REMOTE_OPEN;
    }
    const serverConfig = presentation?.serverConfig ?? null;
    const remoteOpenTargets = serverConfig?.remoteOpenTargets;
    const isDesktopRenderer = window.desktopBridge !== undefined;
    const previous = Option.getOrNull(get.self<RemoteOpenResolution>());
    const routes = connectionRoutes(entry);
    const hasSavedSshRoute = firstSshTarget(routes) !== null;
    const next: RemoteOpenResolution = {
      state: retainKnownRemoteOpenState(
        previous?.isResolved === true ? previous.state : null,
        resolveRemoteOpenState({
          target: entry.target,
          routes,
          remoteOpenTargets,
          remoteOpenStatus:
            serverConfig === null
              ? { resolved: false, unavailableReasons: [] }
              : serverConfig.remoteOpenStatus,
          // Read ~/.ssh/config only when an advertised name is about to be used.
          sshConfigHosts:
            isDesktopRenderer && remoteOpenTargets !== undefined && remoteOpenTargets.length > 0
              ? sshConfigHosts(get(desktopSshHostsStateAtom))
              : [],
          isDesktopRenderer,
          hostEnvironmentId: get(hostEnvironmentIdAtom),
        }),
        serverConfig?.remoteOpenStatus?.resolved === true,
        previous?.hasSavedSshRoute === true && !hasSavedSshRoute,
      ),
      isResolved: true,
      hasSavedSshRoute,
    };
    return previous !== null &&
      previous.isResolved &&
      previous.hasSavedSshRoute === next.hasSavedSshRoute &&
      remoteOpenStatesEqual(previous.state, next.state)
      ? previous
      : next;
  }).pipe(Atom.withLabel(`remote-open-resolution:${environmentId}`)),
);

const UNRESOLVED_REMOTE_OPEN_ATOM = Atom.make(UNRESOLVED_REMOTE_OPEN);

export function useRemoteOpenResolution(environmentId: EnvironmentId | null): RemoteOpenResolution {
  return useAtomValue(
    environmentId === null ? UNRESOLVED_REMOTE_OPEN_ATOM : remoteOpenResolutionAtom(environmentId),
  );
}

export function useRemoteOpenState(environmentId: EnvironmentId | null): RemoteOpenState {
  return useRemoteOpenResolution(environmentId).state;
}

const REMOTE_FALLBACK_EDITORS: ReadonlyArray<EditorId> = ["vscode"];

// Phone and tablet browsers have no desktop editor to receive a vscode:// remote link.
export function remoteFallbackEditors(identity: BrowserIdentity): ReadonlyArray<EditorId> {
  const os = browserClientOs(identity);
  return os === "iOS" || os === "Android" ? [] : REMOTE_FALLBACK_EDITORS;
}

// Probed once per page: installed editors rarely change, and the probe spawns processes.
const remoteCapableEditorsAtom = Atom.make((get): ReadonlyArray<EditorId> => {
  const probe = window.desktopBridge?.probeRemoteEditors;
  probe?.().then(
    (ids) => {
      const remoteCapable = ids.filter((id) => REMOTE_CAPABLE_EDITOR_IDS.includes(id));
      if (remoteCapable.length > 0) get.setSelf(remoteCapable);
    },
    () => undefined,
  );
  return remoteFallbackEditors(navigator);
}).pipe(Atom.keepAlive, Atom.withLabel("remote-capable-editors"));

export function useRemoteCapableEditors(): ReadonlyArray<EditorId> {
  return useAtomValue(remoteCapableEditorsAtom);
}

/** Resolves false when the desktop refuses the URL, including unsupported editor schemes. */
export async function openRemoteEditorUrl(url: string): Promise<boolean> {
  const bridge = window.desktopBridge;
  if (bridge !== undefined) {
    try {
      return await bridge.openExternal(url);
    } catch {
      return false;
    }
  }
  window.location.assign(url);
  return true;
}

const REMOTE_OPEN_HINT_KEY = "t3code:remote-open-hint-seen";

export function useRemoteOpenHint(): readonly [seen: boolean, markSeen: () => void] {
  const [seen, setSeen] = useLocalStorage(REMOTE_OPEN_HINT_KEY, false, Schema.Boolean);
  return [seen, () => setSeen(true)] as const;
}
