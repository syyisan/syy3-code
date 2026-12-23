import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { APP_BASE_NAME } from "~/branding";

import { readLocalStorageValue, writeLocalStorageValue } from "../hooks/useLocalStorage";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentSummaries } from "../state/presentation";
import { environmentServerConfigsAtom } from "../state/server";
import { toastManager } from "./ui/toast";

const DISMISSED_KEY = "unsupported-settings-dismissed";
const Dismissed = Schema.Array(Schema.String);

/** Tells the user where settings this version cannot hold were copied, until they close the toast. */
export function startUnsupportedSettingsToasts(): () => void {
  const shown = new Set<string>();
  return appAtomRegistry.subscribe(
    environmentServerConfigsAtom,
    (configs) => {
      for (const [environmentId, config] of configs) {
        for (const copy of config.unsupportedSettings ?? []) {
          const key = `${environmentId}:${copy.path}`;
          if (shown.has(key)) continue;
          shown.add(key);
          if (readLocalStorageValue(DISMISSED_KEY, [], Dismissed).includes(key)) continue;
          const environment =
            appAtomRegistry
              .get(environmentSummaries.identitiesAtom)
              .find((identity) => identity.environmentId === environmentId)?.label ??
            config.environment.label;
          toastManager.add({
            type: "warning",
            title: m(msg("Some settings on {environment} are not supported", { environment })),
            description: m(
              msg(
                "{appName} does not have these settings and removes them from settings.json when it saves: {settings}. They were copied to {path}, which can contain passwords or keys.",
                { appName: APP_BASE_NAME, settings: copy.settings.join(", "), path: copy.path },
              ),
            ),
            timeout: 0,
            onClose: () =>
              writeLocalStorageValue(
                DISMISSED_KEY,
                (dismissed) => [...dismissed, key],
                [],
                Dismissed,
              ),
          });
        }
      }
    },
    { immediate: true },
  );
}
