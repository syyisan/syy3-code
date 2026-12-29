import {
  linkOriginIsFenced,
  type OrchestrationV2AppThread,
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/** A limited link's thread would run on a provider not known to leave out the folder's settings. */
export class ProviderLoadsProjectConfigError extends Schema.TaggedError<ProviderLoadsProjectConfigError>()(
  "ProviderLoadsProjectConfigError",
  { threadId: ThreadId, driver: ProviderDriverKind },
) {
  override get message(): string {
    const name = PROVIDER_DISPLAY_NAMES[this.driver] ?? this.driver;
    return `${name} can't run in this thread. A linked environment without full access started it, and ${name}, as set up here, may load the settings in the project's folder. Switch to another provider, such as Claude or Codex, or link with full access and start a new thread.`;
  }
}

export const isProviderLoadsProjectConfigError = Schema.is(ProviderLoadsProjectConfigError);

type Adapter = Pick<
  ProviderAdapter.ProviderAdapterV2["Service"],
  "driver" | "withholdsProjectConfig"
>;

/** Whether a limited link's thread may be refused this provider, without a lookup. */
export const mayLoadProjectConfig = ({ withholdsProjectConfig }: Adapter) =>
  withholdsProjectConfig !== true;

/** Fails unless the adapter is known to leave the settings of a project folder unread. */
export const refuseLoadedProjectConfig = Effect.fn("refuseLoadedProjectConfig")(function* (
  { driver, withholdsProjectConfig: declared }: Adapter,
  threadId: ThreadId,
) {
  if ((Effect.isEffect(declared) ? yield* declared : declared) !== true)
    return yield* new ProviderLoadsProjectConfigError({ threadId, driver });
});

/** `refuseLoadedProjectConfig` for a thread, which only a link below full access restricts. */
export const refuseProviderForThread = (
  adapter: Adapter,
  thread: Pick<OrchestrationV2AppThread, "id" | "linkOrigin">,
): Effect.Effect<void, ProviderLoadsProjectConfigError> =>
  thread.linkOrigin !== undefined && linkOriginIsFenced(thread.linkOrigin)
    ? refuseLoadedProjectConfig(adapter, thread.id)
    : Effect.void;
