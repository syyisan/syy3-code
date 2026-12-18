import { describe, expect, it } from "vite-plus/test";

import {
  cliArchiveTarCommand,
  cliReleaseChannelOf,
  cliUpdateChannelOf,
  crossesReleaseTrack,
  desktopUpdateChannelOf,
  newestCliReleaseVersion,
  parseChecksums,
} from "./cliRelease.ts";

describe("cliRelease", () => {
  it("puts release candidates on the desktop Nightly track without counting an rc to final update as a track crossing", () => {
    expect(desktopUpdateChannelOf("1.1.100-rc.5")).toBe("nightly");
    expect(cliReleaseChannelOf("1.1.100-rc.5")).toBe("stable");
    expect(crossesReleaseTrack("1.1.100-rc.5", "1.1.100")).toBe(false);
  });

  it("offers prereleases on the CLI Nightly channel only", () => {
    const releases = [
      { tag_name: "v1.3.0-beta.1" },
      { tag_name: "v1.3.0-alpha.1" },
      { tag_name: "v1.2.0-rc.2" },
      { tag_name: "v1.2.0-nightly.20260912.7" },
      { tag_name: "v1.1.0" },
    ];
    expect(newestCliReleaseVersion(releases, "stable")).toBe("1.1.0");
    expect(newestCliReleaseVersion(releases, "nightly")).toBe("1.2.0-rc.2");
    expect(newestCliReleaseVersion([{ tag_name: "v1.2.0-rc.2" }], "stable")).toBeUndefined();
  });

  it("offers an rc build the final release that follows it, as the desktop Nightly track does", () => {
    const afterFinal = [{ tag_name: "v1.2.0" }, { tag_name: "v1.2.0-rc.4" }];
    expect(newestCliReleaseVersion(afterFinal, cliUpdateChannelOf("1.2.0-rc.4"))).toBe("1.2.0");
    expect(newestCliReleaseVersion(afterFinal, "stable")).toBe("1.2.0");

    const nextRc = [{ tag_name: "v1.2.1-rc.1" }, ...afterFinal];
    expect(newestCliReleaseVersion(nextRc, "nightly")).toBe("1.2.1-rc.1");
    expect(newestCliReleaseVersion(nextRc, "stable")).toBe("1.2.0");
  });

  it("follows Nightly by default on a release candidate build", () => {
    expect(cliUpdateChannelOf("1.2.0-rc.2")).toBe("nightly");
    expect(cliUpdateChannelOf("1.2.0")).toBe("stable");
    expect(cliUpdateChannelOf("1.2.0-preview.20260912.1")).toBe("preview");
  });

  it("parses sha256sum output including binary-mode markers", () => {
    const checksums = parseChecksums(
      [
        `${"a".repeat(64)}  t3-1.2.3-linux-x64.tar.gz`,
        `${"B".repeat(64)} *t3-1.2.3-win32-x64.zip`,
        "not a checksum line",
        "",
      ].join("\n"),
    );
    expect(checksums.get("t3-1.2.3-linux-x64.tar.gz")).toBe("a".repeat(64));
    expect(checksums.get("t3-1.2.3-win32-x64.zip")).toBe("b".repeat(64));
    expect(checksums.size).toBe(2);
  });

  it("extracts with the System32 bsdtar on Windows and plain tar elsewhere", () => {
    expect(cliArchiveTarCommand("linux", {})).toBe("tar");
    expect(cliArchiveTarCommand("win32", { SystemRoot: "D:\\Win" })).toBe(
      "D:\\Win\\System32\\tar.exe",
    );
    expect(cliArchiveTarCommand("win32", {})).toBe("C:\\Windows\\System32\\tar.exe");
  });

  it("picks the newest non-draft release on the requested channel", () => {
    const releases = [
      { tag_name: "v1.2.4-preview.20260912.9", draft: true },
      { tag_name: "v1.2.4-preview.20260912.8" },
      { tag_name: "v1.2.4-nightly.20260912.7" },
      { tag_name: "desktop-preview" },
      { tag_name: "v1.2.3" },
      { tag_name: "v1.2.3-nightly.20260911.2" },
    ];
    expect(newestCliReleaseVersion(releases, "preview")).toBe("1.2.4-preview.20260912.8");
    expect(newestCliReleaseVersion(releases, "nightly")).toBe("1.2.4-nightly.20260912.7");
    expect(newestCliReleaseVersion(releases, "stable")).toBe("1.2.3");
    expect(newestCliReleaseVersion([{ tag_name: "v1.2.3" }], "preview")).toBeUndefined();
  });
});
