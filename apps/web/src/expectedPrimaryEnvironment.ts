import { isHostedStaticApp } from "./hostedPairing";
import { isLocalEnvironmentDisabled } from "./localEnvironment";

/** Hosted clients and desktops with the local environment disabled never discover a primary. */
export function expectsPrimaryEnvironment(): boolean {
  return !isHostedStaticApp() && !isLocalEnvironmentDisabled();
}
