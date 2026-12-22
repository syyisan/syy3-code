import { cdp } from "vite-plus/test/browser";
import { describe, expect, it } from "vite-plus/test";

import "~/index.css";

const setReducedTransparency = (value: "reduce" | "no-preference") =>
  cdp().send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-transparency", value }],
  });

async function emulateTransparency(value: "reduce" | "no-preference") {
  const root = document.documentElement;
  const inlineStyle = root.getAttribute("style");
  await setReducedTransparency(value);
  return {
    async [Symbol.asyncDispose]() {
      await setReducedTransparency("no-preference");
      if (inlineStyle === null) root.removeAttribute("style");
      else root.setAttribute("style", inlineStyle);
    },
  };
}

const glassOpacity = () =>
  getComputedStyle(document.documentElement).getPropertyValue("--glass-opacity").trim();

describe("prefers-reduced-transparency", () => {
  it("keeps the glass opacity setting when transparency is on", async () => {
    await using _media = await emulateTransparency("no-preference");
    document.documentElement.style.setProperty("--glass-opacity", "80%");
    expect(glassOpacity()).toBe("80%");
  });

  it("overrides the inline glass opacity so surfaces are opaque", async () => {
    await using _media = await emulateTransparency("reduce");
    document.documentElement.style.setProperty("--glass-opacity", "80%");
    expect(glassOpacity()).toBe("100%");

    const probe = document.createElement("div");
    probe.style.background = "color-mix(in srgb, red var(--glass-opacity), transparent)";
    document.body.append(probe);
    try {
      expect(getComputedStyle(probe).backgroundColor).toBe("color(srgb 1 0 0)");
    } finally {
      probe.remove();
    }
  });
});
