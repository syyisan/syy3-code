import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it, vi } from "vite-plus/test";

import { composerTargetKey, DraftId } from "../../composerDraftStore";
import { composerCommandKeyHandler } from "./composerCommandKey";

function setup(prompt: string) {
  const applyPromptReplacement = vi.fn(() => true);
  const submitComposer = vi.fn();
  const input: Parameters<typeof composerCommandKeyHandler>[0] = {
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    getShortcutContext: () => ({
      terminalFocus: false,
      terminalOpen: false,
      previewFocus: false,
      previewOpen: false,
      isWeb: true,
      isDesktop: false,
    }),
    sendShortcut: "enter",
    routeKind: "draft",
    phase: "ready",
    canSteer: true,
    followUpBehavior: "queue",
    isSoftwareKeyboardOpen: false,
    isLiteralPendingAnswer: false,
    readPromptHistory: () => ({ entries: [], earlier: null }),
    canRecallPromptHistory: () => false,
    pendingPromptHistoryRef: { current: null },
    promptHistoryPositionRef: { current: null },
    composerDraftTarget: DraftId.make("draft"),
    promptRef: { current: prompt },
    composerEditorRef: {
      current: {
        focus: vi.fn(),
        focusAt: vi.fn(),
        focusAtEnd: vi.fn(),
        pasteAtCodeBlockEnd: () => false,
        readSelectionRange: () => ({ start: prompt.length, end: prompt.length }),
        captureAttachmentInsertion: () => undefined,
        requestCitationComment: vi.fn(),
        readSnapshot: () => ({
          value: prompt,
          cursor: prompt.length,
          expandedCursor: prompt.length,
          contextIds: [],
        }),
        isCaretOnVisualEdge: () => false,
      },
    },
    composerMenuItemsRef: { current: [] },
    activeComposerMenuItemRef: { current: null },
    setComposerDraftPrompt: vi.fn(),
    setComposerDraftThreadContexts: vi.fn(),
    setComposerDraftEnvironmentContexts: vi.fn(),
    setComposerCursor: vi.fn(),
    setComposerTrigger: vi.fn(),
    setComposerHighlightedItemId: vi.fn(),
    dismissComposerTrigger: vi.fn(),
    nudgeComposerMenuHighlight: vi.fn(),
    onSelectComposerItem: vi.fn(),
    resolveActiveComposerTrigger: () => ({ trigger: null }),
    readComposerSnapshot: () => ({ value: prompt }),
    applyPromptReplacement,
    submitComposer,
    promptSuggestion: null,
    dismissPromptSuggestion: vi.fn(),
  };
  return {
    input,
    onKey: composerCommandKeyHandler(input),
    applyPromptReplacement,
    submitComposer,
  };
}

function keyEvent(key: string, shiftKey: boolean) {
  return { key, shiftKey, ctrlKey: false, metaKey: false, altKey: false } as KeyboardEvent;
}

it("keeps ArrowUp in the editor after a recalled prompt changes outside the editor", () => {
  const { input } = setup("Edited prompt");
  const load = vi.fn(() => Promise.resolve());
  const onKey = composerCommandKeyHandler({
    ...input,
    canRecallPromptHistory: () => true,
    readPromptHistory: () => ({ entries: [], earlier: { cursor: "older", load } }),
    promptHistoryPositionRef: {
      current: {
        targetKey: composerTargetKey(input.composerDraftTarget),
        position: { entryId: "last-loaded-prompt", recalled: "Original prompt" },
      },
    },
  });

  const handled = onKey("ArrowUp", keyEvent("ArrowUp", false));
  input.pendingPromptHistoryRef.current = null;

  expect(load).not.toHaveBeenCalled();
  expect(handled).toBe(false);
});

describe("composer menu arrows", () => {
  function setupOpenMenu() {
    const { input } = setup("/\nSecond paragraph");
    const nudgeComposerMenuHighlight = vi.fn();
    const onKey = composerCommandKeyHandler({
      ...input,
      composerMenuItemsRef: {
        current: [
          {
            id: "model",
            type: "slash-command",
            command: "model",
            label: "/model",
            description: "",
          },
        ],
      },
      resolveActiveComposerTrigger: () => ({
        trigger: { kind: "slash-command", query: "", rangeStart: 0, rangeEnd: 1 },
      }),
      nudgeComposerMenuHighlight,
    });
    return {
      onKey,
      nudgeComposerMenuHighlight,
      onSelectComposerItem: input.onSelectComposerItem,
    };
  }

  it.each(["ctrlKey", "metaKey", "altKey"] as const)(
    "leaves %s Tab shortcuts out of menu selection and list indentation",
    (modifier) => {
      const { onKey, onSelectComposerItem } = setupOpenMenu();
      for (const shift of [false, true]) {
        const event = { ...keyEvent("Tab", shift), [modifier]: true };
        expect(onKey("Tab", event)).toBe(false);
        const list = setup("  - item");
        expect(list.onKey("Tab", event)).toBe(false);
        expect(list.applyPromptReplacement).not.toHaveBeenCalled();
      }
      expect(onSelectComposerItem).not.toHaveBeenCalled();
      expect(onKey("Tab", keyEvent("Tab", false))).toBe(true);
      expect(onSelectComposerItem).toHaveBeenCalledOnce();
    },
  );

  it("moves the highlight on a plain arrow", () => {
    const { onKey, nudgeComposerMenuHighlight } = setupOpenMenu();
    expect(onKey("ArrowDown", keyEvent("ArrowDown", false))).toBe(true);
    expect(nudgeComposerMenuHighlight).toHaveBeenCalledWith("ArrowDown");
  });

  it.each(["ctrlKey", "altKey", "metaKey"] as const)(
    "leaves a %s arrow to the editor",
    (modifier) => {
      const { onKey, nudgeComposerMenuHighlight } = setupOpenMenu();
      for (const key of ["ArrowDown", "ArrowUp"]) {
        expect(onKey(key, { ...keyEvent(key, false), [modifier]: true })).toBe(false);
      }
      expect(nudgeComposerMenuHighlight).not.toHaveBeenCalled();
    },
  );
});
