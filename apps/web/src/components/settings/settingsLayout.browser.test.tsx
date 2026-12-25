import { expect, it } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { SettingsRow } from "./settingsLayout";

it("puts a setting's reset beside its title and reserves no space without one", async () => {
  await using screen = await render(
    <>
      <SettingsRow title="Changed" description="" resetAction={<button>Reset</button>} />
      <SettingsRow title="Unchanged" description="" />
    </>,
  );

  const changed = screen.getByRole("heading", { name: "Changed", exact: true });
  await expect.element(changed).toBeVisible();
  const reset = screen.getByRole("button", { name: "Reset" }).element();
  expect(changed.element().nextElementSibling?.contains(reset)).toBe(true);
  const unchanged = screen.getByRole("heading", { name: "Unchanged", exact: true });
  expect(unchanged.element().nextElementSibling).toBeNull();
});
