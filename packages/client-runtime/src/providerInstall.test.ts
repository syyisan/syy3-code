import { ProviderDriverKind } from "@t3tools/contracts";
import { mFallback } from "gt-i18n";
import { expect, it } from "vite-plus/test";

import { possibleVendorInstallerNote, vendorInstallerNote } from "./providerInstall.ts";

const missing = (driver: string) => ({
  driver: ProviderDriverKind.make(driver),
  installed: false,
});

it("names the vendor whose installer runs, and stays silent for the server's own downloads", () => {
  expect(mFallback(vendorInstallerNote(missing("codex"), null)!)).toBe(
    "Runs OpenAI's installer, which may also change your shell profile.",
  );
  // A Codex on a ChatGPT account is downloaded into the server's own folder.
  const runtimePaths = { homePath: "/home/.codex", shadowHomePath: null };
  expect(vendorInstallerNote({ ...missing("codex"), runtimePaths }, null)).toBeNull();
  // A managed Antigravity runtime that is already there is updated in place.
  expect(vendorInstallerNote(missing("antigravity"), { canRemove: true })).toBeNull();
  expect(vendorInstallerNote({ ...missing("claudeAgent"), installed: true }, null)).toBeNull();
  expect(vendorInstallerNote(missing("cursor"), null)).toBeNull();
  expect(mFallback(possibleVendorInstallerNote(missing("antigravity").driver)!)).toBe(
    "If it is not installed, runs Google's installer, which may also change your shell profile.",
  );
  expect(possibleVendorInstallerNote(missing("cursor").driver)).toBeNull();
});
