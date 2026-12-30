import { Editor, Node, type Extensions, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { EditorState, TextSelection } from "@tiptap/pm/state";
import { expect, it, vi } from "vite-plus/test";

import { serializeEditorDoc } from "../composer-rich-text-doc";
import {
  formatInlineContextReference,
  insertInlineContextReference,
  leadingBoundary,
} from "../lib/composerContextReferences";
import { captureComposerAttachmentInsertion } from "./composerAttachmentInsertion";
import { ComposerMarkdownSourceExtension } from "../composer-markdown-source";

const image = { kind: "image", contextId: "image_pending", label: "picture.png" } as const;

function createEditor(content: JSONContent, extensions: Extensions = []) {
  const editor = new Editor({
    extensions: [
      StarterKit.configure({ trailingNode: false }),
      Node.create({
        name: "composer-context-reference",
        group: "inline",
        inline: true,
        atom: true,
        addAttributes: () => ({
          kind: { default: "" },
          contextId: { default: "" },
          label: { default: "" },
          source: { default: "" },
        }),
      }),
      ...extensions,
    ],
    content,
  });
  editor.view.updateState(editor.state.reconfigure({ plugins: editor.extensionManager.plugins }));
  return editor;
}

it.each([
  { name: "continued typing", selected: "", insertedBefore: "" },
  { name: "replaced selected text", selected: "selected", insertedBefore: "" },
  { name: "an edit before the paste point", selected: "", insertedBefore: "prefix " },
])("keeps the paste point and current caret after $name", ({ selected, insertedBefore }) => {
  const editor = createEditor({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: `Before ${selected}` }] }],
  });
  try {
    // Headless Tiptap has no mounted view, so its lifecycle getter reports destroyed.
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 8, 8 + selected.length)),
    );
    const insertion = captureComposerAttachmentInsertion(editor, () => "draft");
    if (insertedBefore) editor.view.dispatch(editor.state.tr.insertText(insertedBefore, 1));
    editor.view.dispatch(editor.state.tr.insertText("yaz"));
    expect(insertion.insert([image])).toBe(true);
    expect(serializeEditorDoc(editor.state.doc).value).toContain(
      formatInlineContextReference(image),
    );
    insertion.dispose();
    editor.view.dispatch(editor.state.tr.insertText("maya"));

    expect(serializeEditorDoc(editor.state.doc).value).toBe(
      `${insertedBefore}Before ${formatInlineContextReference(image)} yazmaya`,
    );
  } finally {
    editor.destroy();
  }
});

it("maps source-marker rewrites before the paste point when the caret enters styled text", () => {
  const editor = createEditor(
    {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "bold", marks: [{ type: "bold" }] },
            { type: "text", text: " after" },
          ],
        },
      ],
    },
    [ComposerMarkdownSourceExtension],
  );
  try {
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
    const insertion = captureComposerAttachmentInsertion(editor, () => "draft");
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 3)));
    expect(editor.state.doc.textContent).toContain("**bold**");
    expect(insertion.insert([image])).toBe(true);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(
      `**bold** after ${formatInlineContextReference(image)} `,
    );
  } finally {
    editor.destroy();
  }
});

it.each([
  {
    name: "text added after",
    value: "Hello world @src/a.ts",
    expected: "Hello IMAGE world @src/a.ts",
  },
  { name: "text added before", value: "Oh, Hello world", expected: "Oh, Hello IMAGE world" },
  { name: "text added at", value: "Hello dictated world", expected: "Hello IMAGE dictated world" },
  { name: "different text around", value: "Something else", expected: null },
])("follows the paste point through a rewritten prompt with $name it", ({ value, expected }) => {
  const paragraph = (text: string) => ({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
  const editor = createEditor(paragraph("Hello world"));
  try {
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 7)));
    const insertion = captureComposerAttachmentInsertion(editor, () => "draft");
    editor.commands.setContent(paragraph(value), { emitUpdate: false });
    expect(insertion.insert([image])).toBe(expected !== null);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(
      expected?.replace("IMAGE", formatInlineContextReference(image)) ?? value,
    );
  } finally {
    editor.destroy();
  }
});

it.each([
  {
    name: "itself",
    value: "Hello dictated words",
    expected: "Hello IMAGE dictated words",
  },
  { name: "inside it", value: "Hello wor new ld", expected: "Hello IMAGE wor new ld" },
  { name: "only after it", value: "Hello world @src/a.ts", expected: "Hello IMAGE @src/a.ts" },
  { name: "only before it", value: "Oh, Hello world", expected: "Oh, Hello IMAGE" },
])(
  "replaces a selection only while a rewrite changes nothing in it: $name",
  ({ value, expected }) => {
    const paragraph = (text: string) => ({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text }] }],
    });
    const editor = createEditor(paragraph("Hello world"));
    try {
      using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
      editor.view.dispatch(
        editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 7, 12)),
      );
      const insertion = captureComposerAttachmentInsertion(editor, () => "draft");
      editor.commands.setContent(paragraph(value), { emitUpdate: false });
      expect(insertion.insert([image])).toBe(true);
      expect(serializeEditorDoc(editor.state.doc).value.trimEnd()).toBe(
        expected.replace("IMAGE", formatInlineContextReference(image)),
      );
    } finally {
      editor.destroy();
    }
  },
);

it.each([
  { name: "typing inside it", at: 9, expected: "Hello IMAGE woNEWrld" },
  { name: "typing before it", at: 1, expected: "NEWHello IMAGE" },
])("keeps text typed into a selection while its image prepares: $name", ({ at, expected }) => {
  const editor = createEditor({
    type: "doc",
    content: [{ type: "paragraph", content: [{ type: "text", text: "Hello world" }] }],
  });
  try {
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    editor.view.dispatch(
      editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 7, 12)),
    );
    const insertion = captureComposerAttachmentInsertion(editor, () => "draft");
    editor.view.dispatch(editor.state.tr.insertText("NEW", at));
    expect(insertion.insert([image])).toBe(true);
    expect(serializeEditorDoc(editor.state.doc).value.trimEnd()).toBe(
      expected.replace("IMAGE", formatInlineContextReference(image)),
    );
  } finally {
    editor.destroy();
  }
});

it("inserts on the empty line below a divider without a second line break", () => {
  const editor = createEditor({
    type: "doc",
    content: [{ type: "horizontalRule" }, { type: "paragraph" }],
  });
  try {
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.create(editor.state.doc, 2)));
    const insertion = captureComposerAttachmentInsertion(editor, () => "draft");
    expect(insertion.insert([image])).toBe(true);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(
      `---\n${formatInlineContextReference(image)} `,
    );
  } finally {
    editor.destroy();
  }
});

it("keeps a pending image reference as text inside a code block", () => {
  const editor = createEditor({
    type: "doc",
    content: [{ type: "codeBlock", content: [{ type: "text", text: "Before " }] }],
  });
  try {
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
    const insertion = captureComposerAttachmentInsertion(editor, () => "draft");
    editor.view.dispatch(editor.state.tr.insertText("yaz"));
    expect(insertion.insert([image])).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText("maya"));
    expect(editor.state.doc.childCount).toBe(1);
    expect(editor.state.doc.firstChild?.type.name).toBe("codeBlock");
    expect(editor.state.doc.firstChild?.textContent).toBe(
      `Before ${formatInlineContextReference(image)} yazmaya`,
    );
  } finally {
    editor.destroy();
  }
});

it.each([
  { finishesFirst: "first", before: "Before ", after: "" },
  { finishesFirst: "second", before: "Before ", after: "" },
  { finishesFirst: "first", before: "Compare", after: " screenshots" },
])(
  "keeps two pastes at $before|$after in paste order when the $finishesFirst image prepares first",
  ({ finishesFirst, before, after }) => {
    const editor = createEditor({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: before + after }] }],
    });
    try {
      using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
      editor.view.dispatch(
        editor.state.tr.setSelection(TextSelection.create(editor.state.doc, before.length + 1)),
      );
      const firstImage = { ...image, contextId: "image_first", label: "first.png" };
      const secondImage = { ...image, contextId: "image_second", label: "second.png" };
      const first = captureComposerAttachmentInsertion(editor, () => "draft");
      const second = captureComposerAttachmentInsertion(editor, () => "draft");
      if (finishesFirst === "second") expect(second.insert([secondImage])).toBe(true);
      expect(first.insert([firstImage])).toBe(true);
      if (finishesFirst === "first") expect(second.insert([secondImage])).toBe(true);

      expect(serializeEditorDoc(editor.state.doc).value).toBe(
        `${before.trimEnd()} ${formatInlineContextReference(firstImage)} ${formatInlineContextReference(secondImage)} ${after.trimStart()}`,
      );
    } finally {
      editor.destroy();
    }
  },
);

const pasted = `Compare ${formatInlineContextReference(image)} screenshots`;
const atReference = { type: "composer-context-reference", attrs: { source: "@src/a.ts" } };

it.each([
  { name: "keeps the paste point across another draft's edits", expected: pasted },
  {
    name: "gives up the paste point when the draft returns changed",
    returnsTo: [{ type: "text", text: "Compare screenshots later" }],
    expected: "Compare screenshots later",
  },
  {
    name: "keeps the paste point when the draft returns with a reference chip",
    before: "@src/a.ts ",
    returnsTo: [atReference, { type: "text", text: " Compare screenshots" }],
    expected: `@src/a.ts ${pasted}`,
  },
])("$name", ({ before = "", returnsTo, expected }) => {
  const paragraph = (content: JSONContent[]) => ({
    type: "doc",
    content: [{ type: "paragraph", content }],
  });
  const original = [{ type: "text", text: `${before}Compare screenshots` }];
  const editor = createEditor(paragraph(original));
  let draftKey = "first";
  const swapDraft = (key: string, content: JSONContent[]) => {
    draftKey = key;
    editor.view.updateState(
      EditorState.create({
        doc: editor.schema.nodeFromJSON(paragraph(content)),
        plugins: editor.state.plugins,
      }),
    );
  };
  try {
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    editor.view.dispatch(
      editor.state.tr.setSelection(
        TextSelection.create(editor.state.doc, before.length + "Compare".length + 1),
      ),
    );
    const insertion = captureComposerAttachmentInsertion(editor, () => draftKey);
    swapDraft("second", []);
    editor.view.dispatch(editor.state.tr.insertText("Note", 1));
    swapDraft("first", returnsTo ?? original);
    editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));

    expect(insertion.insert([image])).toBe(expected.includes(image.contextId));
    expect(serializeEditorDoc(editor.state.doc).value).toBe(expected);
  } finally {
    editor.destroy();
  }
});

it.each<{
  name: string;
  content: JSONContent[];
  select: (editor: Editor) => boolean;
  chip: boolean;
  prompt: string;
  afterType?: string;
}>([
  {
    name: "a Select All",
    content: [{ type: "paragraph", content: [{ type: "text", text: "Draft" }] }],
    select: (editor: Editor) => editor.commands.selectAll(),
    chip: true,
    prompt: `${formatInlineContextReference(image)} `,
  },
  {
    name: "text in a code block",
    content: [{ type: "codeBlock", content: [{ type: "text", text: "code" }] }],
    select: (editor: Editor) => editor.commands.setTextSelection({ from: 1, to: 5 }),
    chip: false,
    prompt: `\`\`\`\n${formatInlineContextReference(image)} `,
  },
  {
    name: "the caret at the start of bold text",
    content: [
      {
        type: "paragraph",
        content: [{ type: "text", text: "bold", marks: [{ type: "bold" }] }],
      },
    ],
    select: (editor: Editor) => editor.commands.setTextSelection(1),
    chip: true,
    prompt: `${formatInlineContextReference(image)} **bold**`,
    afterType: `${formatInlineContextReference(image)} x**bold**`,
  },
  {
    name: "the caret at the start of bold text after a space",
    content: [
      {
        type: "paragraph",
        content: [
          { type: "text", text: "hi " },
          { type: "text", text: "bold", marks: [{ type: "bold" }] },
        ],
      },
    ],
    select: (editor: Editor) => editor.commands.setTextSelection(4),
    chip: true,
    prompt: `hi ${formatInlineContextReference(image)} **bold**`,
    afterType: `hi ${formatInlineContextReference(image)} x**bold**`,
  },
])("replaces $name with the pasted image", ({ content, select, chip, prompt, afterType }) => {
  const editor = createEditor({ type: "doc", content });
  try {
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    select(editor);
    expect(captureComposerAttachmentInsertion(editor, () => "draft").insert([image])).toBe(true);
    let chips = 0;
    editor.state.doc.descendants((node) => {
      if (node.type.name === "composer-context-reference") chips++;
    });
    expect(chips).toBe(chip ? 1 : 0);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(prompt);
    expect(editor.state.selection.empty).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText("x"));
    expect(serializeEditorDoc(editor.state.doc).value).toBe(afterType ?? `${prompt}x`);
  } finally {
    editor.destroy();
  }
});

it("keeps bold text bold after pasting an image inside its shown Markdown source", () => {
  const editor = createEditor(
    {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "hi " },
            { type: "text", text: "bold", marks: [{ type: "bold" }] },
          ],
        },
      ],
    },
    [ComposerMarkdownSourceExtension],
  );
  try {
    using _alive = vi.spyOn(editor, "isDestroyed", "get").mockReturnValue(false);
    editor.commands.setTextSelection(4);
    // The caret shows `**bold**` as source; place it after the opening `**`.
    editor.commands.setTextSelection(6);
    expect(captureComposerAttachmentInsertion(editor, () => "draft").insert([image])).toBe(true);
    editor.view.dispatch(editor.state.tr.insertText("x"));
    editor.commands.setTextSelection(1);
    const ref = formatInlineContextReference(image);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`hi **${ref} xbold**`);
    const styled: string[] = [];
    editor.state.doc.descendants((node) => {
      if (node.isInline && node.marks.some((mark) => mark.type.name === "bold"))
        styled.push(node.isText ? node.text! : node.type.name);
    });
    expect(styled).toEqual(["composer-context-reference", " xbold"]);
  } finally {
    editor.destroy();
  }
});

it("omits the leading space only after paired opening Markdown delimiters", () => {
  const ref = formatInlineContextReference(image);
  expect(insertInlineContextReference("**bold**", 2, image).prompt).toBe(`**${ref} bold**`);
  expect(insertInlineContextReference("hi **bold**", 5, image).prompt).toBe(`hi **${ref} bold**`);
  expect(insertInlineContextReference("`code`", 1, image).prompt).toBe(`\`${ref} code\``);
  expect(insertInlineContextReference("hi\n**bold**", 5, image).prompt).toBe(`hi\n**${ref} bold**`);
  for (const [prompt, start] of [
    ["(**bold**)", 3],
    ["—**bold**—", 3],
    ["(`code`)", 2],
    ["😀**bold**", 4],
    ["重要**bold**", 4],
  ] as const) {
    expect(leadingBoundary(prompt, start), JSON.stringify([prompt, start])).toBe("");
  }

  for (const [prompt, start] of [
    ["a**", 3],
    ["2*3", 2],
    ["**bold**", 8],
    ["hi**bold**", 4],
    ["\uFFFC**bold**", 3],
    ["```md\n**bold**\n```", 8],
    ["**` x ` bar**", 7],
  ] as const) {
    expect(leadingBoundary(prompt, start), JSON.stringify([prompt, start])).toBe(" ");
  }
});
