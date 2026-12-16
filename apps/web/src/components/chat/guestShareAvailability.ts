import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { environmentPresentations } from "~/state/presentation";
import { serverEnvironment } from "~/state/server";

/**
 * Whether this environment offers "Share with guest": the user may create links there, and its
 * Guest links beta is on (Settings > Labs). The server refuses links while the beta is off.
 * Guests arrive through Remote Connect, so a policy that turns Connect off hides sharing too.
 */
export function canShareWithGuest(input: {
  readonly connectAvailable: boolean;
  readonly permitted: boolean;
  readonly serverConfig: Pick<ServerConfig, "settings" | "managedPolicy"> | undefined;
}): boolean {
  const { serverConfig } = input;
  return (
    input.connectAvailable &&
    input.permitted &&
    serverConfig?.settings.guestSharingEnabled === true &&
    managedCapabilityDenial(serverConfig.managedPolicy, "connect") === undefined
  );
}

export const canShareWithGuestAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    canShareWithGuest({
      connectAvailable: hasCloudPublicConfig(),
      permitted: get(serverEnvironment.createGuestShare.permissionAtom(environmentId)),
      serverConfig: get(environmentPresentations.serverConfigsAtom).get(environmentId),
    }),
  ).pipe(Atom.withLabel(`guest-share:available:${environmentId}`)),
);
