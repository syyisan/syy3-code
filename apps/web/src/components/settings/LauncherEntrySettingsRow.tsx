import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { DesktopLauncherEntryState } from "@t3tools/contracts";
import { msg, T, useMessages } from "gt-react";
import { useState } from "react";

import { APP_BASE_NAME } from "~/branding";
import { m } from "~/i18n/messages";
import {
  desktopLauncherEntryStateAtom,
  getDesktopLauncherEntryBridge,
  refreshDesktopLauncherEntryState,
} from "~/state/desktopLauncherEntry";
import { useEnvironmentQuery } from "~/state/query";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

const FAILURE_TITLES = {
  add: msg("Could not add {appName} to the app launcher", { appName: APP_BASE_NAME }),
  remove: msg("Could not remove {appName} from the app launcher", { appName: APP_BASE_NAME }),
} as const;

function launcherEntryDescription(state: DesktopLauncherEntryState): string {
  const appName = APP_BASE_NAME;
  if (state.availability !== "available") {
    return msg(
      "Only the AppImage needs this. If you installed {appName} from a Linux package, the package manages its launcher entry.",
      { appName },
    );
  }
  if (state.entryPath === null) {
    return state.otherEntryPath === null
      ? msg("Add {appName} to your desktop''s list of apps.", { appName })
      : msg(
          "{path} already lists {appName}. To manage the entry here, remove that one first, with the tool that made it or by deleting the file.",
          { appName, path: state.otherEntryPath },
        );
  }
  if (state.otherEntryPath !== null) {
    return msg("{appName} is listed twice, because {path} also lists it. Remove one of them.", {
      appName,
      path: state.otherEntryPath,
    });
  }
  return state.opensOtherApp === null
    ? msg("Your desktop''s list of apps includes {appName}. The entry is {path}.", {
        appName,
        path: state.entryPath,
      })
    : msg("The app launcher opens another copy of {appName}, at {path}.", {
        appName,
        path: state.opensOtherApp,
      });
}

/** Adds the Linux AppImage to the desktop's app launcher, and takes it off again. */
export function LauncherEntrySettingsRow() {
  const searchableSetting = useSearchableSetting();
  const resolve = useMessages();
  const bridge = getDesktopLauncherEntryBridge();
  const query = useEnvironmentQuery(bridge ? desktopLauncherEntryStateAtom : null);
  const [pending, setPending] = useState(false);
  const state = query.data;

  if (!bridge || !state || state.availability === "not-linux") return null;

  const run = (action: keyof typeof FAILURE_TITLES) => {
    if (pending) return;
    setPending(true);
    void bridge[action]()
      .catch((error: unknown) => {
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: m(FAILURE_TITLES[action]),
            description:
              error instanceof Error
                ? (thrownErrorMessage(error, m) ?? error.message)
                : m(msg("Something went wrong.")),
          }),
        );
      })
      .finally(() => {
        refreshDesktopLauncherEntryState();
        setPending(false);
      });
  };

  const available = state.availability === "available";
  const added = state.entryPath !== null;
  return (
    <SettingsRow
      {...searchableSetting("launcher-entry")}
      description={
        <span className="wrap-anywhere">{resolve(launcherEntryDescription(state))}</span>
      }
      control={
        available && (added || state.otherEntryPath === null) ? (
          <div className="flex flex-wrap gap-2">
            {added && state.opensOtherApp !== null ? (
              <Button size="sm" variant="outline" disabled={pending} onClick={() => run("add")}>
                <T>Use this copy</T>
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => run(added ? "remove" : "add")}
            >
              {added
                ? resolve(msg("Remove", { $context: "verb, takes the app off the app launcher" }))
                : resolve(msg("Add", { $context: "verb, puts the app in the app launcher" }))}
            </Button>
          </div>
        ) : null
      }
    />
  );
}
