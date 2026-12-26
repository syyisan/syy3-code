import {
  createFilesystemEnvironmentAtoms,
  resolveFilesystemReadAccess,
} from "@t3tools/client-runtime/state/filesystem";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { connectionAtomRuntime } from "../connection/runtime";
import { m, type MessageResolver } from "../i18n/messages";
import { environmentPresentations, useEnvironmentConnection } from "./presentation";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "./query";
import { environmentSession } from "./session";

export const filesystemEnvironment = createFilesystemEnvironmentAtoms(connectionAtomRuntime);

/** {@link useFilesystemReadAccess} for atoms. */
export const filesystemReadAccessAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const session = get(environmentSession.sessionStateAtom(environmentId));
    return resolveFilesystemReadAccess(
      {
        isCatalogReady: get(environmentCatalog.catalogValueAtom).isReady,
        connection: get(environmentPresentations.connectionAtom(environmentId)),
        session: AsyncResult.getOrElse(session, () => null),
        sessionError:
          session._tag === "Failure" ? formatEnvironmentQueryError(session.cause) : null,
      },
      m,
    );
  }),
);

export function useFilesystemReadAccess(
  environmentId: EnvironmentId | null,
  resolve: MessageResolver = m,
) {
  const session = useEnvironmentQuery(
    environmentId === null ? null : environmentSession.sessionStateAtom(environmentId),
    resolve,
  );
  const environment = useEnvironmentConnection(environmentId);
  return resolveFilesystemReadAccess(
    {
      isCatalogReady: environment.isReady,
      connection: environment.connection,
      session: session.data,
      sessionError: session.error,
    },
    resolve,
  );
}
