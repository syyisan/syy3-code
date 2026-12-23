import * as Electron from "electron";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

export const flushLocalStorage = makeIpcMethod({
  channel: IpcChannels.FLUSH_LOCAL_STORAGE_CHANNEL,
  payload: Schema.Void,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.localStorage.flush")(function* (_, event) {
    yield* Effect.sync(() => {
      if (event) Electron.webContents.fromId(event.sender.id)?.session.flushStorageData();
    });
  }),
});
