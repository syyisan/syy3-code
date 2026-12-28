import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../../test/render";
import "../../index.css";

import { ensureClientSettingsHydrated, persistClientSettingsPatch } from "../../hooks/useSettings";
import { MarkdownCodeBlock } from "./MarkdownCodeBlock";

const setWordWrap = (wordWrap: boolean) =>
  act(() => persistClientSettingsPatch({ wordWrap }, async () => {}));

it("follows a changed word wrap default while mounted", async () => {
  await ensureClientSettingsHydrated();
  await setWordWrap(false);
  await using screen = await render(
    <MarkdownCodeBlock
      code="a long line"
      language="text"
      fenceTitle={null}
      theme="light"
      isStreaming={false}
    >
      <pre>
        <code>a long line</code>
      </pre>
    </MarkdownCodeBlock>,
    { router: false }, // The code block reads no route state.
  );
  const block = () => screen.container.querySelector(".chat-markdown-codeblock");
  expect(block()?.getAttribute("data-wrap")).toBe("false");

  await setWordWrap(true);
  await expect.element(screen.getByRole("button", { name: "Disable line wrap" })).toBeVisible();
  expect(block()?.getAttribute("data-wrap")).toBe("true");
});

it("copies a fenced command without the fence's closing newline", async () => {
  await ensureClientSettingsHydrated();
  await using screen = await render(
    <MarkdownCodeBlock
      code={"sudo pacman -S patchelf\n"}
      language="bash"
      fenceTitle={null}
      theme="light"
      isStreaming={false}
    >
      <pre>
        <code>sudo pacman -S patchelf</code>
      </pre>
    </MarkdownCodeBlock>,
    { router: false }, // The code block reads no route state.
  );
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await screen.getByRole("button", { name: "Copy code" }).click();
  await vi.waitFor(() => expect(write).toHaveBeenCalledWith("sudo pacman -S patchelf"));
});

it("keeps Copy in view while a long block scrolls, below the chat's top fade", async () => {
  await ensureClientSettingsHydrated();
  const code = Array.from({ length: 200 }, (_, line) => `line ${line}`).join("\n");
  const block = (
    <MarkdownCodeBlock
      code={code}
      language="text"
      fenceTitle={null}
      theme="light"
      isStreaming={false}
    >
      <pre>
        <code>{code}</code>
      </pre>
    </MarkdownCodeBlock>
  );
  for (const [className, fade] of [
    ["", 0],
    ["messages-timeline-scroll topbar-scroll-fade", 24],
  ] as const) {
    await using screen = await render(
      <div data-testid="scroller" className={className} style={{ height: 300, overflowY: "auto" }}>
        <div className="chat-markdown">{block}</div>
      </div>,
      { router: false }, // The code block reads no route state.
    );
    const scroller = screen.getByTestId("scroller").element();
    scroller.scrollTop = 1_000;
    expect(scroller.scrollTop).toBe(1_000);
    const top = scroller.getBoundingClientRect().top + fade;
    const copy = screen.getByRole("button", { name: "Copy code" }).element();
    expect(copy.getBoundingClientRect().top).toBeGreaterThanOrEqual(top);
    expect(copy.getBoundingClientRect().bottom).toBeLessThan(top + 60);
  }
});
