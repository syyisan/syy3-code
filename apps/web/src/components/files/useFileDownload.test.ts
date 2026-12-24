import { EnvironmentId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { useFileDownload } from "./useFileDownload";

const state = vi.hoisted(() => ({
  canRead: true,
  hostEnvironmentId: null as string | null,
  createUrl: vi.fn(async () => ({
    _tag: "Success",
    value: { relativeUrl: "/api/assets/t/a.zip" },
  })),
  download: vi.fn(async () => {}),
  toasts: { add: vi.fn((toast: { id?: string }) => toast.id ?? "progress"), close: vi.fn() },
}));

vi.mock("gt-react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("gt-react")>()),
  useGT: () => (text: string) => text,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  useEnvironmentScope: () => state.canRead,
  readPreparedConnection: () => ({ httpBaseUrl: "https://host.example/" }) as never,
}));
vi.mock(import("~/state/primaryEnvironment"), async (original) => ({
  ...(await original()),
  readHostEnvironmentId: () => state.hostEnvironmentId,
}));
vi.mock("~/state/use-atom-query-runner", () => ({ useAtomQueryRunner: () => state.createUrl }));
vi.mock("../media/mediaContent", () => ({ downloadMedia: state.download }));

vi.mock("../ui/toast", () => ({ toastManager: state.toasts }));

const environmentId = EnvironmentId.make("env");

it("saves the host file through an attachment asset URL, and only with file access", async () => {
  const downloaded = Promise.withResolvers<void>();
  state.download.mockImplementationOnce(async () => downloaded.resolve());
  useFileDownload(environmentId)!("/repo", Promise.resolve("/repo/dist/a.zip"));
  await downloaded.promise;
  expect(state.download).toHaveBeenCalledWith("https://host.example/api/assets/t/a.zip", "a.zip");
  expect(state.createUrl).toHaveBeenCalledWith({
    environmentId,
    input: {
      resource: {
        _tag: "draft-workspace-file",
        cwd: "/repo",
        path: "/repo/dist/a.zip",
        disposition: "attachment",
      },
    },
  });
  state.canRead = false;
  expect(useFileDownload(environmentId)).toBeNull();
});

it.each([
  { name: "a quick save shows nothing", waitMs: 299, fails: false, shown: [], closed: 0 },
  { name: "a quick failure shows only the error", waitMs: 299, fails: true, shown: [undefined] },
  { name: "a slow save closes its progress", waitMs: 300, fails: false, shown: [], closed: 1 },
  { name: "a slow failure replaces its progress", waitMs: 300, fails: true, shown: ["progress"] },
])("on this computer, $name", async ({ waitMs, fails, shown, closed = 0 }) => {
  vi.useFakeTimers();
  using _timers = { [Symbol.dispose]: () => vi.useRealTimers() };
  state.canRead = true;
  state.hostEnvironmentId = environmentId;
  state.toasts.add.mockClear();
  state.toasts.close.mockClear();
  const transfer = Promise.withResolvers<void>();
  state.download.mockImplementationOnce(() => transfer.promise);

  useFileDownload(environmentId)!("/repo", "a.zip");
  await vi.advanceTimersByTimeAsync(waitMs);
  const progress = waitMs >= 300 ? [expect.objectContaining({ type: "loading" })] : [];
  expect(state.toasts.add.mock.calls.map(([toast]) => toast)).toEqual(progress);

  if (fails) transfer.reject(new Error("offline"));
  else transfer.resolve();
  // Far past the delay: a settled download must not show its progress late.
  await vi.advanceTimersByTimeAsync(1_000);
  expect(state.toasts.add.mock.calls.map(([toast]) => toast)).toEqual([
    ...progress,
    ...shown.map((id) => expect.objectContaining({ id, type: "error", description: "offline" })),
  ]);
  expect(state.toasts.close.mock.calls).toEqual(closed ? [["progress"]] : []);
});

it("shows progress for another computer's file as soon as you click", async () => {
  state.canRead = true;
  state.hostEnvironmentId = "this-computer";
  state.toasts.add.mockClear();
  state.toasts.close.mockClear();
  const transfer = Promise.withResolvers<void>();
  state.download.mockImplementationOnce(() => transfer.promise);

  useFileDownload(environmentId)!("/repo", "a.zip");
  expect(state.toasts.add.mock.calls).toEqual([[expect.objectContaining({ type: "loading" })]]);

  transfer.resolve();
  await vi.waitFor(() => expect(state.toasts.close.mock.calls).toEqual([["progress"]]));
});
