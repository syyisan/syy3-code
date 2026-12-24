import { expect, it } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { shouldTypeToFocusComposer } from "../chat/composerFocusRedirect";
import MermaidViewer from "./MermaidViewer";

it("keeps Space for paging a clicked diagram instead of typing it into the composer", async () => {
  await using screen = await render(<MermaidViewer text={"flowchart TD\nA --> B"} />, {
    router: false,
  });
  const redirected: boolean[] = [];
  const onKeyDown = (event: KeyboardEvent) => redirected.push(shouldTypeToFocusComposer(event));
  window.addEventListener("keydown", onKeyDown);
  try {
    const viewer = screen.container.firstElementChild!;
    await userEvent.click(viewer, { position: { x: 2, y: 2 } });
    expect(viewer.contains(document.activeElement)).toBe(true);
    await userEvent.keyboard(" ");
    expect(redirected).toEqual([false]);
  } finally {
    window.removeEventListener("keydown", onKeyDown);
  }
});
