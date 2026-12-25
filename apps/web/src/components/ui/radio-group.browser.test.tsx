import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { Radio, RadioGroup } from "./radio-group";

function luminance(...layers: ReadonlyArray<string>) {
  const context = new OffscreenCanvas(1, 1).getContext("2d")!;
  for (const color of layers) {
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
  }
  const [r = 0, g = 0, b = 0] = [...context.getImageData(0, 0, 1, 1).data].map((channel) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

it.each(["light", "dark"])("outlines an unselected radio clearly in %s mode", async (mode) => {
  using stack = new DisposableStack();
  const wasDark = document.documentElement.classList.contains("dark");
  document.documentElement.classList.toggle("dark", mode === "dark");
  stack.defer(() => document.documentElement.classList.toggle("dark", wasDark));
  await using screen = await render(
    <RadioGroup className="bg-background" data-testid="group">
      <Radio value="a" aria-label="Choice" />
    </RadioGroup>,
  );

  const page = getComputedStyle(screen.getByTestId("group").element()).backgroundColor;
  const border = getComputedStyle(
    screen.getByRole("radio", { name: "Choice" }).element(),
  ).borderTopColor;
  const [dim = 0, bright = 0] = [luminance(page), luminance(page, border)].toSorted(
    (a, b) => a - b,
  );
  expect((bright + 0.05) / (dim + 0.05)).toBeGreaterThanOrEqual(3);
});
