import type { DesktopBridge, DesktopLauncherEntryState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { m } from "~/i18n/messages";
import { appAtomRegistry } from "~/rpc/atomRegistry";

class DesktopLauncherEntryLoadError extends Schema.TaggedError<DesktopLauncherEntryLoadError>()(
  "DesktopLauncherEntryLoadError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return m(msg("Failed to load the app launcher entry."));
  }
}

export function getDesktopLauncherEntryBridge(): DesktopBridge["launcherEntry"] {
  return typeof window === "undefined" ? undefined : window.desktopBridge?.launcherEntry;
}

const loadDesktopLauncherEntryState = Effect.fn("loadDesktopLauncherEntryState")(function* () {
  const bridge = getDesktopLauncherEntryBridge();
  if (!bridge) return yield* new DesktopLauncherEntryLoadError({});
  return yield* Effect.tryPromise({
    try: (): Promise<DesktopLauncherEntryState> => bridge.getState(),
    catch: (cause) => new DesktopLauncherEntryLoadError({ cause }),
  });
});

export const desktopLauncherEntryStateAtom = Atom.make(loadDesktopLauncherEntryState()).pipe(
  // Another tool or the user can change the folder, so check it again when Settings remounts.
  Atom.keepAlive,
  Atom.swr({ staleTime: 0, revalidateOnMount: true }),
  Atom.withLabel("desktop:launcher-entry:load"),
);

export function refreshDesktopLauncherEntryState(): void {
  appAtomRegistry.refresh(desktopLauncherEntryStateAtom);
}
