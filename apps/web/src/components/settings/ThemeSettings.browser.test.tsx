import { sha256 } from "@noble/hashes/sha2";
import JSZip from "jszip";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { refreshTheme, useTheme } from "../../hooks/useTheme";
import { useCustomThemes } from "../../hooks/useCustomThemes";
import type { OpenVsxThemeExtension } from "../../openVsxThemes";
import {
  getCustomThemes,
  invalidateCustomThemes,
  THEME_APPEARANCE_MODE_STORAGE_KEY,
  THEME_HALVES_STORAGE_KEY,
} from "../../themePalette";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { ThemeLibrary } from "./ThemeSettings";

const searchOpenVsxThemes = vi.hoisted(() => vi.fn());
vi.mock(import("../../openVsxThemes"), async (original) => ({
  ...(await original()),
  searchOpenVsxThemes,
}));

const extension: OpenVsxThemeExtension = {
  id: "demo.theme",
  collectionId: "open-vsx:demo.theme",
  name: "Demo",
  publisher: "demo",
  description: "",
  downloadCount: 1,
  iconUrl: null,
  sourceUrl: null,
  manifestUrl: "https://open-vsx.org/demo/package.json",
  sha256Url: "https://open-vsx.org/demo/demo.sha256",
  vsixUrl: "https://open-vsx.org/demo/demo.vsix",
  version: "1.0.0",
  license: "MIT",
};

async function publishExtension(lightLabel: string, darkLabel: string) {
  const manifest = JSON.stringify({
    publisher: "demo",
    name: "theme",
    version: "1.0.0",
    license: "MIT",
    contributes: {
      themes: [
        { label: lightLabel, uiTheme: "vs", path: "./light.json" },
        { label: darkLabel, uiTheme: "vs-dark", path: "./dark.json" },
      ],
    },
  });
  const zip = new JSZip();
  zip.file("extension/package.json", manifest);
  zip.file("extension/light.json", JSON.stringify({ colors: { "editor.background": "#fafafa" } }));
  zip.file("extension/dark.json", JSON.stringify({ colors: { "editor.background": "#111111" } }));
  const bytes = await zip.generateAsync({ type: "arraybuffer" });
  const checksum = [...sha256(new Uint8Array(bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  vi.stubGlobal("fetch", async (input: string) => {
    if (input === extension.manifestUrl) return new Response(manifest);
    return new Response(input === extension.sha256Url ? checksum : bytes);
  });
}

function Library({ isImportOpen = true }: { isImportOpen?: boolean }) {
  const theme = useTheme();
  return (
    <ThemeLibrary
      {...theme}
      customThemes={useCustomThemes()}
      initialAppearance={theme.resolvedTheme}
      isImportOpen={isImportOpen}
      onImportOpenChange={() => {}}
    />
  );
}

const themeIdFor = (label: string) => getCustomThemes().find((theme) => theme.label === label)!.id;
const storedHalves = () => JSON.parse(localStorage.getItem(THEME_HALVES_STORAGE_KEY) ?? "null");
const storedTheme = () => localStorage.getItem("t3code:theme");

// Checking and unpacking the extension takes over the default second on a busy runner.
const themeWritten = { timeout: 10_000 };

async function installAndUpdate(
  installed: readonly [string, string],
  updated: readonly [string, string],
  select: () => void,
) {
  await publishExtension(...installed);
  await userEvent.fill(page.getByRole("searchbox", { name: "Search Open VSX themes" }), "demo");
  await page.getByRole("button", { name: "Install Demo" }).click();
  await vi.waitFor(() => expect(getCustomThemes()).not.toEqual([]), themeWritten);
  select();
  refreshTheme();

  const before = getCustomThemes();
  await publishExtension(...updated);
  await page.getByRole("button", { name: "Update Demo" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Update theme" }).click();
  await vi.waitFor(() => expect(getCustomThemes()).not.toEqual(before), themeWritten);
}

function isolateSelection() {
  localStorage.clear();
  invalidateCustomThemes();
  refreshTheme();
  searchOpenVsxThemes.mockResolvedValue([extension]);
  return {
    [Symbol.dispose]() {
      vi.unstubAllGlobals();
      localStorage.clear();
      invalidateCustomThemes();
      refreshTheme();
    },
  };
}

it("keeps the selected light and dark themes when an update pairs them", async () => {
  using _selection = isolateSelection();
  await using _screen = await render(<Library />);
  await installAndUpdate(["Dawn", "Dusk"], ["Demo Light", "Demo Dark"], () =>
    localStorage.setItem(
      THEME_HALVES_STORAGE_KEY,
      JSON.stringify({ light: themeIdFor("Dawn"), dark: themeIdFor("Dusk") }),
    ),
  );

  const paired = themeIdFor("Demo");
  await vi.waitFor(() => expect(storedHalves()).toEqual({ light: paired, dark: paired }));
  expect(document.documentElement.dataset.themeId).toBe(paired);
});

it("keeps a theme selected as a whole and its dark mode when an update pairs it", async () => {
  using _selection = isolateSelection();
  await using _screen = await render(<Library />);
  await installAndUpdate(["Dawn", "Dusk"], ["Demo Light", "Demo Dark"], () => {
    localStorage.removeItem(THEME_APPEARANCE_MODE_STORAGE_KEY);
    localStorage.setItem("t3code:theme", themeIdFor("Dusk"));
  });

  await vi.waitFor(() => expect(storedTheme()).toBe(themeIdFor("Demo")));
  expect(document.documentElement.dataset.themeId).toBe(themeIdFor("Demo"));
  expect(document.documentElement.classList.contains("dark")).toBe(true);
});

it("keeps both modes of a selected pair when an update splits it", async () => {
  using _selection = isolateSelection();
  await using _screen = await render(<Library />);
  await installAndUpdate(["Demo Light", "Demo Dark"], ["Dawn", "Dusk"], () => {
    localStorage.setItem(THEME_APPEARANCE_MODE_STORAGE_KEY, "dark");
    localStorage.setItem("t3code:theme", themeIdFor("Demo"));
  });

  await vi.waitFor(() => expect(storedTheme()).toBe(themeIdFor("Dawn")));
  expect(storedHalves()).toEqual({ dark: themeIdFor("Dusk") });
  expect(document.documentElement.dataset.themeId).toBe(themeIdFor("Dusk"));
});

it("leaves an unrelated selection alone", async () => {
  using _selection = isolateSelection();
  await using _screen = await render(<Library />);
  await installAndUpdate(["Dawn", "Dusk"], ["Demo Light", "Demo Dark"], () =>
    localStorage.setItem("t3code:theme", "grove"),
  );

  expect(storedTheme()).toBe("grove");
  expect(storedHalves()).toBeNull();
});

it("names a focused theme card action instead of the card", async () => {
  await using screen = await render(
    <SharedTooltipProvider>
      <Library isImportOpen={false} />
    </SharedTooltipProvider>,
  );
  const card = screen.container.querySelector<HTMLElement>("[data-theme-library-card]")!;
  const action = [...card.querySelectorAll("button")].find((button) =>
    button.getAttribute("aria-label")?.startsWith("Duplicate"),
  )!;
  await vi.waitFor(async () => {
    await userEvent.keyboard("{Tab}");
    expect(document.activeElement).toBe(action);
  });
  await vi.waitFor(() => expect(action).toHaveAttribute("aria-describedby"));
  expect(card).not.toHaveAttribute("aria-describedby");
});
