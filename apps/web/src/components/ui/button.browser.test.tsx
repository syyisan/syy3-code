import "~/index.css";
import { ArrowRightIcon } from "lucide-react";
import { expect, it } from "vite-plus/test";
import { render } from "../../../test/render";
import { Button } from "./button";

it("leaves room between icons and labels in small buttons", async () => {
  await using screen = await render(
    <div>
      {(["compact", "micro", "xs"] as const).map((size) => (
        <Button key={size} size={size}>
          <ArrowRightIcon aria-hidden />
          <span>{size}</span>
        </Button>
      ))}
    </div>,
  );
  for (const size of ["compact", "micro", "xs"]) {
    const label = screen.getByText(size, { exact: true }).element();
    const icon = label.parentElement!.querySelector("svg")!;
    expect(
      label.getBoundingClientRect().left - icon.getBoundingClientRect().right,
    ).toBeGreaterThanOrEqual(4);
  }
});
