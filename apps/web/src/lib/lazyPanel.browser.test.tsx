import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { LoadErrorBoundary } from "../components/LoadErrorBoundary";
import { lazyPanel } from "./lazyPanel";

function Body({ label }: { label: string }) {
  return <p>{label}</p>;
}

it("mounts a preloaded panel in its first commit and loads its code once", async () => {
  const load = vi.fn(async () => ({ default: Body }));
  const Panel = lazyPanel(load);
  Panel.preload();
  await load.mock.results[0]!.value;

  const commits: string[] = [];
  await using _screen = await render(
    <div ref={(node) => void (node && commits.push(node.textContent))}>
      <Panel label="Diff" />
    </div>,
  );

  expect(commits[0]).toBe("Diff");
  expect(load).toHaveBeenCalledTimes(1);
});

it("loads the panel on mount after a failed preload", async () => {
  const load = vi.fn(async () => ({ default: Body })).mockRejectedValueOnce(new Error("offline"));
  const Panel = lazyPanel(load);
  Panel.preload();
  await expect(load.mock.results[0]!.value).rejects.toThrow("offline");

  await using _screen = await render(<Panel label="Files" />);

  await expect.element(page.getByText("Files")).toBeVisible();
  expect(load).toHaveBeenCalledTimes(2);
});

it("keeps the rest of the page when a panel's code fails to load, and retries on reset", async () => {
  using _consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
  const load = vi.fn(async () => ({ default: Body })).mockRejectedValueOnce(new Error("offline"));
  const Panel = lazyPanel(load);
  const view = (visible: boolean) => (
    <>
      <p>Chat</p>
      <LoadErrorBoundary resetKeys={[visible]}>
        <Panel label="Terminal" />
      </LoadErrorBoundary>
    </>
  );
  await using screen = await render(view(true));

  await expect.element(page.getByRole("alert")).toBeVisible();
  await expect.element(page.getByText("Chat")).toBeVisible();

  await screen.rerender(view(false));
  await expect.element(page.getByText("Terminal")).toBeVisible();
});
