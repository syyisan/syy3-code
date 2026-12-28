import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { Button } from "../ui/button";
import { SettingsRow } from "./settingsLayout";

const REASON = "Set by your organization.";

function renderLockedRow(onClick = vi.fn()) {
  return render(
    <>
      <SettingsRow
        title="Port scanning"
        description="Look for dev servers."
        managed={REASON}
        control={<Button onClick={onClick}>Change</Button>}
      />
      <p>Outside</p>
    </>,
  );
}

const tooltip = page.getByText(REASON);

async function tap(element: Element) {
  const frame = window.frameElement?.getBoundingClientRect();
  const box = element.getBoundingClientRect();
  const point = {
    x: (frame?.x ?? 0) + box.x + box.width / 2,
    y: (frame?.y ?? 0) + box.y + box.height / 2,
  };
  const session = cdp();
  await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
  await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

it("shows why a setting is locked when its control is tapped, and closes on a tap elsewhere", async () => {
  const onClick = vi.fn();
  await using screen = await renderLockedRow(onClick);
  const control = screen.getByRole("group", { name: "Port scanning" });
  const pointerTypes: string[] = [];
  control.element().addEventListener("pointerdown", (event) => {
    pointerTypes.push((event as PointerEvent).pointerType);
  });

  await tap(control.element());
  await expect.element(tooltip).toBeVisible();
  expect(pointerTypes).toEqual(["touch"]);
  expect(onClick).not.toHaveBeenCalled();

  await tap(screen.getByText("Outside").element());
  await expect.element(tooltip).not.toBeInTheDocument();
});

it("describes the locked control once and still shows the reason on focus and hover", async () => {
  await using screen = await renderLockedRow();
  const control = screen.getByRole("group", { name: "Port scanning" });
  await expect.element(control).toHaveAccessibleDescription(REASON);

  await userEvent.keyboard("{Tab}");
  await expect.element(control).toHaveFocus();
  await expect.element(tooltip).toBeVisible();
  await expect.element(control).toHaveAccessibleDescription(REASON);
  await userEvent.keyboard("{Escape}");
  await expect.element(tooltip).not.toBeInTheDocument();

  await control.hover();
  await expect.element(tooltip).toBeVisible();
  await screen.getByText("Outside").hover();
  await expect.element(tooltip).not.toBeInTheDocument();
});
