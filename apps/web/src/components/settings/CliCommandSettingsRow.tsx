import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { msg, T, useMessages } from "gt-react";
import { useState } from "react";

import {
  desktopCliCommandStateAtom,
  getDesktopCliCommandBridge,
  refreshDesktopCliCommandState,
} from "~/state/desktopCliCommand";
import { useEnvironmentQuery } from "~/state/query";
import { Button } from "../ui/button";
import { m } from "../../i18n/messages";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";
import { APP_BASE_NAME } from "~/branding";

import { APP_CLI_COMMAND } from "@t3tools/shared/appIdentity";
const FAILURE_TITLES = {
  install: msg("Could not install {command}", { command: APP_CLI_COMMAND }),
  uninstall: msg("Could not remove {command}", { command: APP_CLI_COMMAND }),
  addToPath: msg("Could not add {command} to PATH", { command: APP_CLI_COMMAND }),
} as const;

/** The desktop CLI command's state, and its actions with a toast on failure. */
export function useDesktopCliCommand() {
  const bridge = getDesktopCliCommandBridge();
  const query = useEnvironmentQuery(bridge ? desktopCliCommandStateAtom : null);
  const [pending, setPending] = useState(false);

  const run = (action: keyof typeof FAILURE_TITLES) => {
    if (!bridge || pending) return;
    setPending(true);
    void bridge[action]()
      .then(refreshDesktopCliCommandState)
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
      .finally(() => setPending(false));
  };

  return {
    state: bridge ? query.data : undefined,
    busy: pending || query.isPending,
    run,
  };
}

export function CliCommandSettingsRow() {
  const searchableSetting = useSearchableSetting();
  const { state, busy, run } = useDesktopCliCommand();
  const resolve = useMessages();

  if (!state?.supported) return null;
  const installed = state.installedPath !== null;
  const description = state.shadowedBy
    ? resolve(
        msg(
          "Another {command} at {path} runs first in a new terminal. Remove it to use {appName}''s.",
          {
            appName: APP_BASE_NAME,
            command: APP_CLI_COMMAND,
            path: state.shadowedBy,
          },
        ),
      )
    : state.wslDistro !== undefined
      ? !installed
        ? resolve(
            msg("Run {appName}''s CLI as `{command}` from any terminal in WSL ({distro}).", {
              appName: APP_BASE_NAME,
              command: APP_CLI_COMMAND,
              distro: state.wslDistro,
            }),
          )
        : state.onPath
          ? resolve(
              msg("Installed in WSL ({distro}) at {path}. Open a new WSL terminal to use it.", {
                distro: state.wslDistro,
                path: state.installedPath,
              }),
            )
          : resolve(
              msg(
                "Installed in WSL ({distro}) at {path}, which is not on your PATH yet. Add its folder to your PATH to run `{command}`.",
                { distro: state.wslDistro, path: state.installedPath, command: APP_CLI_COMMAND },
              ),
            )
      : !installed
        ? resolve(
            msg("Run {appName}''s CLI as `{command}` from any terminal.", {
              appName: APP_BASE_NAME,
              command: APP_CLI_COMMAND,
            }),
          )
        : state.onPath
          ? resolve(
              msg("Installed at {path}. Open a new terminal to use it.", {
                path: state.installedPath,
              }),
            )
          : state.pathSetup?.added
            ? resolve(
                msg(
                  "Installed at {path} and added to PATH in {file}. Open a new terminal to use it.",
                  { path: state.installedPath, file: state.pathSetup.file },
                ),
              )
            : state.pathSetup
              ? resolve(
                  msg("Installed at {path}, which is not on your PATH yet.", {
                    path: state.installedPath,
                  }),
                )
              : resolve(
                  msg(
                    "Installed at {path}, which is not on your PATH yet. Add its folder to your PATH to run `{command}`.",
                    { path: state.installedPath, command: APP_CLI_COMMAND },
                  ),
                );

  return (
    <SettingsRow
      {...searchableSetting("cli-command")}
      description={description}
      control={
        <div className="flex gap-2">
          {state.pathSetup && !state.pathSetup.added ? (
            <Button size="sm" variant="outline" disabled={busy} onClick={() => run("addToPath")}>
              <T>Add to PATH</T>
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="outline"
            disabled={busy || (!installed && Boolean(state.shadowedBy))}
            onClick={() => run(installed ? "uninstall" : "install")}
          >
            {installed
              ? resolve(msg("Remove", { $context: "verb, uninstalls the t3 command" }))
              : resolve(msg("Install", { $context: "verb, installs the t3 command" }))}
          </Button>
        </div>
      }
    />
  );
}
