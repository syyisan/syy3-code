import { mFallback } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  decodeThirdPartyLicenseManifest,
  filterThirdPartyLicenseEntries,
  thirdPartyLicenseEntryKey,
  type ThirdPartyLicenseEntry,
} from "./thirdPartyLicenses.js";

const ENTRIES: ReadonlyArray<ThirdPartyLicenseEntry> = [
  {
    bundles: ["web"],
    kind: "package",
    license: "MIT",
    name: "react",
    noticeText: "React license",
    sourceUrl: "https://react.dev",
    version: "19.2.6",
  },
  {
    bundles: ["assets", "mobile"],
    kind: "custom",
    license: "CC-BY-4.0",
    name: "sample-icons",
    noticeText: "Icon notice",
    sourceUrl: null,
    version: null,
  },
];

describe("third-party license manifests", () => {
  it("rejects unsafe source links", () => {
    expect(() =>
      decodeThirdPartyLicenseManifest({
        schemaVersion: 1,
        entries: [{ ...ENTRIES[0]!, sourceUrl: "javascript:alert(1)" }],
      }),
    ).toThrow("invalid shape");
  });

  it("finds entries by their translated bundle label, typed without accents", () => {
    const translate = ((message: string) =>
      mFallback(message) === "Mobile" ? "Móvil" : mFallback(message)) as typeof mFallback;
    const names = (query: string) =>
      filterThirdPartyLicenseEntries(ENTRIES, query, translate).map((entry) => entry.name);
    expect(names("movil")).toEqual(["sample-icons"]);
    expect(names("móvil icons")).toEqual(["sample-icons"]);
    expect(names("mobile")).toEqual(["sample-icons"]);
    expect(names("react")).toEqual(["react"]);
  });

  it("uses distinct navigation keys when names and versions contain delimiters", () => {
    const first = thirdPartyLicenseEntryKey({ ...ENTRIES[0]!, name: "a:1", version: null });
    const second = thirdPartyLicenseEntryKey({ ...ENTRIES[0]!, name: "a", version: "1:custom" });

    expect(first).not.toBe(second);
  });
});
