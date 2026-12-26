import { useMessages } from "gt-react";
import { useAtomValue } from "@effect/atom-react";
import {
  ASSET_URL_IDLE_TTL_MS,
  type AssetUrlState as RuntimeAssetUrlState,
  assetUrlStateFromResult,
  blockedAssetUrlState,
  EMPTY_ASSET_URL_ATOM,
  isAssetUrlRefused,
  makeRevisionedAssetUrlFamily,
  resolveAssetUrl,
  retainShownAssetUrl,
  type ShownAssetUrl,
} from "@t3tools/client-runtime/state/assets";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AssetResource, EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { useState } from "react";
import { shallow } from "zustand/shallow";

import { assetEnvironment } from "~/state/assets";
import { filesystemReadAccessAtom, useFilesystemReadAccess } from "~/state/filesystem";
import { environmentPresentations } from "~/state/presentation";
import { environmentSession, usePreparedConnection } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

export { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";

export type AssetUrlState = RuntimeAssetUrlState & { readonly waiting?: boolean };

const revisionedAssetUrl = makeRevisionedAssetUrlFamily(assetEnvironment.createUrl);

/**
 * Pass `revision` for a workspace file whose bytes can change under the same
 * path; each new revision gets a freshly minted URL.
 */
export function useAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision?: string | null,
): AssetUrlState {
  const blocked = blockedAssetUrlState(
    resource,
    useFilesystemReadAccess(environmentId, useMessages()),
  );
  const preparedConnection = usePreparedConnection(environmentId);
  const result = useAtomValue(
    blocked !== null || environmentId === null || resource === null
      ? EMPTY_ASSET_URL_ATOM
      : revision === undefined
        ? assetEnvironment.createUrl({ environmentId, input: { resource } })
        : revisionedAssetUrl({ environmentId, input: { resource }, revision }),
  );
  if (blocked !== null) return blocked;
  return {
    ...assetUrlStateFromResult(
      result,
      preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : null,
    ),
    ...(result.waiting ? { waiting: true } : {}),
  };
}

const NO_CONNECTION_PHASE_ATOM = Atom.make<EnvironmentConnectionPhase | undefined>(undefined);

/**
 * `state` for an image shown in place: once resolved, the URL stays through a dropped
 * connection, so the loaded image stays on screen until the host refuses it.
 */
export function useShownImageAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  state: AssetUrlState,
): AssetUrlState {
  const connectionPhase = useAtomValue(
    environmentId === null || state._tag !== "Failure"
      ? NO_CONNECTION_PHASE_ATOM
      : environmentPresentations.connectionPhaseAtom(environmentId),
  );
  const key = JSON.stringify([environmentId, resource]);
  const [shown, setShown] = useState<ShownAssetUrl | null>(null);
  const next = retainShownAssetUrl(
    shown,
    key,
    state,
    isAssetUrlRefused(state, connectionPhase, state.waiting === true),
  );
  if (next !== shown) setShown(next);
  return state._tag === "Success" ? state : (next?.state ?? state);
}

export function useAssetUrlRefresh(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): () => Promise<string | null> {
  const connection = usePreparedConnection(environmentId);
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const refresh = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  return async () => {
    if (environmentId === null || resource === null || httpBaseUrl === null) return null;
    const result = await refresh({ environmentId, input: { resource } });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    return resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
  };
}

/**
 * The URL an image in a list keeps showing, by the rule of `useShownImageAssetUrlState`. An atom
 * holds it, so a row that scrolls away and back while the connection is down still has it.
 */
const shownAssetUrlAtom = Atom.family((key: string) => {
  const [environmentId, resource] = JSON.parse(key) as readonly [EnvironmentId, AssetResource];
  const shown = Atom.make((get): ShownAssetUrl | null => {
    const blocked = isFileResource(resource)
      ? blockedAssetUrlState(resource, get(filesystemReadAccessAtom(environmentId)))
      : null;
    const result = get(
      blocked === null
        ? assetEnvironment.createUrl({ environmentId, input: { resource } })
        : EMPTY_ASSET_URL_ATOM,
    );
    const connection = get(environmentSession.preparedConnectionValueAtom(environmentId));
    const state =
      blocked ?? assetUrlStateFromResult(result, Option.getOrNull(connection)?.httpBaseUrl ?? null);
    const phase =
      state._tag === "Failure"
        ? get(environmentPresentations.connectionPhaseAtom(environmentId))
        : undefined;
    return retainShownAssetUrl(
      Option.getOrNull(get.self<ShownAssetUrl | null>()),
      key,
      state,
      isAssetUrlRefused(state, phase, result.waiting),
    );
  });
  return Atom.make((get) => get(shown)?.state.url ?? null).pipe(
    Atom.setIdleTTL(ASSET_URL_IDLE_TTL_MS),
  );
});

const shownAssetUrlsAtom = Atom.family((key: string) => {
  const urls = (JSON.parse(key) as ReadonlyArray<string>).map(shownAssetUrlAtom);
  return Atom.make((get) => {
    const next = urls.map((url) => get(url));
    const previous = Option.getOrNull(get.self<ReadonlyArray<string | null>>());
    return previous !== null && shallow(previous, next) ? previous : next;
  });
});

export function useAssetUrls(
  environmentId: EnvironmentId,
  resources: ReadonlyArray<AssetResource>,
): ReadonlyArray<string | null> {
  return useAtomValue(
    shownAssetUrlsAtom(
      JSON.stringify(resources.map((resource) => JSON.stringify([environmentId, resource]))),
    ),
  );
}

function isFileResource(resource: AssetResource): boolean {
  return (
    resource._tag === "workspace-file" ||
    resource._tag === "media-file" ||
    resource._tag === "draft-workspace-file" ||
    (resource._tag === "native-app-icon" && resource.app._tag === "app-path")
  );
}
