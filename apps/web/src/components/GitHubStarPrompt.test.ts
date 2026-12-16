import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import type { toastManager } from "./ui/toast";

const { add, update, openExternal, commands, starred, page } = vi.hoisted(() => ({
  add: vi.fn<typeof toastManager.add>(),
  update: vi.fn<typeof toastManager.update>(),
  openExternal: vi.fn(async (_url: string) => {}),
  commands: { checkStarred: {}, star: {} },
  starred: { value: false, failed: false, starWorks: true, duringCheck: () => {} },
  page: {
    focused: true,
    activeElement: null as { matches: (selector: string) => boolean } | null,
    events: new EventTarget(),
  },
}));
vi.mock("./ui/toast", () => ({ toastManager: { add, update, close: vi.fn() } }));
vi.mock("../localApi", () => ({ readLocalApi: () => ({ shell: { openExternal } }) }));
vi.mock("../rpc/atomRegistry", () => ({ appAtomRegistry: {} }));
vi.mock("../state/sourceControl", () => ({ sourceControlEnvironment: commands }));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({
  runAtomCommand: async (_registry: unknown, command: unknown) => {
    if (command === commands.star) return { _tag: "Success", value: starred.starWorks };
    starred.duringCheck();
    return starred.failed ? { _tag: "Failure" } : { _tag: "Success", value: starred.value };
  },
}));

const environmentId = EnvironmentId.make("environment-1");
const IDLE_MS = 30_000;

function setup({ sent = 0, writable = true, alreadyStarred = false } = {}) {
  add.mockReset();
  update.mockReset();
  openExternal.mockClear();
  starred.value = alreadyStarred;
  starred.failed = false;
  starred.starWorks = true;
  starred.duringCheck = () => {};
  page.focused = true;
  page.activeElement = null;
  page.events = new EventTarget();
  const store = new Map([["t3code:github-star-prompt:sent", String(sent)]]);
  vi.stubGlobal("document", {
    hasFocus: () => page.focused,
    get activeElement() {
      return page.activeElement;
    },
  });
  vi.stubGlobal("window", {
    addEventListener: page.events.addEventListener.bind(page.events),
    removeEventListener: page.events.removeEventListener.bind(page.events),
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (!writable) throw new Error("QuotaExceededError");
        store.set(key, value);
      },
    },
  });
  return store;
}

// A fresh module import stands in for an app reload; storage survives it.
async function startSession() {
  vi.resetModules();
  const session = await import("./GitHubStarPrompt");
  return {
    // Sends a prompt, then leaves the page idle long enough to ask.
    send: async () => {
      const sent = session.recordPromptSent(environmentId);
      await vi.advanceTimersByTimeAsync(IDLE_MS);
      await sent;
    },
    sendWithoutWaiting: () => void session.recordPromptSent(environmentId),
  };
}

describe("recordPromptSent", () => {
  vi.useFakeTimers();

  it("never checks GitHub star status or shows the star prompt", async () => {
    const store = setup({ sent: 5 });
    const checkSpy = vi.fn();
    starred.duringCheck = checkSpy;

    const session = await startSession();
    for (let sent = 0; sent < 10; sent++) {
      await session.send();
    }

    expect(checkSpy).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();
    expect(store.get("t3code:github-star-prompt:sent")).toBe("5");
    vi.unstubAllGlobals();
  });
});
