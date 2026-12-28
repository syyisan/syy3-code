import type { ServerProviderSkill } from "@t3tools/contracts";
import type { Editor } from "@tiptap/core";
import { createRef, useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { cdp } from "vite-plus/test/browser";

import "~/index.css";
import { serializeEditorDoc } from "~/composer-rich-text-doc";
import { act, render } from "../../test/render";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
} from "./ComposerPromptEditorTiptap";

const skill = (name: string): ServerProviderSkill => ({
  name,
  path: `/skills/${name}/SKILL.md`,
  enabled: true,
});
const babysit = [skill("babysit")];
const none: ReadonlyArray<ServerProviderSkill> = [];

async function mountComposer(initial: string, skills = none) {
  const drafts: Record<string, string> = { a: initial, b: "other " };
  const editorRef = createRef<ComposerPromptEditorHandle>();
  let write: (value: string) => void = () => {};
  function Composer({
    draftKey,
    skills,
  }: {
    draftKey: string;
    skills: ReadonlyArray<ServerProviderSkill>;
  }) {
    const [, redraw] = useState(0);
    const [cursors, setCursors] = useState<Record<string, number>>({});
    write = (value) => {
      drafts[draftKey] = value;
      setCursors({ ...cursors, [draftKey]: value.length });
      redraw((count) => count + 1);
    };
    const value = drafts[draftKey]!;
    return (
      <ComposerPromptEditor
        editorRef={editorRef}
        draftKey={draftKey}
        value={value}
        cursor={cursors[draftKey] ?? value.length}
        richTextEnabled
        contextRecords={new Map()}
        skills={skills}
        disabled={false}
        placeholder=""
        onChange={(next, cursor) => {
          drafts[draftKey] = next;
          setCursors((current) => ({ ...current, [draftKey]: cursor }));
          redraw((count) => count + 1);
        }}
        onPaste={() => {}}
        onCommandKeyDown={() => false}
      />
    );
  }
  const screen = await render(<Composer draftKey="a" skills={skills} />);
  const editor = screen.container.querySelector<HTMLElement & { editor: Editor }>(
    ".tiptap",
  )!.editor;
  await act(async () => {
    editor.commands.focus("end");
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
  return {
    editor,
    drafts,
    value: () => serializeEditorDoc(editor.state.doc).value,
    chips: () => {
      const names: string[] = [];
      editor.state.doc.descendants((node) => {
        if (node.type.name === "composer-skill") names.push(String(node.attrs.skillName));
      });
      return names;
    },
    show: (draftKey: string, next = skills) =>
      screen.rerender(<Composer draftKey={draftKey} skills={next} />),
    write: (value: string) => act(async () => write(value)),
    [Symbol.asyncDispose]: () => screen[Symbol.asyncDispose](),
  };
}

const compose = (text: string) =>
  act(async () => {
    await cdp().send("Input.imeSetComposition", {
      text,
      selectionStart: text.length,
      selectionEnd: text.length,
    });
  });
const commit = (text: string) =>
  act(async () => {
    await cdp().send("Input.insertText", { text });
  });

async function startComposing(screen: { editor: Editor; value: () => string }, before: string) {
  await compose("にほ");
  await vi.waitFor(() => expect(screen.value()).toBe(`${before}にほ`));
  expect(screen.editor.view.composing).toBe(true);
}

/** What the draft holds once every read of the last composition is done. */
async function settledValue(screen: { editor: Editor; value: () => string }) {
  await vi.waitFor(() => expect(screen.editor.view.composing).toBe(false));
  return screen.value();
}

it("replaces a skill with its chip only after the text composed beside it is committed", async () => {
  await using screen = await mountComposer("$babysit ");
  await startComposing(screen, "$babysit ");

  await screen.show("a", babysit);
  await compose("にほんご");
  await vi.waitFor(() => expect(screen.value()).toBe("$babysit にほんご"));
  expect(screen.chips()).toEqual([]);

  await commit("日本語");
  await vi.waitFor(() => expect(screen.chips()).toEqual(["babysit"]));
  expect(await settledValue(screen)).toBe("$babysit 日本語");
  expect(screen.drafts.a).toBe("$babysit 日本語");

  await commit("です");
  await vi.waitFor(() => expect(screen.value()).toBe("$babysit 日本語です"));
});

it("shows only the latest skills when the list changes twice during a composition", async () => {
  await using screen = await mountComposer("$babysit $review ");
  await startComposing(screen, "$babysit $review ");
  await screen.show("a", babysit);
  await screen.show("a", [skill("review")]);
  await commit("日本語");
  await vi.waitFor(() => expect(screen.chips()).toEqual(["review"]));
  expect(await settledValue(screen)).toBe("$babysit $review 日本語");
});

it("replaces a skill with its chip after the composition is cancelled", async () => {
  await using screen = await mountComposer("$babysit ");
  await startComposing(screen, "$babysit ");
  await screen.show("a", babysit);
  await compose("");
  await vi.waitFor(() => expect(screen.chips()).toEqual(["babysit"]));
  expect(await settledValue(screen)).toBe("$babysit ");
});

it("replaces a skill with its chip when focus leaves during a composition", async () => {
  await using screen = await mountComposer("$babysit ");
  await startComposing(screen, "$babysit ");
  await screen.show("a", babysit);
  await act(async () => screen.editor.view.dom.blur());
  await vi.waitFor(() => expect(screen.chips()).toEqual(["babysit"]));
  expect(await settledValue(screen)).toBe("$babysit にほ");
});

it("leaves the text being composed in the thread it was typed in", async () => {
  await using screen = await mountComposer("$babysit ");
  await startComposing(screen, "$babysit ");
  await screen.show("a", babysit);

  await screen.show("b", babysit);
  expect(screen.editor.view.composing).toBe(false);
  expect(document.activeElement).toBe(screen.editor.view.dom);
  await commit("next");
  await vi.waitFor(() => expect(screen.value()).toBe("other next"));
  expect(screen.drafts).toEqual({ a: "$babysit にほ", b: "other next" });

  await screen.show("a", babysit);
  await vi.waitFor(() => expect(screen.chips()).toEqual(["babysit"]));
  expect(screen.value()).toBe("$babysit にほ");
});

it("commits the text being composed before the draft is rewritten from outside", async () => {
  await using screen = await mountComposer("abc ", babysit);
  await startComposing(screen, "abc ");

  await screen.write("$babysit abc にほ");
  expect(screen.editor.view.composing).toBe(false);
  expect(document.activeElement).toBe(screen.editor.view.dom);
  expect(screen.chips()).toEqual(["babysit"]);
  await commit("!");
  await vi.waitFor(() => expect(screen.value()).toBe("$babysit abc にほ!"));
  expect(screen.drafts.a).toBe("$babysit abc にほ!");
});

it("does not carry the text being composed into a cleared draft", async () => {
  await using screen = await mountComposer("abc ");
  await startComposing(screen, "abc ");
  await screen.write("");
  expect(screen.editor.view.composing).toBe(false);
  await commit("next");
  await vi.waitFor(() => expect(screen.value()).toBe("next"));
  expect(screen.drafts.a).toBe("next");
});
