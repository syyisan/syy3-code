import type { SelectedLineRange } from "@pierre/diffs";
import { parsePatchFiles } from "@pierre/diffs/utils/parsePatchFiles";
import type { ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../../test/render";

const state = vi.hoisted(() => ({
  toast: vi.fn(),
  options: null as unknown as {
    onGutterUtilityClick: (range: SelectedLineRange | null) => void;
    onLineSelectionEnd: (range: SelectedLineRange | null) => void;
  },
}));
vi.mock("../../ui/toast", () => ({ toastManager: { add: state.toast } }));
vi.mock("@pierre/diffs/react", () => ({
  FileDiff: ({ options }: { options: typeof state.options }) => {
    state.options = options;
    return null;
  },
}));

import { GuideFileDiff } from "./GuideFileDiff";

const file = parsePatchFiles(
  "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -10 +10 @@\n-old\n+new\n",
)[0]!.files[0]!;
const outside: SelectedLineRange = { start: 2, end: 2, side: "additions" };
type Commenting = NonNullable<ComponentProps<typeof GuideFileDiff>["commenting"]>;

it("says why a selected line outside the diff takes no comment", async () => {
  state.toast.mockReset();
  await using _screen = await render(
    <GuideFileDiff
      path="a.ts"
      file={file}
      commenting={{ rangeComments: true, pending: [] } as unknown as Commenting}
      loadDiffFiles={() => Promise.reject(new Error("unused"))}
    />,
  );
  // A gutter click also ends a selection, so it stays quiet itself.
  state.options.onGutterUtilityClick(outside);
  state.options.onLineSelectionEnd(null);
  expect(state.toast).not.toHaveBeenCalled();

  state.options.onLineSelectionEnd(outside);
  expect(state.toast).toHaveBeenCalledWith(
    expect.objectContaining({ title: "Comments must be anchored to a line within the diff." }),
  );
});
