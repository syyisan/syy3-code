import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  broadcastSafeText,
  hostNames,
  redactPrivateText,
  rememberPrivateNames,
  setBroadcastMask,
  startBroadcastMask,
  subscribeBroadcastMask,
} from "./broadcastMask";

describe("private text by its shape", () => {
  it.each([
    ["mail demo@example.org now", "mail ••• now"],
    ["http://192.0.2.7:3773/pair", "http://•••:3773/pair"],
    ["box.tail1234.ts.net is up", "••• is up"],
    ["open http://studio.local:3773", "open http://•••:3773"],
    ["alice@studio:~/work$ ls", "•••:~/work$ ls"],
    ["[alice@studio work]$ ls", "[••• work]$ ls"],
    ["key sk-ant-api03-fakeSecret", "key •••"],
    ["https://app.example/pair#token=ABCDEF123456", "https://app.example/pair#•••"],
    ["/home/alice/work/app", "/home/•••/work/app"],
    ["/Users/alice", "/Users/•••"],
    ["C:\\Users\\Alice Doe\\app", "C:\\Users\\•••\\app"],
    ['"C:\\\\Users\\\\alice\\\\app"', '"C:\\\\Users\\\\•••\\\\app"'],
    ["\\\\wsl.localhost\\Ubuntu\\home\\alice\\app", "\\\\wsl.localhost\\Ubuntu\\home\\•••\\app"],
    ["file:///home/alice/app", "file:///home/•••/app"],
    ["spent $1.2K today", "spent ••• today"],
  ])("hides %s", (text, shown) => {
    expect(redactPrivateText(text)).toBe(shown);
  });

  it.each([
    "edit .env.local and settings.local.json",
    "GET /users/42",
    "npm i @scope/pkg react@18.3.1",
    "git push origin main",
    "src/home/page.tsx",
  ])("leaves %s", (text) => {
    expect(redactPrivateText(text)).toBe(text);
  });
});

describe("private names", () => {
  beforeEach(() => {
    setBroadcastMask(false);
  });

  it("hides a machine, account or user name as a word of its own", () => {
    rememberPrivateNames(["studio", "studio-mini", "自宅サーバー", "Work (EU)", "ab", "Codex"]);
    expect(redactPrivateText("studio studio-mini studios")).toBe("••• ••• studios");
    expect(redactPrivateText("今は自宅サーバーで実行")).toBe("今は•••で実行");
    expect(redactPrivateText("signed in as Work (EU)")).toBe("signed in as •••");
    // Too short, or the product's own name.
    expect(redactPrivateText("ab Codex")).toBe("ab Codex");
  });

  it("reads the machine's name out of its host name", () => {
    rememberPrivateNames(hostNames("Atelier.example.net"));
    expect(redactPrivateText("Atelier and atelier.example.net")).toBe("••• and •••");
    expect(hostNames("192.0.2.7")).toEqual([]);
  });

  it("changes text only while broadcasting, and says when to look again", () => {
    const changed = vi.fn();
    const unsubscribe = subscribeBroadcastMask(changed);
    expect(broadcastSafeText("Open on observatory")).toBe("Open on observatory");
    startBroadcastMask();
    expect(changed).toHaveBeenCalledTimes(1);
    rememberPrivateNames(["observatory"]);
    expect(changed).toHaveBeenCalledTimes(2);
    rememberPrivateNames(["observatory"]);
    expect(changed).toHaveBeenCalledTimes(2);
    expect(broadcastSafeText("Open on observatory")).toBe("Open on •••");
    unsubscribe();
  });
});
