import { RepositorySettingsSnapshot } from "@t3tools/source-control-core/server/SourceControlHost";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";

import type { ServerSettingsService } from "../serverSettings.ts";

export const sourceControlHostsOf = (settings: { readonly sourceControlHosts: unknown }) =>
  JSON.stringify(settings.sourceControlHosts);

export const accountSettingsRevision = Context.Reference<number>(
  "t3/repositoryAccountSettings/accountSettingsRevision",
  { defaultValue: () => 0 },
);

export function makeRepositoryAccountSettings(
  getSettings: ServerSettingsService["Service"]["getSettings"],
) {
  let heldAccountSettings: string | null = null;
  let accountSettingsVersion = 0;
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    RepositorySettingsSnapshot.pipe(
      Effect.flatMap((snapshot) =>
        snapshot !== null
          ? effect
          : Effect.result(getSettings).pipe(
              Effect.flatMap((current) => {
                const settings = Result.isSuccess(current)
                  ? sourceControlHostsOf(current.success)
                  : null;
                if (settings !== heldAccountSettings) {
                  heldAccountSettings = settings;
                  accountSettingsVersion++;
                }
                return effect.pipe(
                  Effect.provideService(RepositorySettingsSnapshot, current),
                  Effect.provideService(accountSettingsRevision, accountSettingsVersion),
                );
              }),
            ),
      ),
    );
}
