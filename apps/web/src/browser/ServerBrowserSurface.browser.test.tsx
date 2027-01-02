import { EnvironmentId } from "@t3tools/contracts";
import type {
  PreviewStreamControl,
  PreviewStreamEvents,
  PreviewStreamInput,
} from "@t3tools/client-runtime/preview/server-browser-stream";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { act, fakeTimers, render } from "../../test/render";
import { OwnerWindowContext } from "../lib/ownerWindow";

const mocks = vi.hoisted(() => ({
  createClient: vi.fn<(target: unknown, handlers: PreviewStreamEvents) => unknown>(),
  setFrameCap: vi.fn<(maxWidth: number, maxHeight: number) => boolean>(),
  stopClient: vi.fn<() => void>(),
  sent: [] as PreviewStreamInput[],
  access: { url: "ws://preview.test", token: "test" },
  painted: null as (() => void) | null,
  framePainted: null as (() => void) | null,
  upload: vi.fn<() => Promise<void>>(),
}));

vi.mock(import("@t3tools/client-runtime/preview/server-browser-stream"), async (original) => ({
  ...(await original()),
  createPreviewStreamClient: mocks.createClient as never,
  uploadPreviewStreamFiles: mocks.upload,
  createPreviewFramePainter: (_canvas, onPainted) => {
    mocks.painted = onPainted ?? null;
    return {
      paint: (_jpeg, onFramePainted) => {
        mocks.framePainted = onFramePainted ?? null;
      },
      stop: () => undefined,
    };
  },
}));

vi.mock(import("~/state/previewStream"), async (original) => ({
  ...(await original()),
  usePreviewStreamAccess: () => mocks.access as never,
}));

import { ServerBrowserSurface } from "./ServerBrowserSurface";

function setup() {
  mocks.sent.length = 0;
  mocks.painted = null;
  mocks.framePainted = null;
  mocks.setFrameCap.mockReset().mockReturnValue(true);
  mocks.stopClient.mockReset();
  mocks.createClient.mockReset().mockImplementation(() => ({
    send: (input: PreviewStreamInput) => mocks.sent.push(input),
    setFrameCap: mocks.setFrameCap,
    stop: mocks.stopClient,
  }));
}

async function renderSurface(
  controller: PreviewStreamControl["controller"],
  onControlBarHeight?: (height: number) => void,
) {
  const container = document.createElement("div");
  container.style.cssText = "width: 400px; height: 300px; display: flex;";
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(
    await render(
      <ServerBrowserSurface
        environmentId={EnvironmentId.make("environment-copy")}
        threadId="thread-copy"
        tabId="tab-copy"
        visible
        followSize={false}
        className="flex-1"
        {...(onControlBarHeight ? { onControlBarHeight } : {})}
      />,
      { container },
    ),
  );
  await vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalled());
  const handlers = mocks.createClient.mock.calls.at(-1)![1];
  await act(() =>
    handlers.onControl?.({ canOperate: true, controller, generation: 1, dialog: null }),
  );
  mocks.sent.length = 0;
  const input = container.querySelector("textarea")!;
  const canvas = container.querySelector("canvas")!;
  stack.move();
  return { screen, container, input, canvas };
}

const keys = () => mocks.sent.filter((input) => input.type === "key");

it("moves browser keyboard focus to the HTTP sign-in prompt", async () => {
  setup();
  const { screen, input } = await renderSurface("you");
  await using _screen = screen;
  input.focus();
  const handlers = mocks.createClient.mock.calls.at(-1)![1];
  await act(() =>
    handlers.onControl?.({
      canOperate: true,
      controller: "you",
      generation: 1,
      dialog: {
        type: "auth",
        message: "Sign in to the preview",
        defaultValue: "",
        authChallengeId: "test-challenge",
      },
    }),
  );
  await expect.element(screen.getByRole("textbox", { name: "Username" })).toHaveFocus();
  await userEvent.keyboard("tester");
  expect(mocks.sent).toEqual([]);
});

it("reports the height of the bar beside the page once the stream reports control", async () => {
  setup();
  const heights: number[] = [];
  const { screen, container, canvas } = await renderSurface("you", (height) =>
    heights.push(height),
  );
  await using _screen = screen;
  await vi.waitFor(() => expect(heights.length).toBeGreaterThan(0));
  const surface = container.firstElementChild!;
  const bar = [...surface.children].find((child) => !child.contains(canvas))!;
  expect(heights.at(-1)).toBeGreaterThan(0);
  expect(heights.at(-1)).toBe(bar.getBoundingClientRect().height);
});

it("keeps offering the page's file picker until an upload succeeds", async () => {
  setup();
  const { screen, container } = await renderSurface("you");
  await using _screen = screen;
  const handlers = mocks.createClient.mock.calls.at(-1)![1];
  await act(() =>
    handlers.onFileChooser?.({ multiple: false, accept: "", uploadUrl: "/u", credentials: false }),
  );
  const picker = screen.getByRole("dialog", { name: "Choose files for the page" });
  const choose = screen.getByRole("button", { name: "Choose file" });
  const pick = () =>
    userEvent.upload(
      container.querySelector<HTMLInputElement>('input[type="file"]')!,
      new File(["x"], "a.txt"),
    );

  mocks.upload.mockReset().mockRejectedValueOnce(new Error("Too large"));
  await pick();
  await vi.waitFor(() => expect(mocks.upload).toHaveBeenCalledOnce());
  await expect.element(choose).toBeEnabled();
  await expect.element(picker).toBeVisible();

  mocks.upload.mockResolvedValueOnce(undefined);
  await pick();
  await expect.element(picker).not.toBeInTheDocument();
});

it("shows a page select's options and answers with the chosen one until control is lost", async () => {
  setup();
  const { screen, canvas } = await renderSurface("you");
  await using _screen = screen;
  const handlers = mocks.createClient.mock.calls.at(-1)![1];
  const offer = {
    id: "menu-1",
    options: [
      { label: "One", disabled: false },
      { label: "Two", disabled: true },
      { label: "Three", disabled: false },
    ],
    selectedIndex: 2,
    x: 10,
    y: 10,
    width: 80,
    height: 20,
  };
  await act(() => {
    canvas.width = 400;
    canvas.height = 300;
    handlers.onViewport?.({ width: 400, height: 300 } as never);
    handlers.onSelectMenu?.(offer);
  });
  const menu = screen.getByRole("menu", { name: "Page select options" });
  await expect
    .element(screen.getByRole("menuitemradio", { name: "Three" }))
    .toHaveAttribute("aria-checked", "true");
  await userEvent.click(screen.getByRole("menuitemradio", { name: "One" }));
  expect(mocks.sent).toContainEqual({ type: "selectMenu", id: "menu-1", index: 0 });
  await expect.element(menu).not.toBeInTheDocument();

  await act(() => handlers.onSelectMenu?.({ ...offer, id: "menu-2" }));
  await expect.element(menu).toBeVisible();
  await act(() =>
    handlers.onControl?.({
      canOperate: true,
      controller: "another-viewer",
      generation: 2,
      dialog: null,
    }),
  );
  await expect.element(menu).not.toBeInTheDocument();
});

describe("ServerBrowserSurface clipboard commands", () => {
  it("sends a native Copy or Cut menu command to the page once", async () => {
    setup();
    const { screen, input, canvas } = await renderSurface("you");
    await using _screen = screen;
    // Chromium runs a script Copy or Cut only during a user gesture, as a menu click is.
    await userEvent.click(canvas);
    input.focus();
    mocks.sent.length = 0;

    // Like Electron's webContents.copy(): the browser's Copy command, with no key.
    expect(document.execCommand("copy")).toBe(true);
    expect(keys()).toEqual([
      { type: "key", action: "down", key: "c", code: "KeyC", keyCode: 67, modifiers: 2 },
      { type: "key", action: "up", key: "c", code: "KeyC", keyCode: 67, modifiers: 2 },
    ]);

    mocks.sent.length = 0;
    expect(document.execCommand("cut")).toBe(true);
    expect(input.value).toBe("\u200b");
    expect(keys()).toEqual([
      { type: "key", action: "down", key: "x", code: "KeyX", keyCode: 88, modifiers: 2 },
      { type: "key", action: "up", key: "x", code: "KeyX", keyCode: 88, modifiers: 2 },
    ]);
  });

  it("sends a keyboard Copy or Cut once and leaves menu Copy working after any shortcut", async () => {
    setup();
    const { screen, input, canvas } = await renderSurface("you");
    await using _screen = screen;
    await userEvent.click(canvas);
    input.focus();
    const prevented: boolean[] = [];
    const onKeyDown = (event: KeyboardEvent) => {
      if (/^[cx]$/i.test(event.key)) prevented.push(event.defaultPrevented);
    };
    window.addEventListener("keydown", onKeyDown);
    using _listener = { [Symbol.dispose]: () => window.removeEventListener("keydown", onKeyDown) };

    // An unprevented copy or cut key also makes the browser fire copy or cut: here Chromium's
    // Ctrl key binding, on macOS Electron's menu after the Meta keyup.
    for (const [shortcut, cancels] of [
      ["{Control>}x{/Control}", true],
      ["{Control>}c{/Control}", true],
      ["{Meta>}{x>}{/Meta}{/x}", true],
      ["{Control>}{Shift>}c{/Shift}{/Control}", false],
      ["{Control>}{Alt>}x{/Alt}{/Control}", false],
    ] as const) {
      mocks.sent.length = 0;
      prevented.length = 0;
      await userEvent.keyboard(shortcut);
      expect(prevented, shortcut).toEqual([cancels]);
      expect(keys().filter((key) => /^[cx]$/i.test(key.key)).length, shortcut).toBe(2);
      expect(input.value).toBe("\u200b");

      mocks.sent.length = 0;
      expect(document.execCommand("copy")).toBe(true);
      expect(keys(), shortcut).toEqual([
        { type: "key", action: "down", key: "c", code: "KeyC", keyCode: 67, modifiers: 2 },
        { type: "key", action: "up", key: "c", code: "KeyC", keyCode: 67, modifiers: 2 },
      ]);
    }
  });

  it("sends nothing when another viewer controls the page", async () => {
    setup();
    const { screen, input } = await renderSurface("another-viewer");
    await using _screen = screen;

    expect(
      input.dispatchEvent(new ClipboardEvent("copy", { bubbles: true, cancelable: true })),
    ).toBe(false);
    expect(
      input.dispatchEvent(new ClipboardEvent("cut", { bubbles: true, cancelable: true })),
    ).toBe(false);
    expect(mocks.sent).toEqual([]);
  });
});

const mouseUp = (canvas: HTMLCanvasElement, button: number) => {
  const event = new MouseEvent("mouseup", { button, bubbles: true, cancelable: true });
  canvas.dispatchEvent(event);
  return event;
};

describe("ServerBrowserSurface history", () => {
  it("routes mouse thumb buttons to the preview's history instead of the app", async () => {
    setup();
    const { screen, input } = await renderSurface("you");
    await using _screen = screen;
    const canvas = input.closest("[data-server-browser-surface]")!.querySelector("canvas")!;

    expect(mouseUp(canvas, 3).defaultPrevented).toBe(true);
    expect(mouseUp(canvas, 4).defaultPrevented).toBe(true);
    expect(mocks.sent).toEqual([
      { type: "history", delta: -1 },
      { type: "history", delta: 1 },
    ]);
  });

  it("leaves other mouse buttons alone", async () => {
    setup();
    const { screen, input } = await renderSurface("you");
    await using _screen = screen;
    const canvas = input.closest("[data-server-browser-surface]")!.querySelector("canvas")!;

    expect(mouseUp(canvas, 0).defaultPrevented).toBe(false);
    expect(mocks.sent).toEqual([]);
  });

  it("does not forward thumb-button presses to the page", async () => {
    setup();
    const { screen, input } = await renderSurface("you");
    await using _screen = screen;
    const canvas = input.closest("[data-server-browser-surface]")!.querySelector("canvas")!;
    canvas.width = 400;
    canvas.height = 300;
    // Synthetic pointers have no active pointer id to capture.
    canvas.setPointerCapture = () => undefined;
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    await act(() => {
      mocks.painted?.();
      handlers.onViewport({ width: 400, height: 300 });
    });
    const { left, top } = canvas.getBoundingClientRect();
    const press = (type: "pointerdown" | "pointerup", button: number) =>
      canvas.dispatchEvent(
        new PointerEvent(type, {
          button,
          buttons: type === "pointerdown" ? 1 << button : 0,
          clientX: left + 10,
          clientY: top + 10,
          pointerType: "mouse",
          bubbles: true,
        }),
      );
    const mouseInputs = () => mocks.sent.filter((input) => input.type === "mouse");

    for (const button of [3, 4]) {
      press("pointerdown", button);
      press("pointerup", button);
    }
    expect(mouseInputs()).toEqual([]);

    press("pointerdown", 0);
    expect(mouseInputs()).not.toEqual([]);
  });
});

it("clicks the page only for a touch that starts on it and stays put", async () => {
  setup();
  const { screen, canvas } = await renderSurface("you");
  await using _screen = screen;
  // Leaves gutters above and below the page.
  canvas.width = 400;
  canvas.height = 100;
  const handlers = mocks.createClient.mock.calls.at(-1)![1];
  await act(() => {
    mocks.painted?.();
    handlers.onViewport({ width: 400, height: 100 });
  });
  const rect = canvas.getBoundingClientRect();
  const pageTop = rect.top + (rect.height - rect.width / 4) / 2;
  const touch = (type: "pointerdown" | "pointerup", y: number) =>
    canvas.dispatchEvent(
      new PointerEvent(type, {
        clientX: rect.left + 50,
        clientY: pageTop + y,
        pointerId: 1,
        pointerType: "touch",
        isPrimary: true,
        bubbles: true,
      }),
    );
  const clicks = () => mocks.sent.filter((input) => input.type === "mouse");

  touch("pointerdown", -3);
  touch("pointerup", 3);
  touch("pointerdown", 10);
  touch("pointerup", 40);
  expect(clicks()).toEqual([]);

  touch("pointerdown", 10);
  touch("pointerup", 12);
  expect(clicks()).not.toEqual([]);
});

describe("ServerBrowserSurface page copies without the async clipboard", () => {
  it("puts text the page copied on the clipboard over plain http", async () => {
    setup();
    const { screen } = await renderSurface("you");
    await using _screen = screen;
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    // Insecure origins (a LAN or tailnet address over plain http) have no async clipboard.
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    using _restore = {
      [Symbol.dispose]: () => Reflect.deleteProperty(navigator, "clipboard"),
    };
    const copied: string[] = [];
    using _execCommand = vi.spyOn(document, "execCommand").mockImplementation(() => {
      copied.push((document.activeElement as HTMLTextAreaElement).value);
      return true;
    });

    await act(() => handlers.onClipboard?.("copied from the page"));
    await vi.waitFor(() => expect(copied).toEqual(["copied from the page"]));
  });
});

describe("ServerBrowserSurface frames", () => {
  it("sends the painted frame number while the next image is still decoding", async () => {
    setup();
    const { screen, canvas } = await renderSurface("you");
    await using _screen = screen;
    canvas.width = 400;
    canvas.height = 300;
    canvas.setPointerCapture = () => undefined;
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    await act(() => {
      handlers.onViewport({ width: 400, height: 300 });
      handlers.onFrame(new ArrayBuffer(1), 1);
      mocks.framePainted?.();
      mocks.painted?.();
      handlers.onFrame(new ArrayBuffer(1), 2);
    });
    const { left, top, width, height } = canvas.getBoundingClientRect();
    canvas.dispatchEvent(
      new PointerEvent("pointerdown", {
        button: 0,
        buttons: 1,
        clientX: left + width / 2,
        clientY: top + height / 2,
        pointerType: "mouse",
        bubbles: true,
      }),
    );
    expect(mocks.sent).toContainEqual(
      expect.objectContaining({
        type: "mouse",
        action: "down",
        paintedFrame: 1,
        viewport: { width: 400, height: 300 },
      }),
    );
  });

  it("reports a connected stream that never delivers a frame until one arrives", async () => {
    setup();
    const onNoFrames = vi.fn();
    const container = document.createElement("div");
    container.style.cssText = "width: 400px; height: 300px; display: flex;";
    await using _screen = await render(
      <ServerBrowserSurface
        environmentId={EnvironmentId.make("environment-frames")}
        threadId="thread-frames"
        tabId="tab-frames"
        visible
        followSize={false}
        onNoFrames={onNoFrames}
        className="flex-1"
      />,
      { container },
    );
    await vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalled());
    using _timers = fakeTimers();
    const handlers = mocks.createClient.mock.calls.at(-1)![1];
    await act(() => handlers.onConnectedChange(true));
    await act(() => vi.advanceTimersByTime(9_999));
    expect(onNoFrames).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).toBeNull();

    await act(() => vi.advanceTimersByTime(1));
    expect(onNoFrames).toHaveBeenCalledOnce();
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("not drawing it");

    await act(() => mocks.painted?.());
    expect(container.querySelector('[role="alert"]')).toBeNull();
  });
});

async function growPanel(screen: Awaited<ReturnType<typeof renderSurface>>["screen"]) {
  // Created after the surface's observer, so it is told of the new size after the surface.
  let observed = 0;
  const observer = new ResizeObserver(() => observed++);
  observer.observe(screen.container.querySelector("canvas")!.parentElement!);
  await vi.waitFor(() => expect(observed).toBe(1));
  screen.container.style.width = "800px";
  screen.container.style.height = "600px";
  await vi.waitFor(() => expect(observed).toBe(2));
  observer.disconnect();
  await act(() => vi.advanceTimersByTime(1_000));
}

describe("ServerBrowserSurface frame cap", () => {
  it("keeps its stream connection, and the control it holds, when the panel grows", async () => {
    setup();
    using _timers = fakeTimers({ shouldAdvanceTime: true });
    const { screen } = await renderSurface("you");
    await using _screen = screen;
    await act(() => vi.advanceTimersByTime(1_000));
    expect(mocks.createClient).toHaveBeenCalledOnce();

    await growPanel(screen);

    expect(mocks.stopClient).not.toHaveBeenCalled();
    expect(mocks.createClient).toHaveBeenCalledOnce();
    expect(mocks.setFrameCap).toHaveBeenCalledOnce();
  });

  it("reconnects with the larger cap when the server cannot change it in place", async () => {
    setup();
    mocks.setFrameCap.mockReturnValue(false);
    using _timers = fakeTimers({ shouldAdvanceTime: true });
    const { screen } = await renderSurface("you");
    await using _screen = screen;
    await act(() => vi.advanceTimersByTime(1_000));
    expect(mocks.createClient).toHaveBeenCalledOnce();

    await growPanel(screen);

    expect(mocks.stopClient).toHaveBeenCalledOnce();
    expect(mocks.createClient).toHaveBeenCalledTimes(2);
    const [[first], [second]] = mocks.createClient.mock.calls as unknown as [
      [{ maxWidth: number; maxHeight: number }],
      [{ maxWidth: number; maxHeight: number }],
    ];
    expect(second.maxWidth).toBeGreaterThan(first.maxWidth);
  });
});

describe("ServerBrowserSurface thread pop-out", () => {
  it("uses the pop-out window for scrolling and IME input", async () => {
    setup();
    const popout = window.open("about:blank", "", "popup,width=640,height=480");
    if (!popout) throw new Error("expected a pop-out window");
    using _close = { [Symbol.dispose]: () => popout.close() };
    const host = popout.document.createElement("div");
    host.style.cssText = "width: 400px; height: 300px; display: flex;";
    popout.document.body.appendChild(host);

    await using _screen = await render(
      createPortal(
        <OwnerWindowContext value={popout}>
          <ServerBrowserSurface
            environmentId={EnvironmentId.make("environment-popout")}
            threadId="thread-popout"
            tabId="tab-popout"
            visible
            followSize={false}
            className="flex-1"
          />
        </OwnerWindowContext>,
        host,
      ),
      // Portaled surface in a pop-out; nothing here navigates.
      { router: false },
    );

    await vi.waitFor(() => expect(mocks.createClient).toHaveBeenCalledTimes(1));
    const canvas = host.querySelector("canvas")!;

    const handlers = mocks.createClient.mock.calls[0]![1];
    await act(() => {
      handlers.onControl?.({ canOperate: true, controller: "you", generation: 1, dialog: null });
      handlers.onViewport({ width: canvas.width, height: canvas.height });
      mocks.painted?.();
    });

    // A minimized main window can stop receiving frames on Wayland.
    {
      using _noFrames = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
      const { left, top, width, height } = canvas.getBoundingClientRect();
      const wheel = new WheelEvent("wheel", {
        clientX: left + width / 2,
        clientY: top + height / 2,
        deltaY: 42,
        cancelable: true,
      });
      canvas.dispatchEvent(wheel);
      expect(wheel.defaultPrevented).toBe(true);
      await vi.waitFor(() =>
        expect(mocks.sent).toContainEqual(expect.objectContaining({ type: "wheel", deltaY: 42 })),
      );
    }

    // Cross-realm InputEvents from the pop-out window preserve IME composition and inputType.
    mocks.sent.length = 0;
    const textarea = host.querySelector("textarea")!;
    const PopoutInputEvent = (popout as typeof window).InputEvent;
    textarea.value = "\u200bに";
    await act(() => {
      textarea.dispatchEvent(
        new PopoutInputEvent("input", {
          bubbles: true,
          isComposing: true,
          inputType: "insertCompositionText",
          data: "に",
        }),
      );
    });
    expect(mocks.sent).toEqual([]);
    expect(textarea.value).toBe("\u200bに");

    await act(() => {
      textarea.dispatchEvent(
        new PopoutInputEvent("input", {
          bubbles: true,
          isComposing: false,
          inputType: "deleteContentBackward",
        }),
      );
    });
    expect(keys()).toMatchObject([
      { action: "down", key: "Backspace" },
      { action: "up", key: "Backspace" },
    ]);
  });
});
