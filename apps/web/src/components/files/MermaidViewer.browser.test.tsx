import { expect, it, vi } from "vite-plus/test";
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
    await vi.waitFor(() =>
      expect(screen.container.querySelector("svg[aria-roledescription]")).not.toBeNull(),
    );
    // Clicking the drawing expands it; the space around it only takes focus.
    const viewer = screen.container.firstElementChild as HTMLElement;
    viewer.style.padding = "24px";
    await userEvent.click(viewer, { position: { x: 4, y: 4 } });
    await userEvent.keyboard(" ");
    expect(redirected).toEqual([false]);
  } finally {
    window.removeEventListener("keydown", onKeyDown);
  }
});
