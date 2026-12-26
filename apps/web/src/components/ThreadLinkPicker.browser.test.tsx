import "~/index.css";

import { AuthOrchestrationReadScope, EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { ThreadLinkPicker } from "./ThreadLinkPicker";

const environmentId = EnvironmentId.make("environment-1");
const remoteId = EnvironmentId.make("environment-2");
const otherTitle = "Quarterly review";
const state = vi.hoisted(() => ({
  connected: false,
  permitted: false,
  answered: false,
  searches: [] as EnvironmentId[][],
}));

vi.mock("~/state/entities", () => ({
  useProjects: () => [{ environmentId: "environment-1", id: "project-1", title: "Project" }],
  useThreadLinkPickerShells: () =>
    ["First thread", "Second thread", ...(state.answered ? [otherTitle] : [])].map(
      (title, index) => ({
        id: title,
        title,
        environmentId: title === otherTitle ? remoteId : environmentId,
        projectId: "project-1",
        archivedAt: null,
        lineage: { rootThreadId: title, parentThreadId: null, relationshipToParent: null },
        updatedAt: `2026-01-0${2 - index}T00:00:00.000Z`,
      }),
    ),
}));
vi.mock("~/state/environments", () => ({
  useConnectedEnvironmentIds: () => (state.connected ? [environmentId, remoteId] : [environmentId]),
  useEnvironmentLabel: () => "Local",
}));
vi.mock("~/state/session", () => ({
  useEnvironmentsWithScope: (
    environments: ReadonlyArray<{ environmentId: EnvironmentId }>,
    scope: string,
  ) =>
    new Set(
      scope === AuthOrchestrationReadScope
        ? environments
            .map((entry) => entry.environmentId)
            .filter((id) => id === environmentId || state.permitted)
        : [],
    ),
}));
vi.mock("~/state/queries", () => ({
  useThreadSearch: (ids: EnvironmentId[], query: string) => {
    if (query === "Quarterly") state.searches.push(ids);
    return {
      isPending: ids.includes(remoteId) && query === "Quarterly" && !state.answered,
      failed: false,
    };
  },
}));

async function emulateForcedColors() {
  const emulate = (value: "active" | "none") =>
    cdp().send("Emulation.setEmulatedMedia", { features: [{ name: "forced-colors", value }] });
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
  it("waits for older matches elsewhere and keeps them out of the selectable results", async () => {
    state.connected = true;
    state.permitted = true;
    state.answered = false;
    const onSelect = vi.fn();
    const picker = () => (
      <ThreadLinkPicker
        environmentId={environmentId}
        pending={false}
        isLinked={() => false}
        onSelect={onSelect}
      />
    );
    await using screen = await render(picker());
    await page.getByPlaceholder("Search threads or projects...").fill("Quarterly");
    await expect
      .element(page.getByRole("status"), { timeout: 2000 })
      .toHaveTextContent("Searching…");

    state.answered = true;
    await screen.rerender(picker());
    expect(page.getByRole("status").element().textContent).toContain("No matching active threads");
    expect(screen.container.textContent).not.toContain(otherTitle);
    await userEvent.keyboard("{Enter}");
    expect(onSelect).not.toHaveBeenCalled();

    state.connected = false;
    state.searches = [];
    await screen.rerender(picker());
    await expect.element(page.getByRole("status")).toHaveTextContent("No active threads found.");
    expect(state.searches.flat()).not.toContain(remoteId);

    state.connected = true;
    state.permitted = false;
    state.searches = [];
    await screen.rerender(picker());
    await expect.element(page.getByRole("status")).toHaveTextContent("No active threads found.");
    expect(state.searches.flat()).not.toContain(remoteId);
    expect(screen.container.textContent).not.toContain(otherTitle);
  });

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
