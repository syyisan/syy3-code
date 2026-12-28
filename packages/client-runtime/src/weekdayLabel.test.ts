import { expect, it, vi } from "vite-plus/test";

import { weekdayShortLabel } from "./weekdayLabel.ts";

it("names each weekday in the asked language and builds one formatter per language", () => {
  const DateTimeFormat = Intl.DateTimeFormat;
  const created = vi.spyOn(Intl, "DateTimeFormat").mockImplementation(function (locale, options) {
    return new DateTimeFormat(locale, options);
  } as typeof Intl.DateTimeFormat);
  try {
    const week = [0, 1, 2, 3, 4, 5, 6];
    expect(week.map((day) => weekdayShortLabel(day, "en"))).toEqual([
      "Sun",
      "Mon",
      "Tue",
      "Wed",
      "Thu",
      "Fri",
      "Sat",
    ]);
    expect(week.map((day) => weekdayShortLabel(day, "ja")).join("")).toBe("日月火水木金土");
    expect(created).toHaveBeenCalledTimes(2);
  } finally {
    created.mockRestore();
  }
});
