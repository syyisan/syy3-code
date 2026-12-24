import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { hostRightPanel } from "../../rightPanelStore";

import {
  attachThreadFindTimeline,
  closeThreadFind,
  findForMessageMatch,
  openThreadFind,
  openThreadFindOnQuery,
  retainThreadFindForRoute,
  setThreadFindQuery,
  threadFindStoreOf,
  useThreadFindStore,
} from "./threadFindStore";
import { type ThreadPopout, useThreadPopoutStore } from "../../threadPopoutStore";

const threadRef = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-1"));
const otherRef = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-2"));
const threadKey = "env-1:thread-1";

function setup() {
  closeThreadFind();
  const navigate = vi.fn();
  const readPosition = vi.fn(() => ({ entryId: "entry-9", occurrence: 1 }));
  return { navigate, readPosition, timeline: { threadKey, navigate, readPosition } };
}

describe("thread find store", () => {
  it("restarts an open query from the viewport of the timeline showing the thread", () => {
    const { navigate, readPosition, timeline } = setup();
    const detach = attachThreadFindTimeline(timeline);
    openThreadFind(threadKey);
    // Opening find is manual navigation; reopening it is not.
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(useThreadFindStore.getState()).toMatchObject({ threadKey, focusRequestId: 1 });

    setThreadFindQuery(threadKey, " needle ");
    expect(readPosition).toHaveBeenLastCalledWith("needle");
    // Opening again refocuses and restarts the search from where the viewport is.
    openThreadFind(threadKey);
    expect(navigate).toHaveBeenCalledTimes(1);
    expect(useThreadFindStore.getState()).toMatchObject({
      query: " needle ",
      focusRequestId: 2,
      start: { entryId: "entry-9", occurrence: 1 },
      navigationId: 2,
      requestId: 2,
    });
    detach();
  });

  it("opens a search result's find for a thread before its timeline shows it", () => {
    const { navigate, readPosition, timeline } = setup();
    const detach = attachThreadFindTimeline({ ...timeline, threadKey: "env-1:thread-2" });
    openThreadFindOnQuery(threadKey, { query: "Café", start: { entryId: "m", occurrence: 0 } });
    expect(useThreadFindStore.getState()).toMatchObject({
      threadKey,
      query: "Café",
      start: { entryId: "m", occurrence: 0 },
    });
    // Another thread's timeline does not answer for this one.
    setThreadFindQuery(threadKey, "Caf");
    expect(readPosition).not.toHaveBeenCalled();
    expect(navigate).not.toHaveBeenCalled();
    detach();
  });

  it("keeps find over Settings and Usage, and closes it on any other route", () => {
    setup();
    openThreadFindOnQuery(threadKey, { query: "x" });
    retainThreadFindForRoute({ modalPage: false, threadRef });
    retainThreadFindForRoute({ modalPage: true, threadRef: null });
    expect(useThreadFindStore.getState()).toMatchObject({ threadKey, query: "x" });

    retainThreadFindForRoute({ modalPage: false, threadRef: otherRef });
    expect(useThreadFindStore.getState()).toMatchObject({ threadKey: null, query: "" });

    openThreadFindOnQuery(threadKey, { query: "x" });
    retainThreadFindForRoute({ modalPage: false, threadRef: null });
    expect(useThreadFindStore.getState().threadKey).toBeNull();
  });

  it("keeps a side chat's find on its parent's route while the side chat is shown there", () => {
    setup();
    const unhost = hostRightPanel(otherRef, threadRef);
    openThreadFindOnQuery("env-1:thread-2", { query: "x" });
    retainThreadFindForRoute({ modalPage: true, threadRef: null });
    retainThreadFindForRoute({ modalPage: false, threadRef });
    expect(useThreadFindStore.getState()).toMatchObject({
      threadKey: "env-1:thread-2",
      query: "x",
    });
    // A route to the side chat itself shows it too, even while its pane is still hosted.
    retainThreadFindForRoute({ modalPage: false, threadRef: otherRef });
    expect(useThreadFindStore.getState().threadKey).toBe("env-1:thread-2");

    unhost();
    retainThreadFindForRoute({ modalPage: false, threadRef });
    expect(useThreadFindStore.getState().threadKey).toBeNull();
  });

  it("gives a thread in its own window a find the main window's leaves alone", () => {
    setup();
    const popoutWindow = {} as Window;
    const popoutKey = "env-1:thread-2";
    const popout = { key: popoutKey, threadRef: otherRef, window: popoutWindow } as ThreadPopout;
    useThreadPopoutStore.setState({ popouts: [popout] });
    openThreadFindOnQuery(threadKey, { query: "main" });
    openThreadFindOnQuery(popoutKey, { query: "popout" });
    expect(useThreadFindStore.getState()).toMatchObject({ threadKey, query: "main" });
    expect(threadFindStoreOf(popoutWindow).getState()).toMatchObject({
      threadKey: popoutKey,
      query: "popout",
    });

    // The route is the main window's, so leaving its thread closes its find only.
    retainThreadFindForRoute({ modalPage: false, threadRef: null });
    expect(useThreadFindStore.getState().threadKey).toBeNull();
    expect(threadFindStoreOf(popoutWindow).getState().query).toBe("popout");
    useThreadPopoutStore.setState({ popouts: [] });
  });
});

describe("findForMessageMatch", () => {
  it("opens find on the longest word as the snippet writes it, at the matched message", () => {
    expect(
      findForMessageMatch(
        { snippet: "The cafeteria, then the Café", messageId: MessageId.make("message-1") },
        "cafe",
      ),
    ).toEqual({ query: "Café", start: { entryId: "message-1", occurrence: 0 } });
    expect(findForMessageMatch({ snippet: "fix the sidebar lag" }, "fix sidebar")).toEqual({
      query: "sidebar",
    });
    // The whole query, when the snippet holds it as typed.
    expect(findForMessageMatch({ snippet: "then Vp  run dev again" }, "vp run dev")).toEqual({
      query: "Vp  run dev",
    });
    expect(findForMessageMatch({ snippet: "cafe opening; Café open" }, '"cafe open"')).toEqual({
      query: "Café open",
    });
  });

  it("keeps touching hits of an unquoted query apart, so find keeps the query as typed", () => {
    for (const [snippet, query, occurrences] of [
      ["errorerror, then errors.", "error", 3],
      ["waiting...... done...", "...", 3],
    ] as const) {
      const find = findForMessageMatch({ snippet }, query);
      expect(find.query).toBe(query);
      expect(countThreadSearchOccurrences(snippet, find.query)).toBe(occurrences);
    }
  });
});
