import { EnvironmentId } from "@t3tools/contracts";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

import { copyFileToClipboard, useFileCopy } from "./useFileCopy";

const state = vi.hoisted(() => ({
  fileUrl: null as ((cwd: string, path: string) => Promise<string>) | null,
  copy: vi.fn(),
  toasts: { add: vi.fn((toast: { id?: string }) => toast.id ?? "progress"), close: vi.fn() },
}));

vi.mock("./useFileUrl", () => ({ useFileUrl: () => state.fileUrl }));
vi.mock("~/state/primaryEnvironment", () => ({ readHostEnvironmentId: () => "this-computer" }));
vi.mock("../ui/toast", () => ({ toastManager: state.toasts }));

const remote = EnvironmentId.make("remote");
const shown = () => state.toasts.add.mock.calls.map(([toast]) => toast);

beforeEach(() => {
  state.fileUrl = async (_cwd, path) => `https://remote.test${path}`;
  state.copy.mockReset().mockResolvedValue("copied");
  state.toasts.add.mockClear();
  state.toasts.close.mockClear();
  vi.stubGlobal("window", { desktopBridge: { copyFile: state.copy } });
});
afterEach(() => vi.unstubAllGlobals());

it("is offered only by a desktop app that can copy, for files the connection may read", () => {
  expect(useFileCopy(remote)).not.toBeNull();
  state.fileUrl = null;
  expect(useFileCopy(remote)).toBeNull();
  state.fileUrl = async () => "";
  vi.stubGlobal("window", { desktopBridge: {} });
  expect(useFileCopy(remote)).toBeNull();
  vi.stubGlobal("window", {});
  expect(useFileCopy(remote)).toBeNull();
});

it("sends the file's place and a URL for it, and turns its progress into the result", async () => {
  useFileCopy(remote)!("/repo", "docs/a.pdf");
  await vi.waitFor(() => expect(state.toasts.add).toHaveBeenCalledTimes(2));
  expect(state.copy).toHaveBeenCalledWith({
    environmentId: remote,
    path: "/repo/docs/a.pdf",
    url: "https://remote.testdocs/a.pdf",
    name: "a.pdf",
  });
  expect(shown()).toEqual([
    expect.objectContaining({ type: "loading" }),
    expect.objectContaining({ id: "progress", type: "success", description: "a.pdf" }),
  ]);
});

const source = async () => ({ path: null, url: "https://remote.test/a", name: "a" });

it("says why a copy failed", async () => {
  state.copy.mockResolvedValue("too-large");
  await copyFileToClipboard(remote, source);
  expect(shown().at(-1)).toMatchObject({
    type: "error",
    description: "This file is too large to copy. The limit is 2 GB.",
  });
});

it("drops an older copy whose file resolves after a newer one", async () => {
  const slow = Promise.withResolvers<Awaited<ReturnType<typeof source>>>();
  const older = copyFileToClipboard(remote, () => slow.promise);
  await copyFileToClipboard(remote, source);
  slow.resolve(await source());
  await older;
  expect(state.copy).toHaveBeenCalledOnce();
  expect(state.toasts.close).toHaveBeenCalledOnce();
  expect(shown().filter((toast) => "type" in toast && toast.type === "error")).toEqual([]);
});
