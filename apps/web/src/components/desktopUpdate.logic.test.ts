import { describe, expect, it } from "vite-plus/test";
import type { DesktopUpdateState } from "@t3tools/contracts";

import {
  canCheckForUpdate,
  getDesktopUpdateButtonTooltip,
  getDesktopUpdateDeprecationNotice,
  getDesktopUpdateReleaseHistoryUrl,
  getDesktopUpdateActionError,
  getDesktopUpdateReleaseUrl,
  getDesktopUpdateWithdrawnError,
  installDesktopUpdate,
  resolveDesktopUpdateButtonAction,
} from "./desktopUpdate.logic";

const baseState: DesktopUpdateState = {
  enabled: true,
  status: "idle",
  channel: "latest",
  currentVersion: "1.0.0",
  hostArch: "x64",
  appArch: "x64",
  runningUnderArm64Translation: false,
  availableVersion: null,
  downloadedVersion: null,
  releaseNotes: [],
  omittedReleaseCount: 0,
  downloadPercent: null,
  checkedAt: null,
  message: null,
  errorContext: null,
  canRetry: false,
};

describe("desktop update button state", () => {
  it("explains a restart refused because the downloaded version changed", () => {
    const result = {
      accepted: false,
      completed: false,
      state: { ...baseState, status: "downloaded" as const, downloadedVersion: "1.2.0" },
    };
    expect(getDesktopUpdateActionError(result, "1.1.0")).toContain("1.2.0");
    expect(getDesktopUpdateActionError(result, "1.2.0")).toBeNull();
    expect(getDesktopUpdateActionError(result)).toBeNull();
  });

  it("keeps retry action available after a download error", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "error",
      availableVersion: "1.1.0",
      message: "network timeout",
      errorContext: "download",
      canRetry: true,
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("download");
    expect(getDesktopUpdateButtonTooltip(state)).toContain("Click to retry");
  });

  it("says why updates are off instead of claiming to be up to date", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      enabled: false,
      status: "disabled",
      message: "Automatic updates are only available in packaged production builds.",
    };
    expect(getDesktopUpdateButtonTooltip(state)).toBe(state.message);
  });

  it("shows the download failure after returning to available", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "available",
      availableVersion: "1.1.0",
      message: "network timeout",
      errorContext: "download",
      canRetry: true,
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("download");
    expect(getDesktopUpdateButtonTooltip(state)).toBe("Download failed for 1.1.0. Click to retry.");
    expect(getDesktopUpdateButtonTooltip({ ...state, notAppliedVersion: "1.1.0" })).toBe(
      "Update 1.1.0 did not apply. Click to retry.",
    );
  });

  it("shows the install failure after the desktop returns to downloaded", () => {
    // reduceDesktopUpdateStateOnInstallFailure: a refused macOS install prompt lands here.
    const state: DesktopUpdateState = {
      ...baseState,
      status: "downloaded",
      availableVersion: "1.1.0",
      downloadedVersion: "1.1.0",
      message: "Desktop updater install operation reported an error.",
      errorContext: "install",
      canRetry: true,
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("install");
    expect(getDesktopUpdateButtonTooltip(state)).toBe("Install failed for 1.1.0. Click to retry.");
  });

  it("reports an install the desktop refuses after accepting it", async () => {
    const downloaded: DesktopUpdateState = {
      ...baseState,
      status: "downloaded",
      availableVersion: "1.1.0",
      downloadedVersion: "1.1.0",
    };
    const failed: DesktopUpdateState = {
      ...downloaded,
      message: "OSStatus error -60006.",
      errorContext: "install",
      canRetry: true,
    };
    const listeners = new Set<(state: DesktopUpdateState) => void>();
    const emit = (state: DesktopUpdateState) => listeners.forEach((listener) => listener(state));
    const install = installDesktopUpdate({
      onUpdateState: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      installUpdate: async () => {
        // A retry's pre-install check can restore the previous failure before the restart starts.
        emit(failed);
        return { accepted: true, completed: false, state: downloaded };
      },
    });
    let settled = false;
    void install.then(() => {
      settled = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);
    emit(failed);
    const result = await install;
    expect(getDesktopUpdateActionError(result)).toBe("OSStatus error -60006.");
    expect(listeners.size).toBe(0);
  });

  it("never calls a build on the other track up to date", () => {
    // A Stable build whose switch to Nightly did not finish; the updater discards every release.
    const state: DesktopUpdateState = {
      ...baseState,
      status: "up-to-date",
      channel: "nightly",
      currentVersion: "0.1.5",
      checkedAt: "2026-11-18T00:00:00.000Z",
    };
    expect(getDesktopUpdateButtonTooltip(state)).not.toBe("Up to date");
    expect(
      getDesktopUpdateButtonTooltip({ ...state, currentVersion: "0.1.6-nightly.20261118.1" }),
    ).toBe("Up to date");
  });

  it.each([
    { currentVersion: "1.1.100", channel: "nightly" },
    { currentVersion: "1.1.101-rc.2", channel: "latest" },
  ] as const)("reports $currentVersion on $channel as up to date on the signed feed", (track) => {
    expect(
      getDesktopUpdateButtonTooltip({
        ...baseState,
        ...track,
        status: "up-to-date",
        usesSignedUpdateFeed: true,
      }),
    ).toBe("Up to date");
  });

  it("prefers a newly available release over a stale downloaded version", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "available",
      availableVersion: "1.2.0",
      downloadedVersion: "1.1.0",
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("download");
  });

  it("hides the install action while checking for a newer release", () => {
    const state: DesktopUpdateState = {
      ...baseState,
      status: "checking",
      availableVersion: "1.1.0",
      downloadedVersion: "1.1.0",
      downloadPercent: 100,
    };
    expect(resolveDesktopUpdateButtonAction(state)).toBe("none");
  });
});

describe("desktop update UI helpers", () => {
  it.each(["owner/repo/extra", "owner#notes/repo", "owner/repo?tab=notes"])(
    "falls back to upstream for an invalid configured repository: %s",
    (repository) => {
      expect(getDesktopUpdateReleaseHistoryUrl(repository)).toBe(
        "https://github.com/syyisan/syy3-code/releases",
      );
      expect(getDesktopUpdateReleaseUrl("1.2.3", repository)).toBe(
        "https://github.com/syyisan/syy3-code/releases/tag/v1.2.3",
      );
    },
  );
});

describe("canCheckForUpdate", () => {
  it("returns true once an update has been downloaded so newer releases can be found", () => {
    expect(
      canCheckForUpdate({
        ...baseState,
        status: "downloaded",
        availableVersion: "1.1.0",
        downloadedVersion: "1.1.0",
      }),
    ).toBe(true);
  });
});

describe("deprecated version notice", () => {
  const offering: DesktopUpdateState = {
    ...baseState,
    status: "available",
    availableVersion: "1.1.0",
  };
  const critical = { severity: "critical", reason: "Corrupts drafts" } as const;

  it("offers to update now once the fix of a critical problem can be downloaded", () => {
    const notice = getDesktopUpdateDeprecationNotice({
      ...offering,
      deprecation: { ...critical, fixedIn: "1.0.1" },
    });
    expect(notice).toMatchObject({
      severity: "critical",
      title: "This version has a serious problem",
      reason: "Corrupts drafts",
      next: "Version 1.1.0 fixes this problem.",
      updateAction: "download",
    });
    expect(notice?.downgrade).toContain("never move to an older version");
  });

  it("offers a later rc as the fix of a problem fixed in an rc", () => {
    expect(
      getDesktopUpdateDeprecationNotice({
        ...offering,
        availableVersion: "1.2.1-rc.8",
        deprecation: { ...critical, fixedIn: "1.2.1-rc.7" },
      }),
    ).toMatchObject({
      next: "Version 1.2.1-rc.8 fixes this problem.",
      updateAction: "download",
    });
  });

  it("offers to restart once the fix is downloaded, and nothing while it downloads", () => {
    const state: DesktopUpdateState = {
      ...offering,
      deprecation: { ...critical, fixedIn: "1.1.0" },
    };
    expect(
      getDesktopUpdateDeprecationNotice({
        ...state,
        status: "downloaded",
        downloadedVersion: "1.1.0",
      })?.updateAction,
    ).toBe("install");
    expect(
      getDesktopUpdateDeprecationNotice({ ...state, status: "downloading" })?.updateAction,
    ).toBeNull();
  });

  it.each([
    {
      name: "no fix is named",
      state: { ...offering, deprecation: critical },
      next: "Version 1.1.0 is available.",
    },
    {
      name: "the offer is older than the fix",
      state: { ...offering, deprecation: { ...critical, fixedIn: "1.2.0" } },
      next: "Version 1.2.0 fixes this problem.",
    },
    {
      name: "the offer is an rc past a final fix",
      state: {
        ...offering,
        availableVersion: "1.2.1-rc.6",
        deprecation: { ...critical, fixedIn: "1.2.0" },
      },
      next: "Version 1.2.0 fixes this problem.",
    },
    {
      name: "the fix is not offered yet",
      state: {
        ...baseState,
        status: "up-to-date" as const,
        deprecation: { ...critical, fixedIn: "1.0.1" },
      },
      next: "Version 1.0.1 fixes this problem.",
    },
    {
      name: "the problem is only a warning",
      state: {
        ...offering,
        deprecation: { severity: "warning" as const, reason: "Slow startup", fixedIn: "1.1.0" },
      },
      next: "Version 1.1.0 fixes this problem.",
    },
  ])("offers no urgent update while $name", ({ state, next }) => {
    expect(getDesktopUpdateDeprecationNotice(state)).toMatchObject({ next, updateAction: null });
  });

  it("keeps a warning quiet when no replacement exists", () => {
    const notice = getDesktopUpdateDeprecationNotice({
      ...baseState,
      status: "up-to-date",
      deprecation: { severity: "warning", reason: "Slow startup" },
    });
    expect(notice).toMatchObject({
      severity: "warning",
      title: "This version is no longer recommended",
      next: "A fixed version will be announced here.",
      updateAction: null,
    });
    expect(getDesktopUpdateDeprecationNotice(offering)).toBeNull();
  });

  it("explains an install refused because the download was withdrawn", () => {
    const state: DesktopUpdateState = { ...baseState, status: "up-to-date" };
    expect(getDesktopUpdateWithdrawnError({ accepted: false, completed: false, state })).toBe(
      "The downloaded update is no longer offered.",
    );
    expect(
      getDesktopUpdateWithdrawnError({
        accepted: false,
        completed: false,
        state: { ...state, status: "downloaded", downloadedVersion: "1.1.0" },
      }),
    ).toBeNull();
  });
});
