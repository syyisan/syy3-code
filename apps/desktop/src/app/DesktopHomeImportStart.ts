import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { APP_NAME } from "@t3tools/shared/appIdentity";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";
import {
  DataHomeIsUpstreamError,
  DatabaseHasTwoNamesError,
  DatabaseNameCountUnknownError,
  DatabaseNamesUnknownError,
  EmptySourceDatabaseError,
  type HomeImportOutcome,
  type startupImportHomes,
} from "./DesktopHomeImport.ts";

const isEmptySourceDatabaseError = Schema.is(EmptySourceDatabaseError);
const isDataHomeIsUpstreamError = Schema.is(DataHomeIsUpstreamError);
const isDatabaseHasTwoNamesError = Schema.is(DatabaseHasTwoNamesError);
const isDatabaseNamesUnknownError = Schema.is(DatabaseNamesUnknownError);
const isDatabaseNameCountUnknownError = Schema.is(DatabaseNameCountUnknownError);

const twoNamesReason = ({ backup, backupHasPendingWrites }: DatabaseHasTwoNamesError) => {
  if (backup === undefined) {
    return m(
      msg(
        "The database file also has another name outside its folder, so the app cannot tell whether it holds all your data. Opening it could damage the data.",
      ),
    );
  }
  return backupHasPendingWrites
    ? m(
        msg(
          "An earlier version stopped while moving the database, so one file now has two names. The backup name has unsaved changes next to it, and opening the database could damage the data.",
        ),
      )
    : m(
        msg(
          "An earlier version stopped while moving the database, so one file now has two names. The move could not be finished, and opening the database could damage the data.",
        ),
      );
};

function describeFailure(
  cause: Cause.Cause<unknown>,
  homes: ReturnType<typeof startupImportHomes>,
): { readonly title: string; readonly detail: string } {
  const error = Cause.squash(cause);
  if (isDataHomeIsUpstreamError(error)) {
    return {
      title: m(msg("This {appName} home is unavailable"), { appName: APP_NAME }),
      detail: m(
        msg(
          "The data folder {folder} leads to {upstream}, where T3 Code or M3 Code keeps its data. {appName} would change that database so that the other app can no longer open it, so it does not start. Nothing was changed. Unset T3CODE_HOME, or set it to a separate folder for {appName}, then open {appName} again.",
        ),
        { folder: error.baseDir, upstream: error.upstreamHome, appName: APP_NAME },
      ),
    };
  }
  if (isDatabaseHasTwoNamesError(error)) {
    return {
      title: m(msg("Your database needs attention")),
      detail: [
        twoNamesReason(error),
        [error.database, ...(error.backup === undefined ? [] : [error.backup])].join("\n"),
        m(
          msg(
            "Close every other app that uses these files and open the app again. If this message returns, move each file listed above, together with any -wal, -shm, and -journal files next to it, into one new folder without renaming them. Then open the app again. The moved files keep your data.",
          ),
        ),
      ].join("\n\n"),
    };
  }
  if (isDatabaseNameCountUnknownError(error)) {
    return {
      title: m(msg("Your database needs attention")),
      detail: [
        error.database.endsWith("statev2.sqlite")
          ? m(
              msg(
                "The drive that holds {database} does not report whether the file also has another name. The app cannot use this database as it is, and opening or moving it while another name may still use it could damage the data, so it does not start.",
              ),
              { database: error.database },
            )
          : m(
              msg(
                "The drive that holds {database} does not report whether the file also has another name. Another name could hold newer data, which the app would leave out when it converts this older database to the current format, so it does not start.",
              ),
              { database: error.database },
            ),
        m(
          msg(
            "Make sure the folder {folder} is on a drive that reports this, such as your computer's internal drive, then open the app again.",
          ),
          { folder: homes.destinationStateDir },
        ),
      ].join("\n\n"),
    };
  }
  if (isDatabaseNamesUnknownError(error)) {
    return {
      title: m(msg("Your database needs attention")),
      detail: [
        m(
          msg(
            "The app could not check whether the database in {folder} is safe to open. Make sure you can read this folder, then open the app again.",
          ),
          { folder: error.stateDir },
        ),
        Cause.pretty(cause),
      ].join("\n\n"),
    };
  }
  const guidance = m(
    msg(
      "Nothing in {source} was changed. To start without importing, create the folder {destination} and open the app again.",
    ),
    { source: homes.sourceHome, destination: homes.destinationStateDir },
  );
  const reason = !isEmptySourceDatabaseError(error)
    ? Cause.pretty(cause)
    : error.olderDatabase === undefined
      ? m(msg("The database {database} is empty. Restore it and open the app again."), {
          database: error.database,
        })
      : error.olderDataUnconfirmed === true
        ? m(
            msg(
              "The database {database} is empty, and {older} next to it, from an older version, may still contain data: its last changes were not written into the file, so the app could not confirm what it holds. The app does not choose between them. Restore the empty database, or, to import the older data, close the app that uses these files and move the empty database to another folder. Then open the app again.",
            ),
            { database: error.database, older: error.olderDatabase },
          )
        : m(
            msg(
              "The database {database} is empty, but {older} next to it contains data from an older version. The app does not choose between them. Restore the empty database, or, to import the older data, close the app that uses these files and move the empty database to another folder. Then open the app again.",
            ),
            { database: error.database, older: error.olderDatabase },
          );
  return { title: m(msg("Could not import your data")), detail: `${guidance}\n\n${reason}` };
}

/** Starts the app, and with it the server, only when the data home is safe to open. */
export function startAfterHomeImport(
  result: Exit.Exit<HomeImportOutcome, unknown>,
  homes: ReturnType<typeof startupImportHomes>,
  app: {
    readonly start: (outcome: HomeImportOutcome) => void;
    readonly showErrorBox: (title: string, detail: string) => void;
    readonly exit: (code: number) => void;
  },
) {
  if (Exit.isSuccess(result)) return app.start(result.value);
  const { title, detail } = describeFailure(result.cause, homes);
  app.showErrorBox(title, detail);
  app.exit(1);
}
