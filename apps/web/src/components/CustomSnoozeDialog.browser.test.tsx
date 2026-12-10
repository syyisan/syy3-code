import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "../index.css";
import { render } from "../../test/render";

const state = vi.hoisted(() => ({ locale: "en-US" }));

vi.mock(import("../i18n/I18nProvider"), async (original) => ({
  ...(await original()),
  useFormattingLocale: () => state.locale,
}));

import { CustomSnoozeDialogHost, requestCustomSnooze } from "./CustomSnoozeDialog";

async function openDuration(locale: string) {
  state.locale = locale;
  const screen = await render(<CustomSnoozeDialogHost />);
  const answered = vi.fn<(until: string | null) => void>();
  void requestCustomSnooze().then((choice) => answered(choice?.snoozedUntil ?? null));
  await userEvent.click(page.getByRole("button", { name: "Duration" }));
  return {
    answered,
    amount: page.getByRole("textbox", { name: "Snooze for" }),
    submit: page.getByRole("button", { name: "Snooze", exact: true }),
    [Symbol.asyncDispose]: () => screen[Symbol.asyncDispose](),
  };
}

it("refuses a duration it cannot read instead of using the last one", async () => {
  await using dialog = await openDuration("en-US");
  await userEvent.fill(dialog.amount, "3");
  await userEvent.fill(dialog.amount, "-");
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByRole("alert")).toHaveTextContent("Enter a positive duration.");
  expect(dialog.answered).not.toHaveBeenCalled();
});

it("reads a decimal comma in a language that writes one", async () => {
  vi.setSystemTime(new Date("2026-09-14T12:00:00.000Z"));
  try {
    await using dialog = await openDuration("de-DE");
    await userEvent.fill(dialog.amount, "1,5");
    await userEvent.click(dialog.submit);
    await vi.waitFor(() =>
      expect(dialog.answered).toHaveBeenCalledExactlyOnceWith("2026-09-14T13:30:00.000Z"),
    );
  } finally {
    vi.useRealTimers();
  }
});
