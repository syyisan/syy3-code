import type { CodeViewScrollTarget } from "@pierre/diffs";
import { useEffect } from "react";
import { expect, it } from "vite-plus/test";

import { act, render } from "../../../test/render";
import { useCodeViewFileReveal } from "./useCodeViewFileReveal";

it("reveals a file whose patch loads off screen, which the viewer never draws", async () => {
  const scrolls: CodeViewScrollTarget[] = [];
  const instance = {};
  const reveals: Array<ReturnType<typeof useCodeViewFileReveal>> = [];

  function Probe({ loaded }: { loaded: boolean }) {
    const reveal = useCodeViewFileReveal();
    useEffect(() => {
      reveals[0] = reveal;
    }, [reveal]);
    return (
      <div
        ref={(node) => {
          reveal.attach(
            node && {
              getInstance: () => instance,
              getItem: () => (node.dataset.loaded === "true" ? {} : undefined),
              scrollTo: (target: CodeViewScrollTarget) => void scrolls.push(target),
            },
          );
        }}
        data-loaded={loaded}
      />
    );
  }

  // The hook probe does not navigate.
  await using screen = await render(<Probe loaded={false} />, { router: false });
  await act(async () => reveals[0]!.request("a"));
  expect(scrolls).toEqual([]);

  await screen.rerender(<Probe loaded />);
  expect(scrolls).toEqual([{ type: "item", id: "a", align: "start" }]);
});
