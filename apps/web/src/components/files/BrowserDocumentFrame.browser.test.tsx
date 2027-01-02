import {
  FILE_PREVIEW_SCROLL_SCRIPT,
  HTML_RENDER_ESCAPE_SCRIPT,
  HTML_RENDER_SELECTION_SCRIPT,
  injectHtmlRenderBootstrap,
  readFilePreviewScroll,
} from "@t3tools/shared/htmlRender";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { render } from "../../../test/render";

import { HtmlRenderDialog } from "../chat/HtmlRenderDialog";
import type { AssistantCitationSourceAnchor } from "~/lib/assistantTextSelection";
import { BrowserDocumentFrame, HtmlRenderDocument } from "./BrowserDocumentFrame";
import { PreviewPositionKey } from "./previewPosition";

const links = vi.hoisted(() => ({
  openLink: vi.fn(async () => undefined),
  openChangeRequestLink: vi.fn(() => false),
  openIssueLink: vi.fn(() => true),
}));
vi.mock("~/browser/useOpenLink", () => ({ useOpenLink: () => links.openLink }));
vi.mock("~/lib/openPullRequestLink", () => ({
  useOpenChangeRequestLink: () => links.openChangeRequestLink,
}));
vi.mock("~/lib/openIssueLink", () => ({ useOpenIssueLink: () => links.openIssueLink }));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig } = await import("@t3tools/shared/keybindings");
  const keybindings = compileResolvedKeybindingsConfig([
    { key: "mod+shift+]", command: "thread.next" },
  ]);
  return { ...actual, primaryServerKeybindingsAtom: Atom.make(keybindings) };
});

const sizeChanged = (height: number) => ({
  jsonrpc: "2.0",
  method: "ui/notifications/size-changed",
  params: { height },
});

describe("HtmlRenderDocument", () => {
  it("offers the same selection toolbar for preview text as for replies", async () => {
    const html = injectHtmlRenderBootstrap(
      '<!doctype html><html><body style="margin:0;height:1500px"><span style="position:absolute;top:276px">Revenue</span></body></html>',
    );
    const src = URL.createObjectURL(
      new Blob([html, HTML_RENDER_SELECTION_SCRIPT], { type: "text/html" }),
    );
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const onCite = vi.fn(() => true);
    const onAskInSideChat = vi.fn(() => true);
    await using screen = await render(
      <div data-testid="scrollport" style={{ height: 300, overflowY: "auto" }}>
        <div className="relative" style={{ height: 1500 }}>
          <HtmlRenderDocument
            src={src}
            title="Chart"
            className="block size-full"
            onCite={onCite}
            onAskInSideChat={onAskInSideChat}
          />
        </div>
      </div>,
    );
    const revenue = page.frameLocator(screen.getByTitle("Chart")).getByText("Revenue");
    await revenue.dblClick();
    const cite = screen.getByRole("button", { name: "Cite selection in composer" });
    await expect.element(cite).toBeVisible();
    const menu = screen.getByRole("toolbar", { name: "Selection actions" });
    expect(menu.element().getBoundingClientRect().bottom).toBeLessThanOrEqual(
      screen.getByTestId("scrollport").element().getBoundingClientRect().bottom,
    );
    await menu.getByRole("button", { name: "Ask in side chat" }).click();
    expect(onAskInSideChat).toHaveBeenCalledWith("Revenue");
    expect(onCite).not.toHaveBeenCalled();
    await expect.element(menu).not.toBeInTheDocument();
    await revenue.click();
    await revenue.dblClick();
    await expect.element(cite).toBeVisible();
    await userEvent.keyboard("{Tab}");
    await expect.element(cite).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(onCite).toHaveBeenCalledWith("Revenue", undefined);
    await expect.element(cite).not.toBeInTheDocument();
  });

  it("cites preview text in a reply with a source anchor on that text", async () => {
    const html = injectHtmlRenderBootstrap(
      '<!doctype html><html><body style="margin:0"><span style="position:absolute;top:60px;left:40px">Revenue</span></body></html>',
    );
    const src = URL.createObjectURL(
      new Blob([html, HTML_RENDER_SELECTION_SCRIPT], { type: "text/html" }),
    );
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const onCite = vi.fn((_text: string, _anchor?: AssistantCitationSourceAnchor) => true);
    await using screen = await render(
      <div data-assistant-citation-viewport="" style={{ height: 300 }}>
        <div className="relative" data-assistant-citation-source="reply" style={{ height: 300 }}>
          <HtmlRenderDocument src={src} title="Chart" className="block size-full" onCite={onCite} />
        </div>
      </div>,
    );
    await page.frameLocator(screen.getByTitle("Chart")).getByText("Revenue").dblClick();
    await screen.getByRole("button", { name: "Cite selection in composer" }).click();

    expect(onCite).toHaveBeenCalledOnce();
    const [text, anchor] = onCite.mock.calls[0]!;
    expect(text).toBe("Revenue");
    expect(anchor?.source.dataset.assistantCitationSource).toBe("reply");
    expect(anchor?.clickedAt).toBeDefined();
    const frame = screen.getByTitle("Chart").element().getBoundingClientRect();
    const quoted = anchor!.range.getBoundingClientRect();
    expect(Math.round(quoted.left - frame.left)).toBe(40);
    // The selected glyphs can start a little below the line box, depending on the font.
    expect(quoted.top - frame.top).toBeGreaterThanOrEqual(60);
    expect(quoted.top - frame.top).toBeLessThan(70);
    expect(quoted.width).toBeLessThan(frame.width / 2);
  });

  it("keeps the selection toolbar inside the frame wherever the page says the selection is", async () => {
    const places: Array<[left: number, top: number, bottom: number]> = [
      [1e308, 1e308, 1e308],
      [-1e308, -1e308, -1e308],
      [-1e308, -1e308, 1e308],
      [1e308, 1e308, -1e308],
      [10, 290, 1e308],
    ];
    const invalid = [NaN, Infinity, -Infinity];
    // Each press reports the next place; the selected text names it.
    const html = `<!doctype html><button style="position:absolute;top:0;left:0">Report</button><script>
      const places = [${[...places, ...invalid.map((value) => [value, value, value])].map((place) => `[${place.join()}]`).join()}];
      let next = 0;
      document.querySelector("button").onclick = () => {
        const [left, top, bottom] = places[next];
        const params = { text: "place " + next++, left, top, bottom };
        parent.postMessage({ jsonrpc: "2.0", method: "t3/notifications/selection", params }, "*");
        parent.postMessage("reported " + next, "*");
      };
    </script>`;
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const reported = vi.fn();
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    window.addEventListener("message", (event) => reported(event.data), {
      signal: listener.signal,
    });
    const onCite = vi.fn((_text: string, _anchor?: AssistantCitationSourceAnchor) => true);
    await using screen = await render(
      <div data-testid="scrollport" style={{ height: 300, overflowY: "auto" }}>
        <div className="relative" style={{ height: 600 }}>
          <HtmlRenderDocument
            src={src}
            title="Chart"
            className="block size-full"
            onCite={onCite}
            onAskInSideChat={() => true}
          />
        </div>
      </div>,
    );
    const frame = screen.getByTitle("Chart");
    const report = page.frameLocator(frame).getByRole("button", { name: "Report" });
    const scrollport = screen.getByTestId("scrollport").element();
    const menu = screen.getByRole("toolbar", { name: "Selection actions" });

    for (const index of places.keys()) {
      await report.click();
      await expect.element(menu).toBeVisible();
      const outer = frame.element().getBoundingClientRect();
      const inner = menu.element().getBoundingClientRect();
      expect(inner.top).toBeGreaterThanOrEqual(outer.top);
      expect(inner.left).toBeGreaterThanOrEqual(outer.left);
      expect(inner.bottom).toBeLessThanOrEqual(outer.bottom);
      expect(inner.right).toBeLessThanOrEqual(outer.right);
      expect(scrollport.scrollHeight).toBe(600);
      expect(scrollport.scrollWidth).toBe(scrollport.clientWidth);
      // Citing closes the toolbar, so the next place opens a new one.
      await menu.getByRole("button", { name: "Cite selection in composer" }).click();
      expect(onCite).toHaveBeenLastCalledWith(`place ${index}`, undefined);
      await expect.element(menu).not.toBeInTheDocument();
    }
    for (const index of invalid.keys()) {
      await report.click();
      await vi.waitFor(() =>
        expect(reported).toHaveBeenCalledWith(`reported ${places.length + index + 1}`),
      );
      await expect.element(menu).not.toBeInTheDocument();
    }
  });

  // A drag gives no user activation after its press, so Chromium ends it 5 s into a slow one.
  it("follows a selection that is still growing after user activation has ended", async () => {
    const html = "<!doctype html><p>Revenue grew</p>";
    const src = URL.createObjectURL(
      new Blob([html, HTML_RENDER_SELECTION_SCRIPT], { type: "text/html" }),
    );
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const onCite = vi.fn(() => true);
    await using screen = await render(
      <div className="relative" style={{ height: 300 }}>
        <HtmlRenderDocument src={src} title="Chart" className="block size-full" onCite={onCite} />
      </div>,
    );
    await page.frameLocator(screen.getByTitle("Chart")).getByText("Revenue grew").click();
    Object.defineProperty(navigator, "userActivation", {
      configurable: true,
      value: { isActive: false, hasBeenActive: true },
    });
    using _activation = {
      [Symbol.dispose]: () => void Reflect.deleteProperty(navigator, "userActivation"),
    };
    await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}");
    await screen.getByRole("button", { name: "Cite selection in composer" }).click();
    expect(onCite).toHaveBeenCalledWith("Revenue grew", undefined);
  });

  it("closes the selection toolbar of an inline preview on Escape", async () => {
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><body><span>Revenue</span><script>
      // A selection report is still waiting for its frame when the key arrives.
      addEventListener("keydown", ({ key }) => {
        document.dispatchEvent(new Event("selectionchange"));
        requestAnimationFrame(() => parent.postMessage({ pressed: key }, "*"));
      }, true);
    </script></body></html>`);
    const pressed = vi.fn();
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    window.addEventListener("message", ({ data }) => data?.pressed && pressed(data.pressed), {
      signal: listener.signal,
    });
    const src = URL.createObjectURL(
      new Blob([html, HTML_RENDER_SELECTION_SCRIPT], { type: "text/html" }),
    );
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    await using screen = await render(
      <HtmlRenderDocument src={src} title="Chart" onCite={() => true} />,
    );
    await page.frameLocator(screen.getByTitle("Chart")).getByText("Revenue").dblClick();
    const cite = screen.getByRole("button", { name: "Cite selection in composer" });
    await expect.element(cite).toBeVisible();
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(pressed).toHaveBeenCalledWith("Escape"));
    await expect.element(cite).not.toBeInTheDocument();
  });

  it("closes the selection toolbar when the preview scrolls while the toolbar has focus", async () => {
    const html = injectHtmlRenderBootstrap(
      `<!doctype html><html><body style="margin:0;height:3000px"><span style="position:absolute;top:100px">Revenue</span><script>
        addEventListener("message", ({ data }) => data === "scroll" && scrollBy(0, 40));
        addEventListener("scroll", () => parent.postMessage({ scrolledTo: scrollY }, "*"));
      </script></body></html>`,
    );
    const scrolled = vi.fn();
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    window.addEventListener("message", ({ data }) => data?.scrolledTo && scrolled(), {
      signal: listener.signal,
    });
    const src = URL.createObjectURL(
      new Blob([html, HTML_RENDER_SELECTION_SCRIPT], { type: "text/html" }),
    );
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    await using screen = await render(
      <div style={{ height: 300 }}>
        <HtmlRenderDocument src={src} title="Chart" onCite={() => true} />
      </div>,
    );
    const frame = screen.getByTitle("Chart");
    await page.frameLocator(frame).getByText("Revenue").dblClick();
    const cite = screen.getByRole("button", { name: "Cite selection in composer" });
    await expect.element(cite).toBeVisible();
    await userEvent.tab();
    await expect.element(cite).toHaveFocus();
    (frame.element() as HTMLIFrameElement).contentWindow?.postMessage("scroll", "*");
    await vi.waitFor(() => expect(scrolled).toHaveBeenCalled());
    await expect.element(cite).not.toBeInTheDocument();
  });

  it("focuses the fullscreen document and closes only on an unhandled plain Escape", async () => {
    const reported = vi.fn();
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    window.addEventListener("message", (event) => reported(event.data), {
      signal: listener.signal,
    });
    const html =
      injectHtmlRenderBootstrap(`<!doctype html><html><body><script>
      parent.postMessage("Preview loaded", "*");
      document.addEventListener("keydown", (event) => {
        if (event.key !== "Escape" || document.body.dataset.escaped) return;
        event.preventDefault();
        document.body.dataset.escaped = "true";
        parent.postMessage("Preview handled Escape", "*");
      });
      document.addEventListener("keyup", ({ key }) => {
        if (key === "Control") parent.postMessage("Preview released Control", "*");
      });
    </script></body></html>`) + HTML_RENDER_ESCAPE_SCRIPT;
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const onClose = vi.fn();
    await using _screen = await render(
      <HtmlRenderDialog
        src={src}
        htmlRender={{ attachmentId: "report", title: "Report", height: 300 }}
        onClose={onClose}
      />,
    );

    const frame = page.getByRole("dialog").getByTitle("Report");
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith("Preview loaded"));
    await expect.element(frame).toHaveFocus();
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith("Preview handled Escape"));
    expect(onClose).not.toHaveBeenCalled();

    await userEvent.keyboard("{Control>}{Escape}{/Control}");
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith("Preview released Control"));
    expect(onClose).not.toHaveBeenCalled();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledOnce());

    const zoomIn = page.getByRole("button", { name: "Zoom in" });
    await zoomIn.click();
    await expect.element(zoomIn).toHaveFocus();
    await userEvent.keyboard("{Control>}{Escape}{/Control}");
    expect(onClose).toHaveBeenCalledOnce();
    await userEvent.keyboard("{Escape}");
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it("reports the rounded-up height at each frame width and ignores other windows", async () => {
    using pageUrl = (() => {
      const page = injectHtmlRenderBootstrap(
        '<!doctype html><html style="width:250px;height:600.4px"><body></body></html>',
      );
      const url = URL.createObjectURL(new Blob([page], { type: "text/html" }));
      return { url, [Symbol.dispose]: () => URL.revokeObjectURL(url) };
    })();
    const onContentHeight = vi.fn();
    await using screen = await render(
      <HtmlRenderDocument src={pageUrl.url} title="Report" onContentHeight={onContentHeight} />,
    );

    const frame = screen.getByTitle("Report").element() as HTMLIFrameElement;
    await vi.waitFor(() =>
      expect(onContentHeight).toHaveBeenCalledWith(601, { width: frame.clientWidth, height: 601 }),
    );

    const nextWidth = frame.clientWidth + 100;
    frame.style.width = `${nextWidth}px`;
    await vi.waitFor(() =>
      expect(onContentHeight).toHaveBeenCalledWith(601, { width: nextWidth, height: 601 }),
    );

    // Listeners run in registration order, so once this one sees the message the frame's has too.
    const delivered = new Promise<void>((resolve) =>
      window.addEventListener("message", () => resolve(), { once: true }),
    );
    window.postMessage(sizeChanged(999), "*");
    await delivered;
    expect(onContentHeight).toHaveBeenCalledTimes(2);
  });

  it("opens a clicked image with the other images of its block in the viewer", async () => {
    const swatch = (color: string) =>
      `data:image/svg+xml,${encodeURIComponent(
        `<svg xmlns="http://www.w3.org/2000/svg" width="80" height="50"><rect width="80" height="50" fill="${color}"/></svg>`,
      )}`;
    const html = injectHtmlRenderBootstrap(
      `<!doctype html><html><body><div>${["Red", "Green", "Blue"]
        .map((name) => `<img alt="${name}" src="${swatch(name.toLowerCase())}">`)
        .join("")}</div></body></html>`,
    );
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    await using screen = await render(<HtmlRenderDocument src={src} title="Swatches" />);

    await page.frameLocator(screen.getByTitle("Swatches")).getByAltText("Green").click();

    const viewer = page.getByRole("dialog", { name: "Expanded image preview" });
    await expect.element(viewer.getByAltText("Green")).toBeVisible();
    await expect.element(viewer.getByRole("button", { name: "Next media" })).toBeVisible();
    await expect.element(viewer.getByRole("button", { name: "Previous media" })).toBeVisible();
  });

  it("opens a clicked issue link beside the thread, as chat Markdown does", async () => {
    const issueUrl = "https://github.com/pingdotgg/t3code/issues/41939";
    const html = injectHtmlRenderBootstrap(
      `<!doctype html><html><body><a href="${issueUrl}">Issue #41939</a></body></html>`,
    );
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const threadRef = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("thread"));
    await using screen = await render(
      <HtmlRenderDocument src={src} title="Links" threadRef={threadRef} />,
    );

    await page.frameLocator(screen.getByTitle("Links")).getByRole("link").click();

    // The frame tries the pull request handler first, then settles the click in the same call.
    await vi.waitFor(() => expect(links.openChangeRequestLink).toHaveBeenCalled());
    expect(links.openLink).not.toHaveBeenCalled();
    expect(links.openIssueLink).toHaveBeenCalledWith(
      expect.anything(),
      issueUrl,
      threadRef.environmentId,
    );
  });

  it("cancels a clicked thread link so the frame does not navigate away from the report", async () => {
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><body>
      <a href="t3-thread://v2/environment/thread">Open owner</a>
      <script>
        document.addEventListener("click", (event) => {
          parent.postMessage({ linkClick: true, cancelled: event.defaultPrevented }, "*");
        });
      </script>
    </body></html>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const reported = vi.fn();
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    window.addEventListener(
      "message",
      (event) => {
        if (event.data?.linkClick) reported(event.data.cancelled);
      },
      { signal: listener.signal },
    );
    await using screen = await render(<HtmlRenderDocument src={src} title="Report" />);

    await page.frameLocator(screen.getByTitle("Report")).getByRole("link").click();

    await vi.waitFor(() => expect(reported).toHaveBeenCalled());
    expect(reported).toHaveBeenCalledWith(true);
  });

  it("forwards Ctrl+Shift+] typed as } on a Japanese keyboard", async () => {
    using _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux x86_64");
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><body><p>Loading</p><script>
      addEventListener("message", (event) => {
        if (event.data?.params?.shortcuts) document.querySelector("p").textContent = "Ready";
      });
    </script></body></html>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const forwarded = vi.fn();
    await using screen = await render(<HtmlRenderDocument src={src} title="Keys" />);
    const frame = screen.getByTitle("Keys");
    (frame.element() as HTMLIFrameElement).addEventListener("keydown", (event) =>
      forwarded(event.key),
    );

    await page.frameLocator(frame).getByText("Ready").click();
    // JIS types "}" on the Backslash key with Shift; ctrl (2) + shift (8).
    for (const type of ["rawKeyDown", "keyUp"] as const) {
      await cdp().send("Input.dispatchKeyEvent", {
        type,
        modifiers: 10,
        key: "}",
        code: "Backslash",
        windowsVirtualKeyCode: 221,
      });
    }

    await vi.waitFor(() => expect(forwarded).toHaveBeenCalledWith("}"));
  });

  it("opens the visible image beneath opacity-zero stacked images", async () => {
    const swatch = (color: string) =>
      `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="${color}"/></svg>`)}`;
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><head><style>
      .stage { position: relative; width: 80px; height: 80px; }
      .stage > img, .stage > div { position: absolute; inset: 0; width: 80px; height: 80px; }
      .slide { opacity: 0; }
      .slide.on { opacity: 1; }
      .slide img { width: 80px; height: 80px; }
    </style></head><body>
      <div id="wrapped" class="stage">
        <div class="slide on"><img alt="Riviera" src="${swatch("#1b7a8c")}"></div>
        <div class="slide"><img alt="Hidden" src="${swatch("#333333")}"></div>
      </div>
      <div id="mutating" class="stage">
        <img alt="Underneath" src="${swatch("#2d6a4f")}">
        <img id="fader" alt="Top" src="${swatch("#d97706")}">
      </div>
      <script>
        document.getElementById("fader").addEventListener("click", (event) => {
          event.currentTarget.style.opacity = "0";
        });
      </script>
    </body></html>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    await using screen = await render(
      <HtmlRenderDocument src={src} title="Gallery" className="h-72 w-60" />,
    );

    const frame = page.frameLocator(screen.getByTitle("Gallery"));
    await frame.getByAltText("Hidden").click();
    await expect
      .element(page.getByRole("dialog").getByRole("img", { name: "Riviera" }))
      .toBeVisible();
    await page.getByRole("button", { name: "Close image preview" }).click();
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();

    await frame.getByAltText("Top").click();
    await expect.element(page.getByRole("dialog").getByRole("img", { name: "Top" })).toBeVisible();
  });

  it("leaves images the page zooms in place to the page", async () => {
    const swatch = (color: string) =>
      `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="${color}"/></svg>`)}`;
    const html = injectHtmlRenderBootstrap(`<!doctype html><html><head><style>
      img { display: block; width: 40px; height: 40px; }
      #eased { transition: transform 1s 200ms; }
      #eased.zoomed { transform: scale(2); }
      #faded { transition: filter 1s; }
      #faded.selected { filter: brightness(0.5); }
    </style></head><body>
      <img id="resized" alt="Resized" src="${swatch("#1b7a8c")}">
      <img id="eased" alt="Eased" src="${swatch("#d97706")}">
      <img id="faded" alt="Faded" src="${swatch("#2d6a4f")}">
      <script>
        document.getElementById("resized").addEventListener("click", (event) => {
          event.currentTarget.style.width = "80px";
          parent.postMessage("zoomed resized", "*");
        });
        document.getElementById("eased").addEventListener("click", (event) => {
          event.currentTarget.classList.add("zoomed");
          parent.postMessage("zoomed eased", "*");
        });
        document.getElementById("faded").addEventListener("click", (event) => {
          event.currentTarget.classList.add("selected");
        });
      </script>
    </body></html>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const reported = vi.fn();
    const listener = new AbortController();
    using _listener = { [Symbol.dispose]: () => listener.abort() };
    window.addEventListener("message", (event) => reported(event.data), {
      signal: listener.signal,
    });
    await using screen = await render(
      <HtmlRenderDocument src={src} title="Zoom" className="h-72 w-60" />,
    );

    const frame = page.frameLocator(screen.getByTitle("Zoom"));
    await frame.getByAltText("Resized").click();
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith("zoomed resized"));
    await frame.getByAltText("Eased").click();
    await vi.waitFor(() => expect(reported).toHaveBeenCalledWith("zoomed eased"));
    await frame.getByAltText("Faded").click();
    await expect
      .element(page.getByRole("dialog").getByRole("img", { name: "Faded" }))
      .toBeVisible();
  });
});

it("keeps the chat in place when a label far from its hidden radio is clicked", async () => {
  const html = injectHtmlRenderBootstrap(`<!doctype html><html><head><style>
    .r > input { position: absolute; opacity: 0; pointer-events: none; }
    .fill { height: 1400px; }
  </style></head><body><div class="r">
    <input type="radio" name="opt" id="opt-a" checked>
    <input type="radio" name="opt" id="opt-b">
    <label for="opt-a">Top A</label><label for="opt-b">Top B</label>
    <div class="fill"></div>
    <label for="opt-a">A</label><label for="opt-b">B</label>
  </div><script>
    document.getElementById("opt-b").addEventListener("change", function() {
      parent.postMessage({ type: "radio-changed", id: "opt-b" }, "*");
    });
  </script></body></html>`);
  const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
  const scroller = document.createElement("div");
  scroller.style.cssText = "height: 400px; overflow: auto; width: 728px;";
  const changed = vi.fn();
  const messages = new AbortController();
  using _messages = { [Symbol.dispose]: () => messages.abort() };
  window.addEventListener(
    "message",
    (event) => {
      if (event.data?.type === "radio-changed") changed(event.data.id);
    },
    { signal: messages.signal },
  );
  const contentHeight = vi.fn((height: number) => {
    scroller.style.setProperty("--content-height", `${height}px`);
  });
  await using screen = await render(
    <>
      <style>{`iframe[title="Toggle"] {
        display: block; width: 100%; height: var(--content-height, 120px); border: 0;
      }`}</style>
      <div style={{ height: 600 }} />
      <HtmlRenderDocument src={src} title="Toggle" onContentHeight={contentHeight} />
      <div style={{ height: 100 }} />
    </>,
    { container: scroller },
  );

  const frame = screen.getByTitle("Toggle").element() as HTMLIFrameElement;
  await vi.waitFor(() => expect(frame.getBoundingClientRect().height).toBeGreaterThan(1400));
  scroller.scrollTop = scroller.scrollHeight;
  const scrollTop = scroller.scrollTop;

  await page.frameLocator(screen.getByTitle("Toggle")).getByText("B", { exact: true }).click();

  await vi.waitFor(() => expect(changed).toHaveBeenCalledWith("opt-b"));
  expect(scroller.scrollTop).toBe(scrollTop);
});

const scrollIntoViewPage = injectHtmlRenderBootstrap(`<!doctype html><html><head><style>
  .fill { height: 1400px; }
  .panel { height: 200px; overflow: auto; }
  .card { height: 100px; overflow: hidden; }
  .gap { height: 600px; }
  .card .gap { height: 300px; }
</style></head><body>
  <nav id="top">Index</nav>
  <div class="fill"></div>
  <div class="panel" id="panel"><div class="gap"></div>
    <div class="card" id="card"><div class="gap"></div><p id="deep">Deep</p></div>
  </div>
<script>
  addEventListener("message", function(event) {
    if (event.data?.type !== "scroll-into-view") return;
    document.getElementById(event.data.id).scrollIntoView({ block: "nearest" });
    parent.postMessage({
      type: "scrolled",
      id: event.data.id,
      card: document.getElementById("card").scrollTop,
      panel: document.getElementById("panel").scrollTop,
      page: document.scrollingElement.scrollTop,
    }, "*");
  });
</script></body></html>`);

// Inline chat frames are fitted and contained; the expanded view keeps native scrolling, since
// its dialog scroller is how the page's own navigation reaches a section.
it.each([
  { name: "a fitted inline frame", containScroll: true, fitted: true },
  { name: "a fitted expanded frame", containScroll: false, fitted: true },
  { name: "a capped inline frame", containScroll: true, fitted: false },
])(
  "scrolls only what it should when a page script scrolls into view in $name",
  async (frameCase) => {
    const src = URL.createObjectURL(new Blob([scrollIntoViewPage], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    const scroller = document.createElement("div");
    scroller.style.cssText = "height: 400px; overflow: auto; width: 728px;";
    const scrolled = vi.fn();
    const messages = new AbortController();
    using _messages = { [Symbol.dispose]: () => messages.abort() };
    window.addEventListener(
      "message",
      (event) => {
        if (event.data?.type === "scrolled") scrolled(event.data);
      },
      { signal: messages.signal },
    );
    const contentHeight = vi.fn((height: number) => {
      if (frameCase.fitted) scroller.style.setProperty("--content-height", `${height}px`);
    });
    await using screen = await render(
      <>
        <style>{`iframe[title="Index"] {
        display: block; width: 100%; height: var(--content-height, 300px); border: 0;
      }`}</style>
        <div style={{ height: 600 }} />
        <HtmlRenderDocument
          src={src}
          title="Index"
          containScroll={frameCase.containScroll}
          onContentHeight={contentHeight}
        />
        <div style={{ height: 100 }} />
      </>,
      { container: scroller },
    );

    const frame = screen.getByTitle("Index").element() as HTMLIFrameElement;
    await vi.waitFor(() => expect(contentHeight).toHaveBeenCalled());
    if (frameCase.fitted) {
      await vi.waitFor(() => expect(frame.getBoundingClientRect().height).toBeGreaterThan(1400));
    }
    scroller.scrollTop = scroller.scrollHeight;
    const scrollTop = scroller.scrollTop;

    frame.contentWindow?.postMessage({ type: "scroll-into-view", id: "deep" }, "*");
    await vi.waitFor(() =>
      expect(scrolled).toHaveBeenCalledWith(expect.objectContaining({ id: "deep" })),
    );
    const deep = scrolled.mock.lastCall?.[0];
    // Every scroller inside the page moves, as the browser would: the clipped card, its panel,
    // and in a capped frame the page itself.
    expect(deep.card).toBeGreaterThan(0);
    expect(deep.panel).toBeGreaterThan(0);
    if (!frameCase.fitted) expect(deep.page).toBeGreaterThan(0);
    expect(scroller.scrollTop).toBe(scrollTop);

    frame.contentWindow?.postMessage({ type: "scroll-into-view", id: "top" }, "*");
    await vi.waitFor(() =>
      expect(scrolled).toHaveBeenCalledWith(expect.objectContaining({ id: "top" })),
    );
    if (frameCase.containScroll) expect(scroller.scrollTop).toBe(scrollTop);
    else expect(scroller.scrollTop).toBeLessThan(scrollTop);
  },
);

it("keeps the first and last selected card rings inside the fitted renderer frame", async () => {
  const html = injectHtmlRenderBootstrap(`<!doctype html><html><head><style>
    main { display: grid; gap: 12px; }
    button { box-sizing: border-box; width: 100%; height: 72px; border: 0; }
    button[aria-pressed="true"] { outline: 3px solid blue; outline-offset: 2px; }
  </style></head><body><main>
    <button id="first" aria-pressed="false">Meadow</button>
    <button id="middle" aria-pressed="false">Harbor</button>
    <button id="last" aria-pressed="false">Orchid</button>
  </main><script>
    document.querySelectorAll("button").forEach(function(button) {
      button.addEventListener("click", function() {
        document.querySelectorAll("button").forEach(function(card) {
          card.setAttribute("aria-pressed", String(card === button));
        });
      });
    });
    window.addEventListener("message", function(event) {
      if (event.source !== window.parent || event.data.type !== "select-card") return;
      var button = document.getElementById(event.data.id);
      button.click();
      var rect = button.getBoundingClientRect();
      var style = getComputedStyle(button);
      var ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
      window.parent.postMessage({
        type: "selected-card-bounds",
        id: button.id,
        selected: button.getAttribute("aria-pressed") === "true",
        ring: ring,
        left: rect.left - ring,
        right: rect.right + ring,
        top: rect.top - ring,
        bottom: rect.bottom + ring,
        pageHeight: document.documentElement.getBoundingClientRect().height,
        viewportHeight: window.innerHeight,
        viewportWidth: window.innerWidth,
        scrollWidth: document.documentElement.scrollWidth
      }, "*");
    });
  </script></body></html>`);
  const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
  using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
  const container = document.createElement("div");
  container.style.width = "728px";
  const reports = new Map<
    string,
    {
      selected: boolean;
      ring: number;
      left: number;
      right: number;
      top: number;
      bottom: number;
      pageHeight: number;
      viewportHeight: number;
      viewportWidth: number;
      scrollWidth: number;
    }
  >();
  const messages = new AbortController();
  using _messages = { [Symbol.dispose]: () => messages.abort() };
  window.addEventListener(
    "message",
    (event) => {
      const frame = container.querySelector("iframe");
      if (event.source === frame?.contentWindow && event.data?.type === "selected-card-bounds") {
        reports.set(event.data.id, event.data);
      }
    },
    { signal: messages.signal },
  );
  const contentHeight = vi.fn((height: number) => {
    container.style.setProperty("--content-height", `${height}px`);
  });
  await using screen = await render(
    <>
      <style>{`iframe[title="Edge cards"] {
        display: block; width: 100%; height: var(--content-height, 120px); border: 0;
      }`}</style>
      <HtmlRenderDocument src={src} title="Edge cards" onContentHeight={contentHeight} />
    </>,
    { container },
  );

  await vi.waitFor(() => expect(contentHeight).toHaveBeenCalled());
  const frame = screen.getByTitle("Edge cards").element() as HTMLIFrameElement;
  await vi.waitFor(() => {
    expect(frame.getBoundingClientRect().height).toBe(contentHeight.mock.lastCall?.[0]);
  });

  for (const id of ["first", "last"]) {
    frame.contentWindow?.postMessage({ type: "select-card", id }, "*");
    await vi.waitFor(() => expect(reports.get(id)?.selected).toBe(true));
    const bounds = reports.get(id)!;
    expect(bounds.ring).toBe(5);
    expect(bounds.viewportWidth).toBe(728);
    expect(bounds.pageHeight).toBe(contentHeight.mock.lastCall?.[0]);
    expect(bounds.viewportHeight).toBe(bounds.pageHeight);
    expect(bounds.left).toBeGreaterThanOrEqual(0);
    expect(bounds.top).toBeGreaterThanOrEqual(0);
    expect(bounds.right).toBeLessThanOrEqual(bounds.viewportWidth);
    expect(bounds.bottom).toBeLessThanOrEqual(bounds.viewportHeight);
    expect(bounds.scrollWidth).toBeLessThanOrEqual(bounds.viewportWidth);
  }
});

describe("BrowserDocumentFrame", () => {
  it("keeps a page on screen until its next revision has loaded", async () => {
    using pages = (() => {
      const urls = ["first", "second", "third"].map((name) =>
        URL.createObjectURL(new Blob([`<p>${name}</p>`], { type: "text/html" })),
      );
      return { urls, [Symbol.dispose]: () => urls.forEach((url) => URL.revokeObjectURL(url)) };
    })();
    const [first, second, third] = pages.urls as [string, string, string];
    const frame = (revision: string, src: string) => (
      <div className="flex h-75 w-100 flex-col">
        <BrowserDocumentFrame
          src={src}
          title="Report"
          pdf={false}
          documentKey={`report:${revision}`}
          documentId="report"
        />
      </div>
    );
    await using screen = await render(frame("1", first));
    const srcs = () => Array.from(screen.container.querySelectorAll("iframe"), (f) => f.src);
    const onScreen = () => {
      const box = screen.container.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + 10);
      return hit instanceof HTMLIFrameElement ? hit.src : null;
    };
    await vi.waitFor(() => expect(onScreen()).toBe(first));

    // The incoming frame cannot have loaded when it is inserted, so the current page must cover it.
    const atInsertion = new Promise<string | null>((resolve) => {
      const observer = new MutationObserver(() => {
        if (!srcs().includes(second)) return;
        observer.disconnect();
        resolve(onScreen());
      });
      observer.observe(screen.container, { childList: true, subtree: true });
    });
    await screen.rerender(frame("2", second));
    expect(await atInsertion).toBe(first);
    await vi.waitFor(() => expect(srcs()).toEqual([second]));
    expect(onScreen()).toBe(second);

    await screen.rerender(frame("3", third));
    await screen.rerender(frame("2", second));
    expect(srcs(), "returning to the shown revision kept the pending frame").toEqual([second]);
    await screen.rerender(frame("3", third));
    await vi.waitFor(() => expect(onScreen()).toBe(third));
  });

  it("opens the next revision where the reader left the page", async () => {
    // The first page scrolls itself, as a reader would; the second is served without scrolling.
    const tall = '<div style="height:5000px">report</div>';
    using pages = (() => {
      const urls = [
        `${tall}<script>addEventListener("load",()=>scrollTo(0,1200))</script>`,
        tall,
      ].map((body) =>
        URL.createObjectURL(new Blob([body + FILE_PREVIEW_SCROLL_SCRIPT], { type: "text/html" })),
      );
      return { urls, [Symbol.dispose]: () => urls.forEach((url) => URL.revokeObjectURL(url)) };
    })();
    const [first, second] = pages.urls as [string, string];
    const reports: Array<{ source: MessageEventSource | null; y: number }> = [];
    const onMessage = (event: MessageEvent) => {
      const scroll = readFilePreviewScroll(event.data);
      if (scroll !== undefined) reports.push({ source: event.source, y: scroll.y });
    };
    window.addEventListener("message", onMessage);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("message", onMessage) };
    const frame = (revision: string, src: string) => (
      <div className="flex h-75 w-100 flex-col">
        <BrowserDocumentFrame
          src={src}
          title="Report"
          pdf={false}
          documentKey={`report:${revision}`}
          documentId="report"
        />
      </div>
    );
    await using screen = await render(frame("1", first));
    const iframes = () => Array.from(screen.container.querySelectorAll("iframe"));
    await vi.waitFor(() => expect(reports.map((report) => report.y)).toContain(1200));

    await screen.rerender(frame("2", second));
    await vi.waitFor(() => expect(iframes().map((element) => element.src)).toEqual([second]));
    const shown = iframes()[0]!.contentWindow;
    expect(
      reports.filter((report) => report.source === shown).map((report) => report.y),
      "the next revision was uncovered before it took the reader's position",
    ).toContain(1200);
  });

  it("reopens a page where the reader left it after switching threads", async () => {
    const tall = '<div style="height:5000px">report</div>';
    using pages = (() => {
      const urls = [
        `${tall}<script>addEventListener("load",()=>scrollTo(0,1200))</script>`,
        tall,
        tall,
      ].map((body) =>
        URL.createObjectURL(new Blob([body + FILE_PREVIEW_SCROLL_SCRIPT], { type: "text/html" })),
      );
      return { urls, [Symbol.dispose]: () => urls.forEach((url) => URL.revokeObjectURL(url)) };
    })();
    const [first, second, other] = pages.urls as [string, string, string];
    const reports: Array<{ source: MessageEventSource | null; y: number }> = [];
    const onMessage = (event: MessageEvent) => {
      const scroll = readFilePreviewScroll(event.data);
      if (scroll !== undefined) reports.push({ source: event.source, y: scroll.y });
    };
    window.addEventListener("message", onMessage);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("message", onMessage) };
    // Each visit mints a new URL, so only the preview's position key identifies the file.
    const frame = (positionKey: string, src: string) => (
      <PreviewPositionKey key={src} value={positionKey}>
        <div className="flex h-75 w-100 flex-col">
          <BrowserDocumentFrame
            src={src}
            title="Report"
            pdf={false}
            documentKey={`${src}:1`}
            documentId={src}
          />
        </div>
      </PreviewPositionKey>
    );
    await using screen = await render(frame("thread-a:report.html", first));
    await vi.waitFor(() => expect(reports.map((report) => report.y)).toContain(1200));

    await screen.rerender(frame("thread-b:report.html", other));
    const iframe = () => screen.container.querySelector("iframe")!;
    await vi.waitFor(() => expect(iframe().src).toBe(other));
    await screen.rerender(frame("thread-a:report.html", second));
    await vi.waitFor(() => expect(iframe().src).toBe(second));
    const shown = iframe().contentWindow;
    await vi.waitFor(() =>
      expect(
        reports.filter((report) => report.source === shown).map((report) => report.y),
        "the reopened page started from the top",
      ).toContain(1200),
    );
  });

  it("opens the next revision where the reader left the page in a thread pop-out", async () => {
    const tall = '<div style="height:5000px">report</div>';
    using pages = (() => {
      const urls = [
        `${tall}<script>addEventListener("load",()=>scrollTo(0,1200))</script>`,
        tall,
      ].map((body) =>
        URL.createObjectURL(new Blob([body + FILE_PREVIEW_SCROLL_SCRIPT], { type: "text/html" })),
      );
      return { urls, [Symbol.dispose]: () => urls.forEach((url) => URL.revokeObjectURL(url)) };
    })();
    const [first, second] = pages.urls as [string, string];
    const popoutWindow = window.open("about:blank", "", "popup,width=400,height=300");
    if (popoutWindow === null) throw new Error("expected pop-out window to open");
    using _popout = { [Symbol.dispose]: () => popoutWindow.close() };
    const reports: Array<{ source: MessageEventSource | null; y: number }> = [];
    const onMessage = (event: MessageEvent) => {
      const scroll = readFilePreviewScroll(event.data);
      if (scroll !== undefined) reports.push({ source: event.source, y: scroll.y });
    };
    popoutWindow.addEventListener("message", onMessage);
    using _listener = {
      [Symbol.dispose]: () => popoutWindow.removeEventListener("message", onMessage),
    };
    const frame = (revision: string, src: string) =>
      createPortal(
        <OwnerWindowContext value={popoutWindow}>
          <div
            style={{ display: "flex", flexDirection: "column", height: "300px", width: "400px" }}
          >
            <BrowserDocumentFrame
              src={src}
              title="Report"
              pdf={false}
              documentKey={`report:${revision}`}
              documentId="report"
            />
          </div>
        </OwnerWindowContext>,
        popoutWindow.document.body,
      );
    await using screen = await render(frame("1", first));
    const iframes = () => Array.from(popoutWindow.document.querySelectorAll("iframe"));
    await vi.waitFor(() => expect(reports.map((report) => report.y)).toContain(1200));

    await screen.rerender(frame("2", second));
    await vi.waitFor(() => expect(iframes().map((element) => element.src)).toEqual([second]));
    const shown = iframes()[0]!.contentWindow;
    expect(
      reports.filter((report) => report.source === shown).map((report) => report.y),
      "the next revision was uncovered before it took the reader's position",
    ).toContain(1200);
  });
});
