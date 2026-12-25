import {
  PRIMARY_LOCAL_ENVIRONMENT_ID,
  type DesktopBridge,
  type DesktopEnvironmentBootstrap,
} from "@t3tools/contracts";

export {
  desktopLocalBackendId,
  desktopLocalConnectionId,
  isDesktopLocalConnectionTarget,
} from "@t3tools/client-runtime/connection";

export type DesktopBootstrapsRead =
  | {
      readonly _tag: "Success";
      readonly primary: DesktopEnvironmentBootstrap | null;
      readonly secondaries: ReadonlyArray<DesktopEnvironmentBootstrap>;
    }
  | {
      readonly _tag: "Failure";
      readonly cause: unknown;
    };

/** Empty reads clear the snapshot; failed reads retain platform registrations. */
export function createDesktopBootstrapsReader(
  resolveBridge: () => Pick<DesktopBridge, "getLocalEnvironmentBootstraps"> | undefined,
) {
  let snapshot: ReadonlyArray<DesktopEnvironmentBootstrap> = [];

  const readResult = (): DesktopBootstrapsRead => {
    try {
      const bridge = resolveBridge();
      const bootstraps = bridge === undefined ? [] : bridge.getLocalEnvironmentBootstraps();
      const primary = bootstraps.find((entry) => entry.id === PRIMARY_LOCAL_ENVIRONMENT_ID) ?? null;
      const next = bootstraps.filter((entry) => entry.id !== PRIMARY_LOCAL_ENVIRONMENT_ID);
      if (
        next.length !== snapshot.length ||
        next.some((entry, index) => {
          const previous = snapshot[index];
          return (
            previous === undefined ||
            entry.id !== previous.id ||
            entry.label !== previous.label ||
            entry.runningDistro !== previous.runningDistro ||
            entry.httpBaseUrl !== previous.httpBaseUrl ||
            entry.wsBaseUrl !== previous.wsBaseUrl ||
            entry.bootstrapToken !== previous.bootstrapToken
          );
        })
      ) {
        snapshot = next;
      }
      return { _tag: "Success", primary, secondaries: snapshot };
    } catch (cause) {
      return { _tag: "Failure", cause };
    }
  };

  return {
    readResult,
    readSecondarySnapshot: () => {
      readResult();
      return snapshot;
    },
  };
}

export const {
  readResult: readDesktopBootstrapsResult,
  readSecondarySnapshot: readDesktopSecondaryBootstraps,
} = createDesktopBootstrapsReader(() => window.desktopBridge);
