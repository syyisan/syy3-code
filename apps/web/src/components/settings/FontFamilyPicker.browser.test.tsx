import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";

vi.hoisted(() => {
  Object.defineProperty(window, "queryLocalFonts", { configurable: true, value: async () => [] });
});
vi.mock("../../appearanceFonts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../appearanceFonts")>()),
  queryInstalledFontFamilies: async () => ({
    status: "granted",
    families: ["Arial", "Café Grotesk"],
  }),
}));
import { discoverInstalledFonts, FontFamilyPicker } from "./FontFamilyPicker";

it("finds fonts typed with or without accents", async () => {
  discoverInstalledFonts();
  await using _screen = await render(
    <FontFamilyPicker
      ariaLabel="Font"
      defaultFamily="Inter"
      selectedFamily=""
      onSelect={vi.fn()}
    />,
  );
  await page.getByRole("combobox", { name: "Font" }).click();
  await expect.element(page.getByRole("option", { name: "Arial" })).toBeVisible();

  const search = page.getByPlaceholder("Search fonts…");
  await search.fill("cafe");
  await expect.element(page.getByRole("option", { name: "Café Grotesk" })).toBeVisible();
  await expect.element(page.getByRole("option", { name: "Arial" })).not.toBeInTheDocument();

  await search.fill("défault");
  await expect.element(page.getByRole("option", { name: /^Inter/ })).toBeVisible();
});
