import { EnvironmentId } from "@t3tools/contracts";
import { fileContentRevision } from "@t3tools/shared/fileContentRevision";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const environmentId = EnvironmentId.make("environment-file-drafts");
const cwd = "/repo";
const file = [environmentId, cwd, "notes.md"] as const;
const DAY_MS = 24 * 60 * 60 * 1_000;

function memoryStorage(): Storage {
  const items = new Map<string, string>();
  return {
    get length() {
      return items.size;
    },
    clear: () => items.clear(),
    key: (index) => [...items.keys()][index] ?? null,
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => void items.set(key, value),
    removeItem: (key) => void items.delete(key),
  };
}

const storage = memoryStorage();
// Loading the modules asks the shell a few questions; none of the answers matter here.
const flushLocalStorage = vi.fn(async () => {});
const desktopBridgeStub = new Proxy(
  {},
  { get: (_, name) => (name === "flushLocalStorage" ? flushLocalStorage : () => null) },
);

/** A page as the app loads it: every module starts fresh, and only the storage is shared. */
async function openPage(desktop = true) {
  vi.resetModules();
  const page = Object.assign(new EventTarget(), {
    localStorage: storage,
    ...(desktop ? { desktopBridge: desktopBridgeStub } : {}),
  });
  vi.stubGlobal("window", page);
  await import("./fileSaveSessions");
  const state = await import("./projectFilesQueryState");
  const { fileDraftStorage } = await import("./fileDraftStorage");
  return {
    ...state,
    fileDraftStorage,
    leave: () => page.dispatchEvent(new Event("beforeunload", { cancelable: true })),
  };
}

describe("file drafts across pages", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  });
  afterEach(() => {
    storage.clear();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("brings back a draft that waits for the person's choice after the desktop window closes", async () => {
    const page = await openPage();
    page.setProjectFileQueryData(...file, "mine", "on disk");
    page.updateUnsavedProjectFile(...file, { changedOnDisk: true });
    page.leave();

    expect((await openPage()).getUnsavedProjectFile(...file)).toMatchObject({
      data: { contents: "mine" },
      changedOnDisk: true,
      replaces: [fileContentRevision("on disk")],
    });
  });

  it("brings back the newest stored text when the app is killed", async () => {
    const page = await openPage();
    page.setProjectFileQueryData(...file, "m", "on disk");
    await vi.advanceTimersByTimeAsync(600);
    page.setProjectFileQueryData(...file, "mi", "m");
    await vi.advanceTimersByTimeAsync(600);
    page.setProjectFileQueryData(...file, "mine", "mi");
    flushLocalStorage.mockClear();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(flushLocalStorage).toHaveBeenCalledOnce();

    expect((await openPage()).getUnsavedProjectFile(...file)?.data.contents).toBe("mine");
  });

  it("asks again when the app closes before a decided save has an answer", async () => {
    const page = await openPage();
    page.setProjectFileQueryData(...file, "mine", "on disk");
    page.updateUnsavedProjectFile(...file, { changedOnDisk: true, replaces: null });
    page.leave();

    expect((await openPage()).getUnsavedProjectFile(...file)).toMatchObject({
      changedOnDisk: true,
      replaces: [],
    });
  });

  it("never stores text that saves at once, and removes stored text once saved or dropped", async () => {
    const page = await openPage();
    page.setProjectFileQueryData(...file, "quick", "on disk");
    page.confirmProjectFileQueryData(...file, "quick");
    await vi.advanceTimersByTimeAsync(5_000);
    page.leave();
    expect(storage.length).toBe(0);

    page.setProjectFileQueryData(...file, "slow", "quick");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(storage.length).toBe(1);
    page.confirmProjectFileQueryData(...file, "slow");
    expect(storage.length).toBe(0);

    page.setProjectFileQueryData(...file, "dropped", "slow");
    await vi.advanceTimersByTimeAsync(1_000);
    page.clearProjectFileQueryData(...file);
    page.leave();
    expect(storage.length).toBe(0);
  });

  it("drops a draft after 14 days even when the app starts daily, and unreadable ones at once", async () => {
    const page = await openPage();
    page.setProjectFileQueryData(...file, "mine", "on disk");
    page.leave();
    vi.setSystemTime(Date.now() + 13 * DAY_MS);
    const later = await openPage();
    expect(later.getUnsavedProjectFile(...file)).not.toBeNull();
    later.leave();

    storage.setItem("t3code:file-draft:v1:broken", "{");
    storage.setItem("other", "kept");
    vi.setSystemTime(Date.now() + 2 * DAY_MS);
    expect((await openPage()).getUnsavedProjectFile(...file)).toBeNull();
    expect([storage.length, storage.getItem("other")]).toEqual([1, "kept"]);
  });

  it("forgets the drafts of a removed environment", async () => {
    const page = await openPage();
    const other = EnvironmentId.make("environment-other");
    page.setProjectFileQueryData(...file, "stored", "on disk");
    page.setProjectFileQueryData(other, cwd, "notes.md", "other", "on disk");
    await vi.advanceTimersByTimeAsync(1_000);
    page.setProjectFileQueryData(environmentId, cwd, "waiting.md", "waiting", "on disk");
    page.fileDraftStorage?.clearEnvironment(environmentId);
    page.leave();

    const next = await openPage();
    expect(next.getUnsavedProjectFile(...file)).toBeNull();
    expect(next.getUnsavedProjectFile(environmentId, cwd, "waiting.md")).toBeNull();
    expect(next.getUnsavedProjectFile(other, cwd, "notes.md")).not.toBeNull();
  });

  it("leaves room for message drafts", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const page = await openPage();
    const text = "x".repeat(1024 * 1024);
    for (const name of ["a", "b", "c"]) {
      page.setProjectFileQueryData(environmentId, cwd, name, text, "on disk");
    }
    page.leave();
    expect(storage.length).toBe(2);
  });

  it("stores nothing in a browser, where the page asks instead", async () => {
    const page = await openPage(false);
    page.setProjectFileQueryData(...file, "mine", "on disk");
    page.updateUnsavedProjectFile(...file, { changedOnDisk: true });
    await vi.advanceTimersByTimeAsync(5_000);
    page.leave();
    expect(storage.length).toBe(0);
  });
});
