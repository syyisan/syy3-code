import { AuthOrchestrationOperateScope, EnvironmentId, type EditorId } from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { Cause } from "effect";
import { AsyncResult } from "effect/reactivity";
import { Profiler } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppAtomRegistryProvider, appAtomRegistry } from "../../rpc/atomRegistry";
import { act, fakeTimers, render as renderUi } from "../../../test/render";
import { OwnerWindowContext } from "../../lib/ownerWindow";
import type { RemoteOpenState } from "../../remoteOpen";

const state = vi.hoisted(() => ({
  allowed: new Set<string>(),
  remote: { mode: "local-exec" } as RemoteOpenState,
  clientEditors: ["vscode"] as readonly EditorId[],
  run: vi.fn(),
  openUrl: vi.fn(),
  setPreferred: vi.fn(),
  markHintSeen: vi.fn(),
  listeners: new Set<() => void>(),
  hostOs: "windows",
  catalogAtom: null as never as import("effect/reactivity").Atom.Writable<any>,
}));

vi.mock(import("../../state/session"), async (importOriginal) => {
  const { useSyncExternalStore } = await import("react");
  const readEnvironmentScope = (environmentId: string, scope: string) =>
    scope === AuthOrchestrationOperateScope && state.allowed.has(environmentId);
  return {
    ...(await importOriginal()),
    readEnvironmentScope: readEnvironmentScope as never,
    useEnvironmentScope: ((environmentId: string, scope: string) =>
      useSyncExternalStore(
        (listener) => {
          state.listeners.add(listener);
          return () => state.listeners.delete(listener);
        },
        () => readEnvironmentScope(environmentId, scope),
      )) as never,
  };
});
vi.mock(import("../../state/use-atom-command"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAtomCommand: (() => state.run) as never,
}));
vi.mock(import("../../state/server"), async (importOriginal) => {
  const actual = await importOriginal();
  const { Atom } = await import("effect/reactivity");
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      // A host new enough to report its probe, which is what allows "Check again".
      configValueAtom: (() =>
        Atom.make({
          environment: { platform: { os: state.hostOs } },
          remoteOpenStatus: { resolved: true, unavailableReasons: [] },
        })) as never,
      refreshRemoteOpenTargets: {
        ...actual.serverEnvironment.refreshRemoteOpenTargets,
        permissionAtom: () => Atom.make(true),
      },
    },
  };
});
vi.mock(import("../../connection/catalog"), async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  const actual = await importOriginal();
  const catalogValueAtom = Atom.make({
    isReady: true,
    entries: new Map([[EnvironmentId.make("selected"), { target: { label: "Test host" } }]]),
  });
  state.catalogAtom = catalogValueAtom;
  return {
    ...actual,
    environmentCatalog: {
      ...actual.environmentCatalog,
      catalogValueAtom: catalogValueAtom as never,
    },
  };
});
vi.mock(import("../../editorPreferences"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    usePreferredEditor: (available: readonly EditorId[]) => {
      const [preferred, setPreferred] = actual.usePreferredEditor(available);
      const recordPreferred: typeof setPreferred = (editor) => {
        state.setPreferred(editor);
        setPreferred(editor);
      };
      return [preferred, recordPreferred] as const;
    },
  };
});
vi.mock(import("../../remoteOpen"), async (importOriginal) => {
  const { useSyncExternalStore } = await import("react");
  return {
    ...(await importOriginal()),
    // Reactive, as the real atom is: the open guide follows a route that appears.
    useRemoteOpenState: () =>
      useSyncExternalStore(
        (listener) => {
          state.listeners.add(listener);
          return () => state.listeners.delete(listener);
        },
        () => state.remote,
      ),
    useRemoteCapableEditors: () => state.clientEditors,
    useRemoteOpenHint: () => [false, state.markHintSeen] as const,
    openRemoteEditorUrl: state.openUrl,
  };
});

import { OpenInPicker } from "./OpenInPicker";
import { RemoteOpenSetupDialogHost } from "./RemoteOpenSetup";
import type { FileManagerAction } from "./OpenInPicker.logic";
import {
  registerOpenFavoriteEditorCommand,
  useOpenFavoriteEditorShortcut,
} from "./OpenInPickerShortcut";

const primary = EnvironmentId.make("primary");
const selected = EnvironmentId.make("selected");
const editors: readonly EditorId[] = ["vscode"];

async function setup() {
  state.allowed.clear();
  state.remote = { mode: "local-exec" };
  state.clientEditors = editors;
  state.hostOs = "windows";
  state.run.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.openUrl.mockReset().mockResolvedValue(true);
  state.setPreferred.mockReset();
  state.markHintSeen.mockReset();
  state.listeners.clear();
  window.localStorage.clear();

  await using stack = new AsyncDisposableStack();
  const _platform = vi.spyOn(navigator, "platform", "get").mockReturnValue("Linux");
  stack.use(_platform);
  const _storage = { [Symbol.dispose]: () => window.localStorage.clear() };
  stack.use(_storage);
  // The app registers this command at startup (appInit).
  const _openFavorite = { [Symbol.dispose]: registerOpenFavoriteEditorCommand() };
  stack.use(_openFavorite);
  const screen = stack.use(await renderUi(null));
  async function renderPicker(
    availableEditors: readonly EditorId[] = editors,
    panel = false,
    { openInCwd = "/work/project", fileManagerAction = "open" as FileManagerAction } = {},
  ) {
    await act(async () => {
      for (const listener of state.listeners) listener();
      const node = (
        <>
          <OpenInPicker
            environmentId={selected}
            openFavoriteEditorShortcutLabel={null}
            availableEditors={availableEditors}
            openInCwd={openInCwd}
            fileManagerAction={fileManagerAction}
            displayMode={panel ? "panel" : "toolbar"}
            compact={!panel}
          />
          <RemoteOpenSetupDialogHost />
        </>
      );
      await screen.rerender(node);
    });
  }

  function byLabel(label: string) {
    const element = document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);
    expect(element, label).not.toBeNull();
    return element!;
  }

  const primaryButton = () => byLabel("Open file in preferred editor");
  const menuItems = () => [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];

  async function click(element: HTMLElement) {
    await act(async () => element.click());
  }

  async function pressOpenFavorite(mac = false) {
    const event = new KeyboardEvent("keydown", {
      key: "o",
      ctrlKey: !mac,
      metaKey: mac,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => document.body.dispatchEvent(event));
    return event;
  }

  function FavoriteEditorFallback({ openInCwd = "/work/project" }: { openInCwd?: string }) {
    useOpenFavoriteEditorShortcut({
      enabled: true,
      environmentId: selected,
      keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
      availableEditors: editors,
      openInCwd,
    });
    return null;
  }

  const environment = stack.move();
  return {
    screen,
    renderPicker,
    byLabel,
    primaryButton,
    menuItems,
    click,
    pressOpenFavorite,
    FavoriteEditorFallback,
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
  };
}

describe("host editor access", () => {
  it("uses the selected grant for both the button and a retained shortcut", async () => {
    await using fixture = await setup();
    const { renderPicker, byLabel, primaryButton, click, pressOpenFavorite } = fixture;
    state.allowed.add(selected);
    await renderPicker();
    // Revoke without rerendering to exercise execution-time grant checks.
    state.allowed.delete(selected);
    state.allowed.add(primary);
    await click(primaryButton());
    // The shortcut is consumed and opens nothing once the grant is gone.
    expect((await pressOpenFavorite()).defaultPrevented).toBe(true);
    expect(state.run).not.toHaveBeenCalled();
    expect(state.setPreferred).not.toHaveBeenCalled();

    await renderPicker();
    expect(primaryButton().disabled).toBe(true);
    expect(byLabel("Choose editor").disabled).toBe(true);
    expect((await pressOpenFavorite()).defaultPrevented).toBe(false);
  });
});

describe("file manager", () => {
  it("waits for the path's type, then shows a file in its folder", async () => {
    await using fixture = await setup();
    const { renderPicker, primaryButton, click, pressOpenFavorite } = fixture;
    state.allowed.add(selected);
    const openInCwd = "/work/project/notes.md";
    await renderPicker(["file-manager"], false, { openInCwd, fileManagerAction: "unavailable" });

    expect(primaryButton().disabled).toBe(true);
    await click(primaryButton());
    expect((await pressOpenFavorite()).defaultPrevented).toBe(false);
    expect(state.run).not.toHaveBeenCalled();

    // A failed open is not announced, so no timer outlives the test.
    state.run.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("No file manager"))));
    await renderPicker(["file-manager"], false, { openInCwd, fileManagerAction: "reveal" });
    await click(primaryButton());
    expect(state.run.mock.calls).toEqual([
      [
        {
          environmentId: selected,
          input: { cwd: openInCwd, editor: "file-manager", position: {}, reveal: true },
        },
      ],
    ]);
  });
});

describe("remote editor links", () => {
  it("opens the link from the fallback when the picker is not mounted", async () => {
    await using fixture = await setup();
    const { screen, pressOpenFavorite, FavoriteEditorFallback } = fixture;
    state.remote = { mode: "remote-links", host: { kind: "ssh-alias", host: "sol" } };
    // A successful open would announce on a real timer that fires in the next test.
    state.openUrl.mockResolvedValueOnce(false);
    await act(async () => screen.rerender(<FavoriteEditorFallback />));

    expect((await pressOpenFavorite()).defaultPrevented).toBe(true);
    expect(state.openUrl).toHaveBeenCalledWith(expect.stringContaining("ssh-remote+sol"));
    expect(state.run).not.toHaveBeenCalled();
  });

  it("explains why a phone or tablet browser has no editor to open", async () => {
    await using fixture = await setup();
    const { renderPicker, byLabel, primaryButton, menuItems, click, pressOpenFavorite } = fixture;
    state.remote = { mode: "remote-links", host: { kind: "ssh-alias", host: "sol" } };
    state.clientEditors = [];
    await renderPicker();

    expect(primaryButton().disabled).toBe(true);
    expect((await pressOpenFavorite()).defaultPrevented).toBe(false);
    await click(byLabel("Choose editor"));
    await vi.waitFor(() =>
      expect(menuItems().map((item) => item.textContent)).toEqual([
        "Open from a computer to edit on Test host",
      ]),
    );
    expect(menuItems()[0]!.getAttribute("aria-disabled")).toBe("true");
    expect(state.openUrl).not.toHaveBeenCalled();
  });
});

describe("no SSH route", () => {
  const noRoute = {
    mode: "remote-unavailable",
    confirmed: true,
    reasons: ["sshd-not-listening", "tailscale-ssh-unsupported-on-windows"],
  } as const;
  const menuTexts = (items: ReadonlyArray<HTMLElement>) => items.map((item) => item.textContent);

  it("offers the setup guide and a recheck in place of a dead end", async () => {
    await using fixture = await setup();
    const { renderPicker, byLabel, primaryButton, menuItems, click } = fixture;
    state.remote = noRoute;
    await renderPicker();

    expect(primaryButton().disabled).toBe(true);
    await click(byLabel("Choose editor"));
    await vi.waitFor(() =>
      expect(menuTexts(menuItems())).toEqual([
        "No SSH route to Test host",
        "How to set up SSH…",
        "Check again",
      ]),
    );

    // The recheck is one request on the open connection; the menu stays open to show its result.
    state.run.mockResolvedValueOnce(
      AsyncResult.success({ targets: [], unavailableReasons: noRoute.reasons }),
    );
    await click(menuItems()[2]!);
    expect(state.run.mock.calls).toEqual([[{ environmentId: selected, input: {} }]]);
    await vi.waitFor(() => expect(menuTexts(menuItems())[0]).toBe("Still no SSH route"));

    await click(menuItems()[1]!);
    const guide = page.getByRole("dialog", { name: "Set up SSH for Test host" });
    await expect.element(guide).toBeVisible();
    // The guide follows the host's OS and the reasons it reported.
    await expect
      .element(guide.getByText("Tailscale SSH cannot run on a Windows host", { exact: false }))
      .toBeVisible();
    await expect
      .element(
        guide.getByText("Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0", {
          exact: false,
        }),
      )
      .toBeVisible();
    await expect
      .element(
        guide.getByText("icacls C:\\ProgramData\\ssh\\administrators_authorized_keys", {
          exact: false,
        }),
      )
      .toBeVisible();
    expect(guide.getByRole("button", { name: "Copy command" }).elements().length).toBeGreaterThan(
      5,
    );

    state.run.mockResolvedValueOnce(
      AsyncResult.success({
        targets: [{ kind: "mdns", host: "windows-host.local" }],
        unavailableReasons: [],
      }),
    );
    await click(guide.getByRole("button", { name: "Check again" }).element() as HTMLElement);
    expect(state.run).toHaveBeenCalledTimes(2);

    // The changed result arrives on the config stream; the guide then reports the route.
    state.remote = { mode: "remote-links", host: { kind: "mdns", host: "windows-host.local" } };
    await renderPicker();
    await expect
      .element(guide.getByText("SSH route found: windows-host.local", { exact: false }))
      .toBeVisible();
    await expect
      .element(guide.getByRole("button", { name: "Check again" }))
      .not.toBeInTheDocument();
    await click(guide.getByRole("button", { name: "Close" }).last().element() as HTMLElement);
    await expect.element(guide).not.toBeInTheDocument();

    // Both results were spoken; clear them so they do not reach the next test's live region.
    const regions = [...document.querySelectorAll('body > [aria-live="polite"]')];
    await vi.waitFor(() =>
      expect(regions.map((region) => region.textContent).join("")).toContain("SSH route found"),
    );
    for (const region of regions) region.textContent = "";
  });

  it("opens the guide from the shortcut, and shows Linux steps for a Linux host", async () => {
    await using fixture = await setup();
    const { screen, pressOpenFavorite, FavoriteEditorFallback, click } = fixture;
    state.remote = noRoute;
    state.hostOs = "linux";
    await act(async () =>
      screen.rerender(
        <>
          <FavoriteEditorFallback />
          <RemoteOpenSetupDialogHost />
        </>,
      ),
    );

    expect((await pressOpenFavorite()).defaultPrevented).toBe(true);
    const guide = page.getByRole("dialog", { name: "Set up SSH for Test host" });
    await expect
      .element(guide.getByText("sudo systemctl enable --now ssh", { exact: false }))
      .toBeVisible();
    await expect
      .element(guide.getByText("OpenSSH.Server", { exact: false }))
      .not.toBeInTheDocument();
    await click(guide.getByRole("button", { name: "Close" }).last().element() as HTMLElement);
    await expect.element(guide).not.toBeInTheDocument();
  });

  it("opens the guide from the shortcut while a terminal that keeps its keys has focus", async () => {
    await using fixture = await setup();
    const { renderPicker, primaryButton, click } = fixture;
    state.remote = noRoute;
    await renderPicker();
    expect(primaryButton().disabled).toBe(true);

    const terminalLike = document.createElement("div");
    terminalLike.addEventListener("keydown", (event) => event.stopPropagation());
    document.body.appendChild(terminalLike);
    using _terminal = { [Symbol.dispose]: () => terminalLike.remove() };
    const event = new KeyboardEvent("keydown", {
      key: "o",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => terminalLike.dispatchEvent(event));

    expect(event.defaultPrevented).toBe(true);
    const guide = page.getByRole("dialog", { name: "Set up SSH for Test host" });
    await expect.element(guide).toBeVisible();
    await click(guide.getByRole("button", { name: "Close" }).last().element() as HTMLElement);
    await expect.element(guide).not.toBeInTheDocument();
  });

  it("offers no setup on a phone or tablet, which has no editor to set up", async () => {
    await using fixture = await setup();
    const { screen, renderPicker, byLabel, menuItems, click, pressOpenFavorite } = fixture;
    const { FavoriteEditorFallback } = fixture;
    state.remote = noRoute;
    state.clientEditors = [];
    await renderPicker();
    await click(byLabel("Choose editor"));
    await vi.waitFor(() =>
      expect(menuTexts(menuItems())).toEqual(["Open from a computer to edit on Test host"]),
    );
    expect((await pressOpenFavorite()).defaultPrevented).toBe(false);

    await act(async () =>
      screen.rerender(
        <>
          <FavoriteEditorFallback />
          <RemoteOpenSetupDialogHost />
        </>,
      ),
    );
    expect((await pressOpenFavorite()).defaultPrevented).toBe(false);
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  });

  it("offers no setup while the route is usable or the host has not answered", async () => {
    await using fixture = await setup();
    const { renderPicker, byLabel, menuItems, click, pressOpenFavorite } = fixture;
    state.remote = { mode: "remote-unavailable", confirmed: false, reasons: [] };
    await renderPicker();
    await click(byLabel("Choose editor"));
    await vi.waitFor(() => expect(menuTexts(menuItems())).toEqual(["Checking for an SSH route…"]));
    expect((await pressOpenFavorite()).defaultPrevented).toBe(false);

    state.remote = { mode: "remote-links", host: { kind: "ssh-alias", host: "sol" } };
    await renderPicker();
    await vi.waitFor(() => expect(menuTexts(menuItems())[0]).toMatch(/^VS Code/));
    expect(menuTexts(menuItems())).not.toContain("How to set up SSH…");
    await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  });
});

describe("open in editor announcement", () => {
  it("speaks only after the shortcut opened the editor, from the picker or the fallback", async () => {
    await using fixture = await setup();
    const { screen, renderPicker, pressOpenFavorite, FavoriteEditorFallback } = fixture;
    state.allowed.add(selected);
    await renderPicker();
    using _timers = fakeTimers();
    const regions = () => [...document.querySelectorAll('body > [aria-live="polite"]')];
    const spoken = async () => {
      await act(async () => vi.advanceTimersByTime(250));
      return regions()
        .map((region) => region.textContent)
        .join("");
    };
    const refuse = () =>
      state.run.mockResolvedValueOnce(AsyncResult.failure(Cause.fail(new Error("No editor"))));

    refuse();
    await pressOpenFavorite();
    expect(await spoken()).toBe("");
    await pressOpenFavorite();
    expect(await spoken()).toBe("Opened in VS Code");

    for (const region of regions()) region.textContent = "";
    await act(async () => screen.rerender(<FavoriteEditorFallback />));
    refuse();
    await pressOpenFavorite();
    expect(await spoken()).toBe("");
    await pressOpenFavorite();
    expect(await spoken()).toBe("Opened in VS Code");
  });
});

describe("render isolation", () => {
  it("re-renders only when the selected environment's label changes", async () => {
    await using fixture = await setup();
    const { screen } = fixture;
    state.allowed.add(selected);
    let commits = 0;
    await act(async () => {
      await screen.rerender(
        <AppAtomRegistryProvider>
          <Profiler id="picker" onRender={() => commits++}>
            <OpenInPicker
              environmentId={selected}
              openFavoriteEditorShortcutLabel={null}
              availableEditors={editors}
              openInCwd="/work/project"
            />
          </Profiler>
        </AppAtomRegistryProvider>,
      );
    });
    const label = (value: string, other: string) =>
      new Map([
        [selected, { target: { label: value } }],
        [EnvironmentId.make("other"), { target: { label: other } }],
      ]);
    const before = commits;
    await act(async () => {
      appAtomRegistry.set(state.catalogAtom, { isReady: true, entries: label("Test host", "a") });
    });
    await act(async () => {
      appAtomRegistry.set(state.catalogAtom, { isReady: true, entries: label("Test host", "b") });
    });
    expect(commits).toBe(before);
    await act(async () => {
      appAtomRegistry.set(state.catalogAtom, { isReady: true, entries: label("Renamed", "b") });
    });
    expect(commits).toBeGreaterThan(before);
  });
});

describe("no detected editor", () => {
  it("keeps an icon on the compact open button", async () => {
    await using fixture = await setup();
    const { renderPicker, primaryButton } = fixture;
    state.allowed.add(selected);
    state.clientEditors = [];

    await renderPicker([]);
    expect(primaryButton().querySelector("svg")).not.toBeNull();
  });
});

describe("previewed file targets", () => {
  it("opens a file whose name ends in a number as an exact path", async () => {
    await using fixture = await setup();
    const {
      screen,
      renderPicker,
      primaryButton,
      click,
      pressOpenFavorite,
      FavoriteEditorFallback,
    } = fixture;
    state.allowed.add(selected);
    const exact = {
      environmentId: selected,
      input: { cwd: "/work/report.txt:12", editor: "vscode", position: {} },
    };

    await renderPicker(editors, false, { openInCwd: "/work/report.txt:12" });
    await click(primaryButton());
    expect(state.run).toHaveBeenLastCalledWith(exact);

    state.run.mockClear();
    await act(async () =>
      screen.rerender(<FavoriteEditorFallback openInCwd="/work/report.txt:12" />),
    );
    await pressOpenFavorite();
    expect(state.run).toHaveBeenLastCalledWith(exact);
  });
});

describe("thread pop-out windows", () => {
  it("opens the pop-out previewed file in capture phase without touching the main window", async () => {
    const popoutWindow = window.open("about:blank", "", "popup");
    expect(popoutWindow).not.toBeNull();
    using _closePopout = { [Symbol.dispose]: () => popoutWindow!.close() };
    await using fixture = await setup();
    const { screen, pressOpenFavorite, FavoriteEditorFallback } = fixture;
    state.allowed.add(selected);
    const popoutDocument = popoutWindow!.document;
    // Matches threadPopoutStore's makeNodesWithThisDocument shim for portaled pop-out content.
    Object.defineProperties(popoutDocument, {
      createElement: { value: document.createElement.bind(document) },
      createElementNS: { value: document.createElementNS.bind(document) },
      createTextNode: { value: document.createTextNode.bind(document) },
      createComment: { value: document.createComment.bind(document) },
      createDocumentFragment: { value: document.createDocumentFragment.bind(document) },
    });
    const popoutHost = document.createElement("div");
    popoutDocument.body.appendChild(popoutHost);
    const terminalLike = document.createElement("div");
    terminalLike.tabIndex = 0;
    terminalLike.addEventListener("keydown", (event) => event.stopPropagation());
    popoutDocument.body.appendChild(terminalLike);

    using _popoutCommand = {
      [Symbol.dispose]: registerOpenFavoriteEditorCommand(popoutWindow!),
    };
    await act(async () => {
      for (const listener of state.listeners) listener();
      await screen.rerender(
        <>
          <OpenInPicker
            environmentId={selected}
            openFavoriteEditorShortcutLabel={null}
            availableEditors={editors}
            openInCwd="/work/main-project"
            displayMode="toolbar"
            compact
          />
          {createPortal(
            <OwnerWindowContext value={popoutWindow!}>
              <OpenInPicker
                environmentId={selected}
                openFavoriteEditorShortcutLabel={null}
                availableEditors={editors}
                openInCwd="/work/popout-file.ts"
                openInCwdIsFile
                displayMode="toolbar"
                compact
              />
              <FavoriteEditorFallback openInCwd="/work/popout-workspace" />
            </OwnerWindowContext>,
            popoutHost,
          )}
        </>,
      );
    });

    const PopoutKeyboardEvent = (popoutWindow as typeof window).KeyboardEvent;
    const pressInPopout = async (target: EventTarget) => {
      const event = new PopoutKeyboardEvent("keydown", {
        key: "o",
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      });
      await act(async () => target.dispatchEvent(event));
      return event;
    };

    const bodyEvent = await pressInPopout(popoutDocument.body);
    expect(bodyEvent.defaultPrevented).toBe(true);
    expect(state.run).toHaveBeenCalledTimes(1);
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId: selected,
      input: { cwd: "/work/popout-file.ts", editor: "vscode", position: {} },
    });

    state.run.mockClear();
    const terminalEvent = await pressInPopout(terminalLike);
    expect(terminalEvent.defaultPrevented).toBe(true);
    expect(state.run).toHaveBeenCalledTimes(1);
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId: selected,
      input: { cwd: "/work/popout-file.ts", editor: "vscode", position: {} },
    });

    state.run.mockClear();
    const mainEvent = await pressOpenFavorite();
    expect(mainEvent.defaultPrevented).toBe(true);
    expect(state.run).toHaveBeenCalledTimes(1);
    expect(state.run).toHaveBeenLastCalledWith({
      environmentId: selected,
      input: { cwd: "/work/main-project", editor: "vscode", position: {} },
    });
  });
});
