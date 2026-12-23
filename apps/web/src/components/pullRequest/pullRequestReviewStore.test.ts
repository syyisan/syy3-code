import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { ProjectId } from "@t3tools/contracts";

import {
  type PendingReviewComment,
  pullRequestReviewKey,
  usePullRequestReviewStore,
} from "./pullRequestReviewStore";
import { createMemoryStorage } from "../../lib/storage";

function comment(id: string, body = id): PendingReviewComment {
  return { id, body, path: "src/app.ts", position: { kind: "added", newLine: 1 } };
}

describe("pull request review drafts", () => {
  beforeEach(() => {
    usePullRequestReviewStore.setState({ drafts: {}, summaries: {}, commentBodies: {} });
  });

  it("removes only the line comments included in a submitted snapshot", () => {
    const store = usePullRequestReviewStore.getState();
    store.addComment("review-a", comment("submitted"));
    const submittedIds =
      usePullRequestReviewStore.getState().drafts["review-a"]?.map((entry) => entry.id) ?? [];

    usePullRequestReviewStore.getState().addComment("review-a", comment("added-in-flight"));
    usePullRequestReviewStore.getState().removeComments("review-a", submittedIds);

    expect(usePullRequestReviewStore.getState().drafts["review-a"]).toEqual([
      comment("added-in-flight"),
    ]);
  });

  it("keeps drafts on different hosts separate when a thread reviews the same repository and number", () => {
    const reference = {
      projectId: ProjectId.make("project-a"),
      repository: "owner/repo",
      number: 7,
    };
    const publicKey = pullRequestReviewKey({ ...reference, host: "github.com" });
    const enterpriseKey = pullRequestReviewKey({ ...reference, host: "github.example.com" });
    const store = usePullRequestReviewStore.getState();
    store.addComment(publicKey, comment("public"));
    store.setSummary(publicKey, "Public review");

    expect(usePullRequestReviewStore.getState().drafts[enterpriseKey]).toBeUndefined();
    expect(usePullRequestReviewStore.getState().summaries[enterpriseKey]).toBeUndefined();

    store.addComment(enterpriseKey, comment("enterprise"));
    store.setSummary(enterpriseKey, "Enterprise review");
    store.clear(enterpriseKey);
    store.clearSummary(enterpriseKey, "Enterprise review");

    expect(usePullRequestReviewStore.getState().drafts[publicKey]).toEqual([comment("public")]);
    expect(usePullRequestReviewStore.getState().summaries[publicKey]).toBe("Public review");
  });

  it("does not clear a summary revised while submission is in flight", () => {
    const store = usePullRequestReviewStore.getState();
    store.setSummary("review-a", "Submitted body");
    usePullRequestReviewStore.getState().setSummary("review-a", "Revised body");
    usePullRequestReviewStore.getState().clearSummary("review-a", "Submitted body");

    expect(usePullRequestReviewStore.getState().summaries["review-a"]).toBe("Revised body");
  });

  it("does not clear a comment revised while posting is in flight", () => {
    const store = usePullRequestReviewStore.getState();
    store.setCommentBody("review-a", "Posted comment");
    store.setCommentBody("review-a", "Revised comment");
    store.clearCommentBody("review-a", "Posted comment");
    expect(usePullRequestReviewStore.getState().commentBodies["review-a"]).toBe("Revised comment");

    store.clearCommentBody("review-a", "Revised comment");
    expect(usePullRequestReviewStore.getState().commentBodies["review-a"]).toBeUndefined();
  });

  // regression: #42078 line comments and the summary were lost when the window reloaded
  it("keeps unsubmitted line comments, the summary and a comment across a reload", async () => {
    vi.stubGlobal("localStorage", createMemoryStorage());
    vi.useFakeTimers();
    vi.resetModules();
    try {
      const before = await import("./pullRequestReviewStore");
      before.usePullRequestReviewStore.getState().addComment("review-a", comment("drafted"));
      before.usePullRequestReviewStore.getState().setSummary("review-a", "Drafted summary");
      before.usePullRequestReviewStore.getState().setCommentBody("review-a", "Drafted comment");
      await vi.runAllTimersAsync();

      vi.resetModules();
      const after = await import("./pullRequestReviewStore");
      await vi.runAllTimersAsync();

      expect(after.usePullRequestReviewStore.getState().drafts["review-a"]).toEqual([
        comment("drafted"),
      ]);
      expect(after.usePullRequestReviewStore.getState().summaries["review-a"]).toBe(
        "Drafted summary",
      );
      expect(after.usePullRequestReviewStore.getState().commentBodies["review-a"]).toBe(
        "Drafted comment",
      );
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it("syncs review drafts across tabs without overwriting another tab's saves", async () => {
    const storageKey = "t3code:pull-request-review-drafts:v1";
    const sharedStorage = createMemoryStorage();
    vi.stubGlobal("localStorage", sharedStorage);
    vi.stubGlobal("window", new EventTarget());
    vi.resetModules();
    try {
      const thisTab = await import("./pullRequestReviewStore");
      vi.resetModules();
      const otherTab = await import("./pullRequestReviewStore");

      otherTab.usePullRequestReviewStore.getState().addComment("review-b", comment("from-b"));
      otherTab.usePullRequestReviewStore.getState().setSummary("review-b", "Summary B");
      otherTab.usePullRequestReviewStore.getState().setCommentBody("review-b", "Comment B");
      window.dispatchEvent(Object.assign(new Event("storage"), { key: storageKey }));

      thisTab.usePullRequestReviewStore.getState().setCommentBody("review-a", "Comment A");

      const saved = JSON.parse(String(sharedStorage.getItem(storageKey))) as {
        state: unknown;
      };
      expect(saved.state).toEqual({
        drafts: { "review-b": [comment("from-b")] },
        summaries: { "review-b": "Summary B" },
        commentBodies: { "review-b": "Comment B", "review-a": "Comment A" },
      });

      sharedStorage.removeItem(storageKey);
      window.dispatchEvent(Object.assign(new Event("storage"), { key: null }));
      const cleared = thisTab.usePullRequestReviewStore.getState();
      expect({
        drafts: cleared.drafts,
        summaries: cleared.summaries,
        commentBodies: cleared.commentBodies,
      }).toEqual({ drafts: {}, summaries: {}, commentBodies: {} });
      expect(sharedStorage.getItem(storageKey)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  describe("with another tab saving to the same storage", () => {
    const key = "t3code:pull-request-review-drafts:v1";
    const twoTabs = async () => {
      const shared = createMemoryStorage();
      const failing = { reads: false, writes: false };
      vi.stubGlobal("localStorage", {
        ...shared,
        getItem: (name: string) => {
          if (failing.reads) throw new Error("SecurityError");
          return shared.getItem(name);
        },
        setItem: (name: string, value: string) => {
          if (failing.writes) throw new Error("QuotaExceededError");
          shared.setItem(name, value);
        },
      });
      const openTab = async () => {
        const target = new EventTarget();
        vi.stubGlobal("window", target);
        vi.resetModules();
        const { usePullRequestReviewStore: store } = await import("./pullRequestReviewStore");
        return {
          store,
          hearsSave: () =>
            target.dispatchEvent(Object.assign(new Event("storage"), { key, newValue: null })),
          drafts: () => {
            const { drafts, summaries, commentBodies } = store.getState();
            return { drafts, summaries, commentBodies };
          },
        };
      };
      return {
        failing,
        thisTab: await openTab(),
        otherTab: await openTab(),
        saved: () => (JSON.parse(String(shared.getItem(key))) as { state: unknown }).state,
        [Symbol.dispose]: () => {
          vi.unstubAllGlobals();
          vi.resetModules();
        },
      };
    };

    it("keeps this tab's unsaved drafts and the other tab's saves once storage has room again", async () => {
      using tabs = await twoTabs();
      const { failing, thisTab, otherTab } = tabs;
      thisTab.store.getState().addComment("review-a", comment("submitted-here"));
      thisTab.store.getState().addComment("review-a", comment("removed-there"));
      thisTab.store.getState().setSummary("review-a", "Before");
      thisTab.store.getState().setSummary("review-b", "Posted there");
      thisTab.store.getState().setCommentBody("review-a", "Posted here");
      thisTab.store.getState().setCommentBody("review-b", "Shortened here");
      otherTab.hearsSave();

      failing.writes = true;
      thisTab.store.getState().removeComment("review-a", "submitted-here");
      thisTab.store.getState().addComment("review-a", comment("added-here"));
      thisTab.store.getState().setSummary("review-a", "Edited here");
      thisTab.store.getState().clearCommentBody("review-a", "Posted here");
      thisTab.store.getState().setCommentBody("review-b", "Short");
      failing.writes = false;

      otherTab.store.getState().removeComment("review-a", "removed-there");
      otherTab.store.getState().addComment("review-a", comment("added-there"));
      otherTab.store.getState().clearSummary("review-b", "Posted there");
      otherTab.store.getState().setCommentBody("review-c", "Typed there");
      thisTab.hearsSave();

      const merged = {
        drafts: { "review-a": [comment("added-there"), comment("added-here")] },
        summaries: { "review-a": "Edited here" },
        commentBodies: { "review-b": "Short", "review-c": "Typed there" },
      };
      expect(thisTab.drafts()).toEqual(merged);

      thisTab.store.getState().setCommentBody("review-d", "Typed here");
      const all = {
        ...merged,
        commentBodies: { ...merged.commentBodies, "review-d": "Typed here" },
      };
      expect(tabs.saved()).toEqual(all);
      expect(thisTab.drafts()).toEqual(all);

      // Later saves from the other tab replace this tab's copy again.
      otherTab.hearsSave();
      otherTab.store.getState().setSummary("review-a", "Edited there");
      thisTab.hearsSave();
      expect(thisTab.store.getState().summaries["review-a"]).toBe("Edited there");
    });

    it("merges a save whose storage event has not arrived yet", async () => {
      using tabs = await twoTabs();
      const { thisTab, otherTab } = tabs;
      otherTab.store.getState().setSummary("review-b", "Summary B");
      thisTab.store.getState().setSummary("review-a", "Summary A");

      const both = { "review-a": "Summary A", "review-b": "Summary B" };
      expect(tabs.saved()).toMatchObject({ summaries: both });
      expect(thisTab.store.getState().summaries).toEqual(both);
    });

    it("keeps both texts when both tabs changed one draft", async () => {
      using tabs = await twoTabs();
      const { failing, thisTab, otherTab } = tabs;
      const summary = () => thisTab.store.getState().summaries["review-a"];
      const typeThere = (text: string) => {
        otherTab.store.getState().setSummary("review-a", text);
        thisTab.hearsSave();
      };
      failing.writes = true;
      thisTab.store.getState().setSummary("review-a", "Here");
      failing.writes = false;

      typeThere("T");
      expect(summary()).toBe("T\n\nHere");
      typeThere("There");
      expect(summary()).toBe("There\n\nHere");

      // Posting the draft in the other tab removes only that tab's text.
      otherTab.store.getState().clearSummary("review-a", "There");
      thisTab.hearsSave();
      expect(summary()).toBe("Here");
    });

    it("keeps drafts on screen and in storage while storage cannot be read", async () => {
      using tabs = await twoTabs();
      const { failing, thisTab, otherTab } = tabs;
      thisTab.store.getState().setSummary("review-a", "Summary A");
      otherTab.hearsSave();
      otherTab.store.getState().setSummary("review-b", "Summary B");

      failing.reads = true;
      thisTab.hearsSave();
      thisTab.store.getState().setCommentBody("review-a", "Comment A");
      expect(thisTab.drafts()).toMatchObject({
        summaries: { "review-a": "Summary A" },
        commentBodies: { "review-a": "Comment A" },
      });

      failing.reads = false;
      thisTab.store.getState().setCommentBody("review-a", "Comment A!");
      expect(tabs.saved()).toMatchObject({
        summaries: { "review-a": "Summary A", "review-b": "Summary B" },
        commentBodies: { "review-a": "Comment A!" },
      });
    });
  });

  const storageKey = "t3code:pull-request-review-drafts:v1";
  const unknownComment = { ...comment("unknown"), position: { kind: "added", newLine: null } };
  const partlyRestorable = JSON.stringify({
    state: {
      drafts: { "review-a": [comment("kept"), unknownComment] },
      summaries: { "review-a": "Summary A" },
      commentBodies: {},
    },
    version: 0,
  });
  const malformedCollection = JSON.stringify({
    state: { drafts: null, summaries: { "review-a": "Summary A" }, commentBodies: {} },
    version: 0,
  });
  const unreadableSummary = JSON.stringify({
    state: { drafts: {}, summaries: { "review-a": { text: "unsent" } }, commentBodies: {} },
    version: 0,
  });
  const versionless = JSON.stringify({
    state: { drafts: {}, summaries: { "review-a": "Summary A" }, commentBodies: {} },
  });
  const otherVersion = JSON.stringify({ state: { reviews: [] }, version: 2 });

  it.each([
    {
      name: "writes back a comment it could not restore",
      stored: partlyRestorable,
      room: 1000,
      restored: { "review-a": "Summary A" },
      saved: {
        state: {
          drafts: { "review-a": [comment("kept")] },
          summaries: { "review-a": "Summary A", "review-b": "Summary B" },
          commentBodies: {},
          unrestored: [{ drafts: { "review-a": [unknownComment] } }],
        },
        version: 0,
      },
    },
    {
      name: "keeps a summary it could not restore when that pull request is edited",
      stored: unreadableSummary,
      edit: "review-a",
      room: 1000,
      restored: {},
      saved: {
        state: {
          drafts: {},
          summaries: { "review-a": "Summary B" },
          commentBodies: {},
          unrestored: [{ summaries: { "review-a": { text: "unsent" } } }],
        },
        version: 0,
      },
    },
    {
      name: "restores a value stored without a version",
      stored: versionless,
      room: 1000,
      restored: { "review-a": "Summary A" },
      saved: {
        state: {
          drafts: {},
          summaries: { "review-a": "Summary A", "review-b": "Summary B" },
          commentBodies: {},
        },
        version: 0,
      },
    },
    {
      name: "keeps the drafts beside a collection it could not restore",
      stored: malformedCollection,
      room: 1000,
      restored: { "review-a": "Summary A" },
      saved: {
        state: {
          drafts: {},
          summaries: { "review-a": "Summary A", "review-b": "Summary B" },
          commentBodies: {},
          unrestored: [{ drafts: null }],
        },
        version: 0,
      },
    },
    {
      name: "writes back a value of another version",
      stored: otherVersion,
      room: 1000,
      restored: {},
      saved: {
        state: {
          drafts: {},
          summaries: { "review-b": "Summary B" },
          commentBodies: {},
          unrestored: [otherVersion],
        },
        version: 0,
      },
    },
    {
      name: "leaves the stored value alone when storage has no room for both",
      stored: partlyRestorable,
      room: 10,
      restored: { "review-a": "Summary A" },
      saved: JSON.parse(partlyRestorable) as unknown,
    },
  ])("saving a draft $name", async ({ stored, edit = "review-b", room, restored, saved }) => {
    const values = new Map([[storageKey, stored]]);
    const quota = stored.length + room;
    vi.stubGlobal("localStorage", {
      getItem: (name: string) => values.get(name) ?? null,
      setItem: (name: string, value: string) => {
        if (value.length > quota) throw new Error("QuotaExceededError");
        values.set(name, value);
      },
      removeItem: (name: string) => void values.delete(name),
    });
    vi.resetModules();
    try {
      const { usePullRequestReviewStore: store } = await import("./pullRequestReviewStore");
      expect(store.getState().summaries).toEqual(restored);
      store.getState().setSummary(edit, "Summary B");

      expect(store.getState().summaries[edit]).toBe("Summary B");
      expect([...values.keys()]).toEqual([storageKey]);
      expect(JSON.parse(String(values.get(storageKey)))).toEqual(saved);

      vi.resetModules();
      const { usePullRequestReviewStore: reloaded } = await import("./pullRequestReviewStore");
      const kept = room > 100 ? { ...restored, [edit]: "Summary B" } : restored;
      expect(reloaded.getState().summaries).toEqual(kept);
      reloaded.getState().setSummary(edit, "Summary B");
      expect(JSON.parse(String(values.get(storageKey)))).toEqual(saved);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
