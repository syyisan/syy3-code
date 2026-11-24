import { RegistryContext } from "@effect/atom-react";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import {
  deriveProviderInstanceEntries,
  resolveProviderInstanceInitials,
} from "~/providerInstances";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { toastManager } from "../ui/toast";
import { UsageLimitsPooled } from "./UsageLimitsPooled";

const checkedAt = "2026-10-25T16:00:00.000Z";

function managedChatGpt(instanceId: string, displayName: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("codex"),
    displayName,
    enabled: true,
    installed: true,
    version: "0.164.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt,
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt,
      windows: [],
      unavailable: { reason: "unsupported", message: "Track usage in ChatGPT." },
      externalUsage: { label: "ChatGPT usage", url: CHATGPT_USAGE_URL },
    },
  };
}

describe("UsageLimitsPooled ChatGPT usage card", () => {
  it("names the managed connections it covers", async () => {
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              managedChatGpt("chatgpt_work", "ChatGPT Work"),
              managedChatGpt("chatgpt_personal", "ChatGPT Personal"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await expect
      .element(screen.getByText("ChatGPT Work on Desk, ChatGPT Personal on Desk"))
      .toBeVisible();
    await expect
      .element(screen.getByText("View usage in ChatGPT with your connected account."))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Manage usage" })).toBeVisible();
    await expect.element(screen.getByText(/Last reported by Codex/)).not.toBeInTheDocument();
  });

  it("says so when the browser blocks the usage page", async () => {
    using _open = vi.spyOn(window, "open").mockReturnValue(null);
    using add = vi.spyOn(toastManager, "add");
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: { providers: [managedChatGpt("chatgpt_work", "ChatGPT Work")] },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );

    await screen.getByRole("button", { name: "Manage usage" }).click();

    await vi.waitFor(() =>
      expect(add).toHaveBeenCalledWith(
        expect.objectContaining({
          type: "error",
          title: "Could not open the link",
          description: CHATGPT_USAGE_URL,
        }),
      ),
    );
  });

  it("shows received windows and their timestamp alongside the link", async () => {
    const provider = managedChatGpt("chatgpt_work", "ChatGPT Work");
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              {
                ...provider,
                usageLimits: {
                  checkedAt,
                  externalUsage: provider.usageLimits!.externalUsage!,
                  windows: [
                    { id: "weekly", label: "Weekly", kind: "weekly" as const, usedPercent: 25 },
                  ],
                },
              },
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );
    await expect.element(screen.getByText("75%", { exact: true }).first()).toBeVisible();
    await expect
      .element(screen.getByText(/Last reported by Codex/))
      .toHaveAttribute("datetime", checkedAt);
    await expect.element(screen.getByRole("button", { name: "Manage usage" })).toBeVisible();
  });
});

describe("UsageLimitsPooled forced colors", () => {
  it("styles the bar fill and pace mark with system colors", async () => {
    const provider: ServerProvider = {
      ...managedChatGpt("work", "Work"),
      usageLimits: {
        checkedAt,
        windows: [
          {
            id: "weekly",
            label: "Weekly",
            kind: "weekly",
            usedPercent: 20,
            windowDurationMins: 10080,
            resetsAt: "2026-10-30T16:00:00.000Z",
          },
        ],
      },
    };
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        { entry: { target: { label: "Desk" } }, serverConfig: { providers: [provider] } },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse(checkedAt)} />,
    );
    await expect.element(screen.getByText("80%", { exact: true }).first()).toBeVisible();
    expect(document.querySelector('[class*="forced-colors:bg-[Highlight]"]')).not.toBeNull();
    expect(
      document.querySelector('span[aria-hidden][class*="forced-colors:outline"]'),
    ).not.toBeNull();
  });
});

describe("UsageLimitsPooled next refill", () => {
  it("skips elapsed resets while waiting for refreshed account data", async () => {
    function account(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
      return {
        ...managedChatGpt(instanceId, instanceId),
        usageLimits: {
          checkedAt,
          windows: [{ id: "weekly", label: "Weekly", kind: "weekly", usedPercent, resetsAt }],
        },
      };
    }
    const presentations = new Map([
      [
        EnvironmentId.make("desk"),
        {
          entry: { target: { label: "Desk" } },
          serverConfig: {
            providers: [
              account("Work", 20, "2026-10-25T17:00:00.000Z"),
              account("Personal", 60, "2026-10-25T18:00:00.000Z"),
            ],
          },
        },
      ],
    ]);
    await using screen = await render(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T17:30:00Z")} />,
    );
    await expect.element(screen.getByText("↻ +30%", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("↻ +30% in 30m")).toBeVisible();

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/^↻ \+\d+%$/)).not.toBeInTheDocument();
  });
});

const badgeNow = Date.parse("2026-01-01T00:00:00.000Z");

function claude(instanceId: string, usedPercent: number, resetsAt: string): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: "Claude",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated", email: `${instanceId}@example.com` },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    usageLimits: {
      checkedAt: "2026-01-01T00:00:00.000Z",
      windows: [
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent,
          resetsAt,
          windowDurationMins: 7 * 24 * 60,
        },
      ],
    },
  };
}

it.each([
  ["default account resets first", "2026-01-03T00:00:00.000Z", "2026-01-07T00:00:00.000Z"],
  ["second account resets first", "2026-01-07T00:00:00.000Z", "2026-01-03T00:00:00.000Z"],
])("popover badges match the model picker when the %s", async (_, defaultReset, secondReset) => {
  const providers = [
    claude("claudeAgent", 88, defaultReset),
    claude("claudeAgent_2", 0, secondReset),
  ];
  const entries = deriveProviderInstanceEntries(providers);
  const [defaultBadge, secondBadge] = entries.map((entry) =>
    resolveProviderInstanceInitials(entry, entries),
  );
  expect(defaultBadge).not.toBe(secondBadge);

  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <UsageLimitsPooled
        now={badgeNow}
        presentations={
          new Map([
            [
              EnvironmentId.make("primary"),
              { entry: { target: { label: "Local" } }, serverConfig: { providers } },
            ],
          ])
        }
      />
    </RegistryContext.Provider>,
  );

  const popoverBadge = async (segment: RegExp, left: string) => {
    await screen.getByRole("button", { name: segment }).first().hover();
    // The outgoing segment's panel stays mounted while the shared popover moves.
    const panel = () => page.getByRole("dialog").query()?.querySelector("[data-current]");
    await expect.poll(() => panel()?.textContent).toContain(left);
    return panel()?.querySelector("[aria-hidden]:not(svg)")?.textContent;
  };
  expect({
    default: await popoverBadge(/12% left/, "12%"),
    second: await popoverBadge(/100% left/, "100%"),
  }).toEqual({ default: defaultBadge, second: secondBadge });
});

describe("UsageLimitsPooled pace marks", () => {
  function textRects(root: Element) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const rects: Array<DOMRect> = [];
    while (walker.nextNode()) {
      const range = document.createRange();
      range.selectNodeContents(walker.currentNode);
      const rect = range.getBoundingClientRect();
      if (rect.width > 0) rects.push(rect);
    }
    return rects;
  }
  const overlaps = (a: DOMRect, b: DOMRect) =>
    a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

  it.each(
    (["ltr", "rtl"] as const).flatMap((dir) =>
      [320, 900].flatMap((width) => [1, 2].map((accounts) => ({ dir, width, accounts }))),
    ),
  )(
    "stay clear of the bar text ($dir, $width px, $accounts accounts)",
    async ({ dir, width, accounts }) => {
      const container = document.createElement("div");
      container.dir = dir;
      container.style.width = `${width}px`;
      container.className = "bg-background p-3";
      document.body.append(container);
      const hours = (count: number) => new Date(badgeNow + count * 3_600_000).toISOString();

      // Sweep the week so the mark crosses every position the text can take.
      for (const left of [8, 40, 80, 88, 130, 160]) {
        const providers = Array.from({ length: accounts }, (_, index) =>
          claude(`claudeAgent${index || ""}`, 30 + index * 20, hours(left)),
        );
        await using screen = await render(
          <RegistryContext.Provider value={appAtomRegistry}>
            <UsageLimitsPooled
              now={badgeNow}
              presentations={
                new Map([
                  [
                    EnvironmentId.make("primary"),
                    { entry: { target: { label: "Local" } }, serverConfig: { providers } },
                  ],
                ])
              }
            />
          </RegistryContext.Provider>,
          { container },
        );
        const bars = screen.getByRole("button", { name: /of the window left/ });
        await expect.element(bars.first()).toBeVisible();
        expect(bars.elements()).toHaveLength(accounts);
        for (const bar of bars.elements()) {
          const marks = Array.from(bar.querySelectorAll('[class*="forced-colors:outline"]'), (el) =>
            el.getBoundingClientRect(),
          ).filter((rect) => rect.width > 0);
          expect(marks.length).toBeGreaterThan(0);
          const texts = textRects(bar);
          expect(texts.length).toBeGreaterThan(0);
          for (const mark of marks) {
            expect(texts.filter((text) => overlaps(mark, text))).toEqual([]);
          }
        }
        document.body.append(container);
      }
      container.remove();
    },
  );
});
