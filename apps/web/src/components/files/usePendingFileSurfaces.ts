import type { EnvironmentId } from "@t3tools/contracts";
import { useState } from "react";

import type { FilePendingListener } from "./fileSaveSessions";

const NONE: ReadonlySet<string> = new Set();

const workspaceKey = (environmentId: EnvironmentId, cwd: string) => `${environmentId}\u0000${cwd}`;

/**
 * The file surfaces with unsaved edits in the shown workspace. A save reports the workspace it
 * belongs to, since it can finish after the chat moved to another one.
 */
export function usePendingFileSurfaces(
  environmentId: EnvironmentId | undefined,
  cwd: string | undefined,
): {
  readonly pendingSurfaceIds: ReadonlySet<string>;
  readonly onPendingChange: FilePendingListener;
} {
  const [byWorkspace, setByWorkspace] = useState<ReadonlyMap<string, ReadonlySet<string>>>(
    () => new Map(),
  );
  const onPendingChange: FilePendingListener = (target, pending) => {
    const key = workspaceKey(target.environmentId, target.cwd);
    const surfaceId = `file:${target.relativePath}`;
    setByWorkspace((current) => {
      const surfaces = current.get(key) ?? NONE;
      if (surfaces.has(surfaceId) === pending) return current;
      const next = new Set(surfaces);
      if (pending) next.add(surfaceId);
      else next.delete(surfaceId);
      const nextByWorkspace = new Map(current);
      if (next.size === 0) nextByWorkspace.delete(key);
      else nextByWorkspace.set(key, next);
      return nextByWorkspace;
    });
  };
  return {
    pendingSurfaceIds:
      environmentId === undefined || cwd === undefined
        ? NONE
        : (byWorkspace.get(workspaceKey(environmentId, cwd)) ?? NONE),
    onPendingChange,
  };
}
