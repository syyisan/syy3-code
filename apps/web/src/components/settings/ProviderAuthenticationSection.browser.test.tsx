import { EnvironmentId, ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { ProviderAuthenticationSection } from "./ProviderAuthenticationSection";

const mocks = vi.hoisted(() => ({ respond: vi.fn() }));

vi.mock("../../state/server", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../state/server")>();
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providerAuthState: () => null,
      respondProviderAuth: "respond",
    },
  };
});
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({
    data: {
      phase: "waiting",
      flowId: "flow",
      interaction: {
        type: "browser",
        id: "consent",
        url: "https://auth.example.com/",
        requiresConsent: true,
      },
    },
    error: null,
  }),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) => (command === "respond" ? mocks.respond : vi.fn()),
}));

async function openSignIn() {
  mocks.respond.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  return render(
    <ProviderAuthenticationSection
      environmentId={EnvironmentId.make("desk")}
      environmentLabel="Desk"
      instanceId={ProviderInstanceId.make("codex")}
      provider={{
        instanceId: ProviderInstanceId.make("codex"),
        driver: ProviderDriverKind.make("codex"),
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "unauthenticated" },
        checkedAt: "2026-10-25T16:00:00.000Z",
        models: [],
        slashCommands: [],
        skills: [],
      }}
      readOnly={false}
    />,
  );
}

describe("ProviderAuthenticationSection sign-in tab", () => {
  it("sends no consent when the browser blocks the tab", async () => {
    using _open = vi.spyOn(window, "open").mockReturnValue(null);
    await using screen = await openSignIn();

    await screen.getByRole("button", { name: "Open browser" }).click();

    await expect
      .element(screen.getByRole("alert"))
      .toHaveTextContent(
        "Could not open the sign-in page. Copy the link and open it in your browser.",
      );
    expect(mocks.respond).not.toHaveBeenCalled();
  });

  it("opens the sign-in page without a referrer once consent is sent", async () => {
    const document_ = document.implementation.createHTMLDocument();
    const tab = { opener: window, document: document_, location: { href: "" }, close: vi.fn() };
    using _open = vi.spyOn(window, "open").mockReturnValue(tab as unknown as Window);
    await using screen = await openSignIn();

    await screen.getByRole("button", { name: "Open browser" }).click();

    await vi.waitFor(() => expect(document_.querySelector("a")?.rel).toBe("noreferrer"));
    expect(document_.querySelector("a")?.href).toBe("https://auth.example.com/");
    expect(tab.opener).toBeNull();
    expect(mocks.respond).toHaveBeenCalledOnce();
  });
});
