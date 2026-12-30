import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { createRef } from "react";
import { flushSync } from "react-dom";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";

it("remeasures an image row when it returns to its observed size between frames", async () => {
  const list = createRef<LegendListRef>();
  const image = createRef<HTMLDivElement>();
  const rows = ["image", "reply"];
  await using screen = await render(
    <LegendList
      ref={list}
      style={{ height: 300, width: 400 }}
      data={rows}
      estimatedItemSize={100}
      recycleItems={false}
      renderItem={({ item }) =>
        item === "image" ? <div ref={image} style={{ height: 150 }} /> : <div>Reply</div>
      }
    />,
    { router: false },
  );
  const measuredHeight = () => list.current?.getState().sizeAtIndex(0);
  await vi.waitFor(() => expect(measuredHeight()).toBe(150));
  // Deliver the initial size to ResizeObserver before a synchronous measurement sees it shrink.
  await new Promise<void>((resolve) => {
    const observer = new ResizeObserver(() => {
      observer.disconnect();
      resolve();
    });
    observer.observe(image.current!);
  });

  await act(() => {
    image.current!.style.height = "50px";
    flushSync(() => list.current!.clearCaches({ mode: "sizes" }));
    expect(measuredHeight()).toBe(50);
    image.current!.style.height = "150px";
  });

  await vi.waitFor(() => expect(measuredHeight()).toBe(150));
  expect(screen.getByText("Reply").element().getBoundingClientRect().top).toBeGreaterThanOrEqual(
    image.current!.getBoundingClientRect().bottom,
  );
});
