import { DesktopLauncherEntryStateSchema } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as DesktopLinuxLauncherEntry from "../../app/DesktopLinuxLauncherEntry.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

export const getLauncherEntryState = makeIpcMethod({
  channel: IpcChannels.LAUNCHER_ENTRY_GET_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopLauncherEntryStateSchema,
  handler: Effect.fn("desktop.ipc.launcherEntry.state")(function* () {
    return yield* (yield* DesktopLinuxLauncherEntry.DesktopLinuxLauncherEntry).state;
  }),
});

export const addLauncherEntry = makeIpcMethod({
  channel: IpcChannels.LAUNCHER_ENTRY_ADD_CHANNEL,
  payload: Schema.Void,
  result: DesktopLauncherEntryStateSchema,
  handler: Effect.fn("desktop.ipc.launcherEntry.add")(function* () {
    return yield* (yield* DesktopLinuxLauncherEntry.DesktopLinuxLauncherEntry).add;
  }),
});

export const removeLauncherEntry = makeIpcMethod({
  channel: IpcChannels.LAUNCHER_ENTRY_REMOVE_CHANNEL,
  payload: Schema.Void,
  result: DesktopLauncherEntryStateSchema,
  handler: Effect.fn("desktop.ipc.launcherEntry.remove")(function* () {
    return yield* (yield* DesktopLinuxLauncherEntry.DesktopLinuxLauncherEntry).remove;
  }),
});
