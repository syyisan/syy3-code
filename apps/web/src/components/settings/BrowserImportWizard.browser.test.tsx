import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

// Pick an app language whose grouping differs from the browser's, so the browser locale cannot pass.
const [locale, expected] =
  new Intl.NumberFormat().format(1234) === "1.234" ? ["en", "1,234"] : ["de", "1.234"];
vi.mock(import("~/i18n/I18nProvider"), async (original) => ({
  ...(await original()),
  useFormattingLocale: () => locale,
}));

import { render } from "../../../test/render";
import "~/index.css";
import { BrowserImportWizard } from "./BrowserImportWizard";

it.each([
  { imported: 1234, skipped: 0, text: `Imported ${expected} cookies` },
  { imported: 0, skipped: 1234, text: `Skipped ${expected} cookies` },
  { imported: 1, skipped: 1234, text: `Added to Work for Laptop. ${expected} cookies skipped.` },
])(
  "groups cookie counts in the app language, not the browser's: $text",
  async ({ imported, skipped, text }) => {
    await using _screen = await render(
      <BrowserImportWizard
        source={{
          id: "chrome",
          name: "Chrome",
          profiles: [{ directory: "Default", name: "Personal", cookieCount: 1234 }],
        }}
        destinationEnvironmentName="Laptop"
        targetProfiles={[]}
        canCreateProfile
        onImport={async () => ({
          kind: "imported",
          imported,
          skipped,
          skippedDomains: [],
          targetName: "Work",
        })}
        onRefreshSource={async () => undefined}
        onOpenFullDiskAccessSettings={() => {}}
        onClose={() => {}}
      />,
    );
    await expect.element(page.getByText(`${expected} cookies`, { exact: true })).toBeVisible();

    await userEvent.click(page.getByRole("button", { name: /^Import/ }));

    await expect.element(page.getByText(text)).toBeVisible();
  },
);
