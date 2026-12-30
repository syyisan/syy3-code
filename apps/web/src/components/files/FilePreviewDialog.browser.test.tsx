import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId, type ProjectReadFileResult } from "@t3tools/contracts";
import { RegistryContext } from "@effect/atom-react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { describe, expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { act, render } from "../../../test/render";

const state = vi.hoisted(() => ({
  files: new Map<string, string>(),
  canReadFiles: true,
  target: "panel" as "panel" | "dialog",
}));

vi.mock(import("~/hooks/useSettings"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    getClientSettings: () => ({ ...actual.getClientSettings(), fileLinkOpenTarget: state.target }),
  };
});
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
}));
vi.mock(import("~/state/filesystem"), async (original) => ({
  ...(await original()),
  useFilesystemReadAccess: () => ({
    canReadFiles: state.canReadFiles,
    isPending: false,
    error: null,
  }),
}));
vi.mock(import("~/state/server"), async (original) => {
  const actual = await original();
  const { Atom } = await import("effect/reactivity");
  const noConfig = Atom.make(null);
  return {
    ...actual,
    serverEnvironment: { ...actual.serverEnvironment, configValueAtom: (() => noConfig) as never },
  };
});
vi.mock(import("~/remoteOpen"), async (original) => ({
  ...(await original()),
  useRemoteOpenState: () => ({ mode: "local-exec" }) as never,
  useRemoteOpenResolution: () => ({ state: { mode: "local-exec" }, isResolved: true }) as never,
}));
vi.mock(import("~/hooks/useWorkspaceMutationRefresh"), () => ({
  useWorkspaceMutationRefresh: vi.fn(),
}));
vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentHttpBaseUrl: () => "http://environment.test",
}));
vi.mock(import("./FileBrowserPanel"), () => ({ default: () => <div role="tree" /> }));
vi.mock(import("../DiffWorkerPoolProvider"), () => ({
  DiffWorkerPoolProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));
vi.mock(import("./projectFilesQueryState"), async (original) => ({
  ...(await original()),
  useProjectFileQuery: (_environmentId, _cwd, relativePath) => {
    const contents = relativePath === null ? undefined : state.files.get(relativePath);
    const data: ProjectReadFileResult | null =
      relativePath === null || contents === undefined || !state.canReadFiles
        ? null
        : { relativePath, contents, byteLength: contents.length, truncated: false };
    return {
      data,
      error: null,
      isPending: false,
      readError: null,
      isNotFile: false,
      isFile: true,
      changedOnDisk: false,
      isOverwriting: false,
      refresh: vi.fn(),
    };
  },
}));

import { getClientSettings } from "~/hooks/useSettings";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { isPreviewFocused } from "~/lib/previewFocus";
import { getSyntaxHighlighterPromise } from "~/lib/syntaxHighlighting";
import { isMacPlatform } from "~/lib/utils";
import { hostRightPanel, useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { dismissChatOverlays } from "../chat/threadOverlayRetention";
import { PortalContainerContext } from "../ui/portal-container";
import { FilePreviewDialogHost, openFileLinkFromChat } from "./FilePreviewDialog";
// Loaded with the test: the dialog loads it on first use, which a busy browser can take long over.
import "./FilePreviewPanel";

const environmentId = EnvironmentId.make("file-dialog-test");
const threadRef = { environmentId, threadId: ThreadId.make("thread") };
const sideChatRef = { environmentId, threadId: ThreadId.make("side-chat") };
const source = Array.from({ length: 80 }, (_, i) => `export const value${i} = ${i};`).join("\n");

function chat(linkRef = threadRef) {
  const link = (label: string, path: string, line?: number) => (
    <button type="button" onClick={() => openFileLinkFromChat(linkRef, path, line)}>
      {label}
    </button>
  );
  return (
    <RegistryContext value={appAtomRegistry}>
      {link("code link", "src/server.ts")}
      {link("line link", "src/server.ts", 60)}
      {link("notes link", "notes.md")}
      {link("folder link", "src/")}
      <FilePreviewDialogHost
        threadRef={threadRef}
        workspaceRoot="/workspace"
        projectName="Project"
        projectId={undefined}
        composerDraftTarget={threadRef}
        keybindings={[
          {
            command: "preview.find",
            shortcut: {
              key: "f",
              metaKey: false,
              ctrlKey: false,
              shiftKey: false,
              altKey: false,
              modKey: true,
            },
            whenAst: { type: "identifier", name: "previewFocus" },
          },
        ]}
        availableEditors={[]}
        pendingSurfaceIds={new Set()}
        onPendingChange={vi.fn()}
        workspaceMutationId={null}
      />
    </RegistryContext>
  );
}

const button = (name: string) =>
  [...document.querySelectorAll("button")].find((node) => node.textContent?.trim() === name)!;
const dialog = () => document.querySelector<HTMLElement>("[role=dialog]");
const code = () => dialog()?.querySelector("diffs-container")?.shadowRoot ?? null;
const panel = () => useRightPanelStore.getState().byThreadKey[scopedThreadKey(threadRef)];
const openFiles = () =>
  (panel()?.surfaces ?? []).flatMap((surface) =>
    surface.kind === "file" ? [[surface.relativePath, surface.revealLine]] : [],
  );

function deepActiveElement() {
  let active = document.activeElement;
  while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
  return active;
}

async function openCodeLink(name = "code link") {
  await userEvent.click(button(name));
  await vi.waitFor(() => expect(code()?.querySelector("[data-line]")).toBeTruthy());
}

async function setup() {
  dismissChatOverlays(scopedThreadKey(threadRef));
  useRightPanelStore.setState({ byThreadKey: {} });
  localStorage.removeItem("t3code.renderMarkdown");
  localStorage.removeItem("t3code.renderMarkdownInDialog");
  state.files = new Map([
    ["src/server.ts", source],
    ["notes.md", "# Release notes\n\nRead me first.\n"],
  ]);
  state.canReadFiles = true;
  state.target = "dialog";
  await getSyntaxHighlighterPromise("typescript");
}

describe("file links from the chat", () => {
  it("open in the side panel unless the dialog was chosen", async () => {
    await setup();
    const actual =
      await vi.importActual<typeof import("~/hooks/useSettings")>("~/hooks/useSettings");
    state.target = actual.getClientSettings().fileLinkOpenTarget;
    expect(getClientSettings().fileLinkOpenTarget).toBe("panel");

    await using _screen = await render(chat());
    await userEvent.click(button("line link"));

    expect(panel()?.isOpen).toBe(true);
    expect(openFiles()).toEqual([["src/server.ts", 60]]);
    expect(dialog()).toBeNull();
  });

  it("open over the chat, leave the side panel alone, and give focus back on Escape", async () => {
    await setup();
    useRightPanelStore.getState().openFile(threadRef, "notes.md");
    const before = panel();
    await using _screen = await render(chat());

    await openCodeLink();
    expect(panel()).toBe(before);
    expect(dialog()!.contains(document.activeElement)).toBe(true);
    // Shortcuts for the chat behind the dialog stay off while it is open.
    expect(isPreviewFocused()).toBe(true);

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(document.activeElement).toBe(button("code link"));
    expect(isPreviewFocused()).toBe(false);
    expect(panel()?.surfaces).toBe(before?.surfaces);
  });

  it("give focus back to the link that opened the dialog this time", async () => {
    await setup();
    await using _screen = await render(chat());

    for (const name of ["code link", "line link"]) {
      await openCodeLink(name);
      await userEvent.keyboard("{Escape}");
      await vi.waitFor(() => expect(dialog()).toBeNull());
      expect(document.activeElement).toBe(button(name));
    }
  });

  it("gives focus back to the file link in a thread pop-out", async () => {
    await setup();
    const frame = document.createElement("iframe");
    document.body.append(frame);
    using _frame = { [Symbol.dispose]: () => frame.remove() };
    const owner = frame.contentWindow!;
    const doc = owner.document;
    await using _screen = await render(
      createPortal(
        <OwnerWindowContext value={owner}>
          <PortalContainerContext value={doc.body}>{chat()}</PortalContainerContext>
        </OwnerWindowContext>,
        doc.body,
      ),
    );
    const opener = [...doc.querySelectorAll("button")].find(
      (node) => node.textContent === "code link",
    )!;
    expect(opener).not.toBeInstanceOf(HTMLElement);
    // A real pop-out creates the code viewer's elements with the main window's prototypes.
    doc.createElement = document.createElement.bind(document);
    await act(() => {
      opener.focus();
      opener.click();
    });
    await vi.waitFor(() =>
      expect(doc.querySelector("[role=dialog]")?.contains(doc.activeElement)).toBe(true),
    );
    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(doc.querySelector("[role=dialog]")).toBeNull());
    await vi.waitFor(() => expect(doc.activeElement).toBe(opener));
  });

  it("move from the dialog to the side panel with their line", async () => {
    await setup();
    await using _screen = await render(chat());
    await openCodeLink("line link");

    await userEvent.click(button("Open in panel"));

    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(panel()?.isOpen).toBe(true);
    expect(openFiles()).toEqual([["src/server.ts", 60]]);
  });

  it("show Markdown rendered, and keep that view when moved to the panel", async () => {
    await setup();
    await using _screen = await render(chat());
    await userEvent.click(button("notes link"));
    await vi.waitFor(() =>
      expect(dialog()?.querySelector("h1")?.textContent).toContain("Release notes"),
    );

    await userEvent.click(button("Open in panel"));
    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(localStorage.getItem("t3code.renderMarkdown")).toBe("true");
  });

  it("open folders in the side panel, which also closes an open dialog", async () => {
    await setup();
    await using _screen = await render(chat());
    await openCodeLink();
    await act(async () => openFileLinkFromChat(threadRef, "src/", undefined));

    await vi.waitFor(() => expect(dialog()).toBeNull());
    expect(openFiles().map(([path]) => path)).toEqual(["src"]);
  });

  it("open a side chat's file over the thread whose panel holds the side chat", async () => {
    await setup();
    const unhost = hostRightPanel(sideChatRef, threadRef);
    using _host = { [Symbol.dispose]: unhost };
    await using _screen = await render(chat(sideChatRef));
    await openCodeLink();
    expect(dialog()!.textContent).toContain("server.ts");
  });

  it("search the file with the Find key, and close the search before the dialog", async () => {
    await setup();
    await using _screen = await render(chat());
    await openCodeLink();
    // The highlighted text shows before the editor that answers the Find key takes over.
    await vi.waitFor(() =>
      expect(code()?.querySelector("[data-content][contenteditable=true]")).toBeTruthy(),
    );

    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}",
    );
    await vi.waitFor(() => expect(deepActiveElement()).toBeInstanceOf(HTMLInputElement));

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(code()?.querySelector("[data-search-panel]")).toBeNull());
    expect(dialog()).not.toBeNull();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(dialog()).toBeNull());
  });

  it("search rendered Markdown, and close the search before the dialog", async () => {
    await setup();
    await using _screen = await render(chat());
    await userEvent.click(button("notes link"));
    await vi.waitFor(() => expect(dialog()?.querySelector("h1")).toBeTruthy());

    await userEvent.keyboard(
      isMacPlatform(navigator.platform) ? "{Meta>}f{/Meta}" : "{Control>}f{/Control}",
    );
    await vi.waitFor(() => expect(document.activeElement).toBeInstanceOf(HTMLInputElement));
    const field = document.activeElement!;

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(field.isConnected).toBe(false));
    expect(dialog()).not.toBeNull();

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(dialog()).toBeNull());
  });

  it("stay unread without permission to read files", async () => {
    await setup();
    state.canReadFiles = false;
    await using _screen = await render(chat());
    await userEvent.click(button("code link"));
    await vi.waitFor(() => expect(dialog()?.textContent).toContain("cannot read host files"));
    expect(code()).toBeNull();
  });
});
