import { useAtomMount } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { createThreadVisitTracker } from "@t3tools/client-runtime/state/thread-visits";
import { scopeRequiredError } from "@t3tools/client-runtime/rpc";
import { sessionDeniesScope } from "@t3tools/client-runtime/state/session";
import {
  AuthOrchestrationOperateScope,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { environmentCatalog } from "../../connection/catalog";
import { getDocumentActivity, subscribeDocumentActivity } from "../../lib/documentActivity";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { useUiStateStore } from "../../uiStateStore";
import { environmentSession } from "../../state/session";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";

// A read-only client's visit would be refused on every open. The tracker still runs for it: it also
// orders this device's recent threads. An unknown session is left to the server to judge.
const visitDenied = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
  Effect.scoped(
    Effect.gen(function* () {
      const sessionAtom = environmentSession.sessionStateAtom(environmentId);
      yield* AtomRegistry.mount(registry, sessionAtom);
      if (AsyncResult.isInitial(registry.get(sessionAtom))) {
        yield* AtomRegistry.getResult(registry, sessionAtom).pipe(
          Effect.timeoutOption("6 seconds"),
          Effect.ignore,
        );
      }
      return sessionDeniesScope(registry.get(sessionAtom), AuthOrchestrationOperateScope);
    }),
  );

const visit: typeof threadEnvironment.visit = {
  label: threadEnvironment.visit.label,
  run: Effect.fn("ThreadVisitWatermark.visit")(function* (registry, target) {
    if (yield* visitDenied(registry, target.environmentId)) {
      return yield* scopeRequiredError(AuthOrchestrationOperateScope);
    }
    return yield* threadEnvironment.visit.run(registry, target);
  }),
};

// A thread pop-out is viewed through its own window, so each window has its own tracker.
const threadVisitTrackers = new WeakMap<Window, ReturnType<typeof createThreadVisitTracker>>();

function threadVisitTrackerFor(view: Window) {
  const existing = threadVisitTrackers.get(view);
  if (existing) return existing;
  const isViewed = () => {
    const activity = getDocumentActivity(view);
    return activity.visible && activity.focused;
  };
  const tracker = createThreadVisitTracker({
    threadShellAtom: environmentThreadShells.threadShellAtom,
    sessionGenerationAtom: environmentCatalog.sessionGenerationAtom,
    visit,
    markLocalVisit: (ref, visitedAt) =>
      useUiStateStore.getState().markThreadVisited(scopedThreadKey(ref), visitedAt),
    viewingAtom: Atom.make((get) => {
      get.addFinalizer(subscribeDocumentActivity(() => get.setSelf(isViewed()), view));
      return isViewed();
    }).pipe(Atom.withLabel("document-viewed")),
  });
  threadVisitTrackers.set(view, tracker);
  return tracker;
}

// The visit watermark is the one part of the chat view that follows the
// shell's updatedAt, which ticks while a run streams. The tracker subscribes to
// it outside React, so ChatView keeps reading the quiet shell.
export function ThreadVisitWatermark(props: { readonly threadRef: ScopedThreadRef }) {
  useAtomMount(threadVisitTrackerFor(useOwnerWindow())(props.threadRef));
  return null;
}
