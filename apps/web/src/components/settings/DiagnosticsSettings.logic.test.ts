import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  formatDiagnosticsDuration,
  formatProcessName,
  formatShortProcessName,
} from "./DiagnosticsSettings.logic";

const runtime = vi.hoisted(() => ({ formattingLocale: "en" as string | undefined }));
vi.mock("../../i18n/runtime", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../i18n/runtime")>()),
  getFormattingLocale: () => runtime.formattingLocale,
}));

afterEach(() => {
  runtime.formattingLocale = "en";
});

describe("formatDiagnosticsDuration", () => {
  it("uses the app language's decimal separator and digits", () => {
    runtime.formattingLocale = "de";
    expect(formatDiagnosticsDuration(1_500)).toBe("1,50 s");
    expect(formatDiagnosticsDuration(12_340)).toBe("12,3 s");
    runtime.formattingLocale = "ar-EG";
    expect(formatDiagnosticsDuration(999.4)).toBe("٩٩٩ ms");
  });

  it("prints durations that round up to a second in seconds", () => {
    expect([999.4, 999.6, 1_000].map(formatDiagnosticsDuration)).toEqual(["999 ms", "1 s", "1 s"]);
  });
});

describe("formatProcessName", () => {
  it("keeps spaces in a name and strips arguments from older servers", () => {
    expect(formatProcessName({ command: "Code Helper (GPU)", name: "Code Helper (GPU)" })).toBe(
      "Code Helper (GPU)",
    );
    expect(formatProcessName({ command: "/usr/bin/node server.js" })).toBe("node");
  });
});

describe("formatShortProcessName", () => {
  it.each(["🚀", "🇨🇦", "👩‍💻"])("drops %s whole when the cut runs through it", (cluster) => {
    const prefix = "n".repeat(38);
    expect(formatShortProcessName({ command: `/tmp/${prefix}${cluster}-longer` })).toBe(
      `${prefix}...`,
    );
  });
});
