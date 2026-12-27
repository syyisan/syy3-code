import { Suspense } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";
import {
  applyThemePalette,
  installCustomTheme,
  parseThemeFile,
  removeCustomTheme,
  THEME_FILE_VERSION,
} from "../themePalette";
import { DiffWorkerPoolProvider } from "./DiffWorkerPoolProvider";
import ReadOnlySourcePreview from "./files/ReadOnlySourcePreview";
import { HighlightedTokens } from "./chat/HighlightedTokens";

const code = "const answer = 42;";

/** A theme that colors keywords, in both appearances so the test does not depend on the system's. */
function installKeywordTheme(name: string, light: string, dark: string) {
  const theme = installCustomTheme(
    parseThemeFile({
      version: THEME_FILE_VERSION,
      name,
      appearance: "light",
      colors: { canvas: "#ffffff" },
      variants: { dark: { canvas: "#101010" } },
      syntax: { light: { keyword: { color: light } }, dark: { keyword: { color: dark } } },
    }),
  );
  return { id: theme.id, [Symbol.dispose]: () => removeCustomTheme(theme.id) };
}

function colorOf(root: ParentNode | null | undefined, text: string) {
  const token = [...(root?.querySelectorAll("span") ?? [])].findLast(
    (span) => span.textContent?.trim() === text,
  );
  return token && getComputedStyle(token).color;
}

describe("syntax colors of an imported theme", () => {
  it("reach code the workers and the page highlight, and follow every theme change", async () => {
    using first = installKeywordTheme("Syntax One", "#c00000", "#ff8080");
    using second = installKeywordTheme("Syntax Two", "#00a000", "#80ff80");
    using _restore = { [Symbol.dispose]: () => applyThemePalette("light", "light") };
    applyThemePalette("light", "light");
    await using screen = await render(
      <div className="flex h-100 flex-col">
        <DiffWorkerPoolProvider>
          <ReadOnlySourcePreview name="answer.ts" text={code} wordWrap={false} />
        </DiffWorkerPoolProvider>
        <Suspense fallback={null}>
          <pre>
            <HighlightedTokens code={code} language="typescript" theme="light" />
          </pre>
        </Suspense>
      </div>,
    );
    const colors = () => ({
      worker: colorOf(screen.container.querySelector("diffs-container")?.shadowRoot, "const"),
      page: colorOf(screen.container.querySelector("pre"), "const"),
    });
    const shows = (color: string) =>
      vi.waitFor(() => expect(colors()).toEqual({ worker: color, page: color }), {
        timeout: 10_000,
      });
    const standard = await vi.waitFor(
      () => {
        const { worker, page } = colors();
        expect(worker).toBeDefined();
        expect(page).toBe(worker);
        return page!;
      },
      { timeout: 10_000 },
    );

    await act(async () => applyThemePalette(first.id, "light"));
    await shows("rgb(192, 0, 0)");
    await act(async () => applyThemePalette(second.id, "light"));
    await shows("rgb(0, 160, 0)");
    await act(async () => applyThemePalette("light", "light"));
    await shows(standard);
  });
});
