import { expect, it, vi } from "vite-plus/test";

import { openTestPopout } from "../../../test/popoutWindow";
import { act, render } from "../../../test/render";
import { handleMarkdownFragmentClick } from "./markdownFragments";

it("scrolls to a heading of another message in the same thread pop-out", async () => {
  using popout = openTestPopout();
  await using _screen = await render(
    popout.draw(
      <>
        <div className="chat-markdown">
          <a href="#plan" onClick={(event) => handleMarkdownFragmentClick(event, "#plan")}>
            Plan
          </a>
        </div>
        <div className="chat-markdown">
          <h2 id="user-content-plan">Plan</h2>
        </div>
      </>,
    ),
  );
  const scrollIntoView = vi.fn();
  popout.document.querySelector("h2")!.scrollIntoView = scrollIntoView;

  await act(async () => popout.document.querySelector("a")!.click());

  expect(scrollIntoView).toHaveBeenCalledOnce();
});
