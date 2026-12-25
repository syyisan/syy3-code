import css from "~/index.css?inline";
import { expect, it } from "vite-plus/test";
import { render } from "../../../test/render";
import { useResizableWidth } from "~/hooks/useResizableWidth";
import { RightPanelResizeHandle } from "./RightPanelResizeHandle";

function Panel() {
  const { handlers } = useResizableWidth({
    storageKey: "resize-touch-test",
    defaultWidth: 300,
    minWidth: 200,
    maxWidth: 500,
    edge: "left",
  });
  return (
    <>
      <style>{css.replaceAll("(any-pointer: coarse)", "(width >= 0px)")}</style>
      <div className="relative ml-16 h-32 w-48" data-testid="panel">
        <RightPanelResizeHandle handlers={handlers} label="Resize panel" />
      </div>
    </>
  );
}

it("keeps the handle's touch target inside the panel", async () => {
  await using screen = await render(<Panel />);
  const handle = screen.getByRole("separator", { name: "Resize panel" }).element();
  const panel = screen.getByTestId("panel").element();
  expect(handle.getBoundingClientRect().left).toBe(panel.getBoundingClientRect().left);
});
