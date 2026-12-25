import { getTranslationsSnapshot, GTProvider } from "gt-react";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { initializeI18n } from "../../i18n/initializeI18n";
import { StatBlock } from "./DiagnosticsSettings";

it("names diagnostics stat details buttons in the selected language", async () => {
  initializeI18n(() => {});
  const translations = await getTranslationsSnapshot("de");
  await using _screen = await render(
    <GTProvider locale="de" translations={translations}>
      <StatBlock label="Arbeitsspeicher" value="1 GB" tooltip="Gesamter Arbeitsspeicher" />
    </GTProvider>,
  );

  await expect
    .element(page.getByRole("button", { name: /Arbeitsspeicher/ }))
    .toHaveAccessibleName("Details zu Arbeitsspeicher");
});
