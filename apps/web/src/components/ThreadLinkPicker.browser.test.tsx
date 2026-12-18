import "~/index.css";

import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { ThreadLinkPicker } from "./ThreadLinkPicker";

const environmentId = EnvironmentId.make("environment-1");

vi.mock("~/state/entities", () => ({
  useProjects: () => [{ environmentId: "environment-1", id: "project-1", title: "Project" }],
  useVisibleThreadShells: () =>
    ["First thread", "Second thread"].map((title, index) => ({
      id: title,
      title,
      environmentId: "environment-1",
      projectId: "project-1",
      archivedAt: null,
      updatedAt: `2026-01-0${2 - index}T00:00:00.000Z`,
    })),
}));
vi.mock("~/state/queries", () => ({ useThreadSearch: () => undefined }));

async function emulateForcedColors() {
  const emulate = (value: "active" | "none") =>
    // The list replaces every emulated feature, so keep the baseline motion setting from vite.config.ts.
    cdp().send("Emulation.setEmulatedMedia", {
      features: [
        { name: "forced-colors", value },
        { name: "prefers-reduced-motion", value: "no-preference" },
      ],
    });
  await emulate("active");
  return { [Symbol.asyncDispose]: async () => void (await emulate("none")) };
}

/** The colour the emulated contrast theme paints for `Highlight`. */
function systemHighlight() {
  const probe = document.body.appendChild(document.createElement("div"));
  probe.style.cssText = "background-color: Highlight; forced-color-adjust: none";
  const color = getComputedStyle(probe).backgroundColor;
  probe.remove();
  return color;
}

const backgroundOf = (title: string) =>
  getComputedStyle(page.getByRole("option", { name: `${title} Project` }).element())
    .backgroundColor;

describe("ThreadLinkPicker", () => {
  it("fills the keyboard-selected row in forced colors", async () => {
    await using _forcedColors = await emulateForcedColors();
    await using _screen = await render(
      <ThreadLinkPicker
        environmentId={environmentId}
        pending={false}
        isLinked={() => false}
        onSelect={() => undefined}
      />,
    );
    const highlight = systemHighlight();

    await expect.poll(() => backgroundOf("First thread")).toBe(highlight);
    expect(backgroundOf("Second thread")).not.toBe(highlight);

    await userEvent.keyboard("{ArrowDown}");

    await expect.poll(() => backgroundOf("Second thread")).toBe(highlight);
    expect(backgroundOf("First thread")).not.toBe(highlight);
  });
});
