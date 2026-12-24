import { useState } from "react";
import { expect, it } from "vite-plus/test";

import "../../index.css";
import { render } from "../../../test/render";
import { WizardPanel } from "./wizard";

function Steps() {
  const [tall, setTall] = useState(false);
  return (
    <div className="grid grid-rows-[minmax(0,1fr)]" style={{ height: 200, width: 300 }}>
      <WizardPanel>
        <button type="button" onClick={() => setTall(true)}>
          Next step
        </button>
        <div style={{ height: tall ? 600 : 20 }} />
      </WizardPanel>
    </div>
  );
}

it("shows a scrollbar when the next step is taller than the panel", async () => {
  await using screen = await render(<Steps />);
  const viewport = screen.container.querySelector("[data-slot=scroll-area-viewport]");
  expect(viewport).not.toBeNull();
  expect(viewport!.hasAttribute("data-has-overflow-y")).toBe(false);

  await screen.getByRole("button", { name: "Next step" }).click();
  await expect.poll(() => viewport!.hasAttribute("data-has-overflow-y")).toBe(true);
});
