import { act, render, type Screen } from "../../../test/render";
import { AuthSourceControlWriteScope, EnvironmentId, ProjectId } from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const permissions = vi.hoisted(() => ({
  allowed: new Set<string>(),
  listeners: new Set<() => void>(),
}));

vi.mock(import("~/state/session"), async (original) => {
  const { useSyncExternalStore } = await import("react");
  const canWrite = (environmentId: string | null, scope: string) =>
    scope === AuthSourceControlWriteScope && permissions.allowed.has(environmentId ?? "");
  return {
    ...(await original()),
    readEnvironmentScope: canWrite,
    useEnvironmentScope: (environmentId, scope) =>
      useSyncExternalStore(
        (listener) => {
          permissions.listeners.add(listener);
          return () => permissions.listeners.delete(listener);
        },
        () => canWrite(environmentId, scope),
      ),
  };
});

vi.mock(import("~/state/pullRequests"), async (original) => ({
  ...(await original()),
  usePullRequestFilterOptions: (targets: ReadonlyArray<unknown>) => ({
    labels: [],
    authors:
      targets.length === 0
        ? []
        : [
            { login: "julius", name: "Julius", avatarUrl: null },
            { login: "theo", name: "Theo", avatarUrl: null },
          ],
    references:
      targets.length === 0
        ? []
        : [
            { reference: "#12", kind: "issue", number: 12, title: "Crash", state: "open" },
            { reference: "!12", kind: "change-request", number: 12, title: "Fix", state: "open" },
          ],
    error: null,
    isPending: false,
  }),
}));

import { RightPanelSheet } from "../RightPanelSheet";
import { PullRequestMarkdownEditor } from "./PullRequestMarkdownEditor";

const secondary = EnvironmentId.make("secondary");
const onSave = vi.fn<(next: string) => void>();
const onCancel = vi.fn<() => void>();

function setup() {
  permissions.allowed.clear();
  permissions.listeners.clear();
  onSave.mockReset();
  onCancel.mockReset();
}

async function openEditor(options?: { value?: string; allowEmpty?: boolean }) {
  return render(
    <PullRequestMarkdownEditor
      value={options?.value ?? "Original description"}
      cwd="/repo"
      environmentId={secondary}
      completionScope={{
        environmentId: secondary,
        projectId: ProjectId.make("project"),
        support: { mentions: true, referenceSigils: ["#", "!"] },
      }}
      label="Pull request description"
      saving={false}
      allowEmpty={options?.allowEmpty ?? false}
      onSave={onSave}
      onCancel={onCancel}
    />,
  );
}

function button(screen: Screen, label: string) {
  const match = [...screen.container.querySelectorAll("button")].find(
    (element) => element.textContent === label,
  );
  expect(match, `button ${label}`).toBeDefined();
  return match!;
}

const clickSave = (screen: Screen) => act(async () => button(screen, "Save").click());

async function grant(allowed: boolean) {
  await act(async () => {
    if (allowed) permissions.allowed.add(secondary);
    else permissions.allowed.delete(secondary);
    permissions.listeners.forEach((listener) => listener());
  });
}

it("keeps an edited draft through revocation and saves it after access returns without remounting", async () => {
  setup();
  permissions.allowed.add(secondary);
  await using screen = await openEditor();
  const textarea = screen.container.querySelector("textarea")!;
  await userEvent.clear(textarea);
  await userEvent.type(textarea, "Keep these unsaved edits");

  await grant(false);
  expect(button(screen, "Save").disabled).toBe(true);
  expect(screen.container.querySelector("textarea")).toBe(textarea);

  await grant(true);
  await clickSave(screen);
  expect(onSave).toHaveBeenCalledExactlyOnceWith("Keep these unsaved edits");
});

it("completes @mentions, also in parentheses, and !references on Enter, and Escape closes the list until the next keystroke", async () => {
  setup();
  permissions.allowed.add(secondary);
  await using screen = await openEditor({ value: "" });
  const textarea = screen.container.querySelector("textarea")!;
  await userEvent.type(textarea, "Thanks @ju");
  await expect.element(page.getByRole("option", { name: /julius/ })).toBeVisible();

  await userEvent.keyboard("{Enter}");
  expect(textarea.value).toBe("Thanks @julius ");
  await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();

  await userEvent.type(textarea, "and @");
  await expect.element(page.getByRole("option", { name: /theo/ })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
  await userEvent.type(textarea, "t");
  await expect.element(page.getByRole("option", { name: /theo/ })).toBeVisible();

  await userEvent.type(textarea, " fixes !1");
  await expect.element(page.getByRole("option", { name: /Fix/ })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  expect(textarea.value).toBe("Thanks @julius and @t fixes !12 ");

  await userEvent.type(textarea, "()");
  await userEvent.keyboard("{ArrowLeft}");
  await userEvent.type(textarea, "@th");
  await expect.element(page.getByRole("option", { name: /theo/ })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  expect(textarea.value).toBe("Thanks @julius and @t fixes !12 (@theo)");
  expect(textarea.selectionStart).toBe(textarea.value.length - 1);
  await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
  expect(onCancel).not.toHaveBeenCalled();
  expect(onSave).not.toHaveBeenCalled();
});

const editorAt = (value: string, current?: string, saving = false) => (
  <PullRequestMarkdownEditor
    value={value}
    {...(current === undefined ? {} : { current })}
    cwd="/repo"
    environmentId={secondary}
    completionScope={null}
    label="Description"
    saving={saving}
    onSave={onSave}
    onCancel={onCancel}
  />
);

it("follows the host's text until the draft is edited", async () => {
  setup();
  permissions.allowed.add(secondary);
  await using screen = await render(editorAt("First"));
  await screen.rerender(editorAt("Second"));
  await expect.element(screen.getByRole("textbox")).toHaveValue("Second");
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});

it.each([
  ["the live text", (host: string) => editorAt(host)],
  ["the text it opened with", (host: string) => editorAt("First", host)],
])(
  "keeps an edited draft when the host's text changes under %s, and saves over it only once told to",
  async (_, editor) => {
    setup();
    permissions.allowed.add(secondary);
    await using screen = await render(editor("First"));
    const field = screen.getByRole("textbox");
    await field.fill("My draft");
    await screen.rerender(editor("Changed by someone else"));
    await expect.element(field).toHaveValue("My draft");
    await expect.element(screen.getByText("Changed by someone else")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    await field.click();
    await userEvent.keyboard("{Control>}{Enter}{/Control}");
    expect(onSave).not.toHaveBeenCalled();

    await screen.getByRole("button", { name: "Keep my draft" }).click();
    await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Save" }).click();
    expect(onSave).toHaveBeenCalledExactlyOnceWith("My draft");

    await screen.rerender(editor("Changed again"));
    await screen.getByRole("button", { name: "Discard my draft and use the new text" }).click();
    await expect.element(field).toHaveValue("Changed again");
  },
);

it("does not take its own save for someone else's change", async () => {
  setup();
  permissions.allowed.add(secondary);
  await using screen = await render(editorAt("First"));
  const field = screen.getByRole("textbox");
  await field.fill("My draft");
  // The shown text is the one being saved, then goes back when the save fails.
  await screen.rerender(editorAt("My draft", undefined, true));
  await screen.rerender(editorAt("First"));
  await expect.element(field).toHaveValue("My draft");
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
});

it.each(["ArrowUp", "ArrowDown"])(
  "keeps Shift+%s available for native selection while completing mentions",
  async (key) => {
    setup();
    permissions.allowed.add(secondary);
    await using screen = await openEditor({ value: "previous line\n\nnext line" });
    const textarea = screen.container.querySelector("textarea")!;
    await userEvent.click(textarea);
    const middle = "previous line\n".length;
    textarea.setSelectionRange(middle, middle);
    await userEvent.keyboard("@");
    const first = page.getByRole("option", { name: /julius/ });
    const second = page.getByRole("option", { name: /theo/ });
    await expect.element(first).toHaveAttribute("aria-selected", "true");
    await userEvent.keyboard("{ArrowDown}");
    await expect.element(second).toHaveAttribute("aria-selected", "true");
    await userEvent.keyboard("{ArrowUp}");
    await expect.element(first).toHaveAttribute("aria-selected", "true");

    await userEvent.keyboard(`{Shift>}{${key}}{/Shift}`);

    expect(textarea.selectionStart).toBeLessThan(textarea.selectionEnd);
    expect(textarea.value).toBe("previous line\n@\nnext line");
    expect(onSave).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  },
);

it("keeps the selection and the undo history across a preview", async () => {
  setup();
  permissions.allowed.add(secondary);
  await using screen = await openEditor({ value: "Original" });
  const textarea = screen.container.querySelector("textarea")!;
  await userEvent.type(textarea, " text");
  textarea.setSelectionRange(2, 5);

  await userEvent.click(screen.getByRole("button", { name: "Preview" }));
  await expect.element(textarea).not.toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Write" }));

  const shown = screen.container.querySelector("textarea")!;
  expect(shown).toBe(textarea);
  expect(document.activeElement).toBe(shown);
  expect([shown.selectionStart, shown.selectionEnd]).toEqual([2, 5]);
  await userEvent.keyboard("{Control>}z{/Control}");
  expect(shown.value).not.toBe("Original text");
});

it("holding Escape after closing the suggestions does not cancel the edit", async () => {
  setup();
  permissions.allowed.add(secondary);
  await using screen = await openEditor({ value: "" });
  const textarea = screen.container.querySelector("textarea")!;
  await userEvent.type(textarea, "Thanks @ju");
  await expect.element(page.getByRole("option", { name: /julius/ })).toBeVisible();
  await userEvent.keyboard("{Escape}");
  await expect.element(page.getByRole("listbox")).not.toBeInTheDocument();
  await act(() =>
    textarea.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        bubbles: true,
        cancelable: true,
        repeat: true,
      }),
    ),
  );
  expect(onCancel).not.toHaveBeenCalled();
});

it("Escape cancels the edit without closing the right panel sheet", async () => {
  setup();
  permissions.allowed.add(secondary);
  const onCloseSheet = vi.fn();
  function EditableComment() {
    const [editing, setEditing] = useState(true);
    if (!editing) return <p>Original description</p>;
    return (
      <PullRequestMarkdownEditor
        value="Original description"
        cwd="/repo"
        environmentId={secondary}
        completionScope={null}
        label="Pull request description"
        saving={false}
        onSave={onSave}
        onCancel={() => {
          onCancel();
          setEditing(false);
        }}
      />
    );
  }
  await using _screen = await render(
    <RightPanelSheet animationDurationMs={0} open onClose={onCloseSheet}>
      <EditableComment />
    </RightPanelSheet>,
  );
  const textarea = page.getByRole("textbox", { name: "Pull request description" });
  await expect.element(textarea).toHaveFocus();

  await userEvent.keyboard("{Escape}");
  await expect.element(textarea).not.toBeInTheDocument();
  expect(onCancel).toHaveBeenCalledTimes(1);
  expect(onCloseSheet).not.toHaveBeenCalled();

  await userEvent.keyboard("{Escape}");
  expect(onCloseSheet).toHaveBeenCalledTimes(1);
});
