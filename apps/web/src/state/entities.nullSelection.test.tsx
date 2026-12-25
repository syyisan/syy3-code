import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vite-plus/test";

import { useQuietThreadVisibleTurnItemsValue, useThreadStructureValue } from "./entities";

it("gives each hook its own empty value when both use one selector without a thread", () => {
  const select = (value: unknown) => (value === null ? "no structure" : "no rows");
  function Reader() {
    const structure = useThreadStructureValue(null, select);
    const rows = useQuietThreadVisibleTurnItemsValue(null, select);
    return `${structure}, ${rows}`;
  }
  expect(renderToStaticMarkup(<Reader />)).toBe("no structure, no rows");
});
