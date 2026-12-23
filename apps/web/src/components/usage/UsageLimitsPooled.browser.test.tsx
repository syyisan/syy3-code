import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { CHATGPT_USAGE_URL } from "@t3tools/shared/usageLimits";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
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

    await screen.rerender(
      <UsageLimitsPooled presentations={presentations} now={Date.parse("2026-10-25T18:00:00Z")} />,
    );
    await expect.element(screen.getByText(/^↻ \+\d+%$/)).not.toBeInTheDocument();
  });
});
