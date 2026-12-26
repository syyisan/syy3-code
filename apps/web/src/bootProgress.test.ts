import { expect, it } from "vite-plus/test";

import indexHtml from "../index.html?raw";

type Progress = { current: number; total: number; long: boolean };

/** Runs the splash script on fake elements and a hand-driven clock. */
function runProgressScript(connecting: string | undefined) {
  const script = [...indexHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    .map((match) => match[1]!)
    .find((source) => source.includes("getDatabaseMigrationProgress"))!;
  const announced: string[] = [];
  const element = () => ({
    hidden: false,
    isConnected: true,
    textContent: "",
    style: {} as Record<string, string>,
    dataset: {} as Record<string, string | undefined>,
  });
  const elements = new Map<string, ReturnType<typeof element>>();
  const byId = (id: string) => {
    let found = elements.get(id);
    if (!found) elements.set(id, (found = element()));
    return found;
  };
  // The count is the live region, so every write to it is read aloud.
  let count = "";
  Object.defineProperty(byId("boot-shell-progress-count"), "textContent", {
    get: () => count,
    set: (value: string) => announced.push((count = value)),
  });
  const panel = byId("boot-shell-progress");
  panel.hidden = true;
  if (connecting !== undefined) panel.dataset.connecting = connecting;

  let now = 0;
  let progress: Progress | null = null;
  let next: (() => Promise<void>) | undefined;
  const delays: number[] = [];
  new Function("window", "document", "performance", "Date", "setTimeout", script)(
    { desktopBridge: { getDatabaseMigrationProgress: async () => progress } },
    { getElementById: byId },
    { now: () => now },
    { now: () => now },
    (callback: () => Promise<void>, delay: number) => {
      delays.push(delay);
      next = callback;
    },
  );
  return {
    announced,
    delays,
    panel,
    async at(ms: number, value: Progress | null = null) {
      now = ms;
      progress = value;
      const tick = next;
      next = undefined;
      await tick?.();
      return {
        shown: !panel.hidden,
        track: !byId("boot-shell-progress-track").hidden,
        clock: byId("boot-shell-progress-elapsed").textContent,
      };
    },
    isWaiting: () => next !== undefined,
  };
}

it("counts the seconds spent waiting for the backend and announces the wait once", async () => {
  const splash = runProgressScript("Connecting to environment");
  await Promise.resolve();
  expect(await splash.at(4_000)).toMatchObject({ shown: false });
  expect(await splash.at(5_000)).toEqual({ shown: true, track: false, clock: " · 0:05" });
  expect(await splash.at(65_000)).toEqual({ shown: true, track: false, clock: " · 1:05" });
  expect(splash.announced).toEqual(["Connecting to environment"]);
  expect(new Set(splash.delays)).toEqual(new Set([1_000]));

  // The app or the startup error replaced the splash.
  splash.panel.isConnected = false;
  await splash.at(66_000);
  expect(splash.isWaiting()).toBe(false);
});

it("shows the database upgrade steps before and after waiting", async () => {
  const splash = runProgressScript("Connecting to environment");
  await Promise.resolve();
  await splash.at(6_000);
  expect(await splash.at(7_000, { current: 1, total: 2, long: false })).toMatchObject({
    shown: true,
    track: true,
  });
  expect(await splash.at(8_000)).toMatchObject({ shown: true, track: false });
  expect(splash.announced).toEqual([
    "Connecting to environment",
    "Step 1 of 2",
    "Connecting to environment",
  ]);
});

it("stays quiet when no local backend is expected", async () => {
  const splash = runProgressScript(undefined);
  await Promise.resolve();
  expect(await splash.at(60_000)).toMatchObject({ shown: false });
});
