import { settleComposerSearch } from "@t3tools/client-runtime/composer-editor/trigger-continuation";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { useComposerTriggerState } from "./useComposerTriggerState";

type TriggerState = ReturnType<typeof useComposerTriggerState>;

async function openComposer() {
  const current = {} as { state: TriggerState };
  function Probe() {
    const state = useComposerTriggerState(() => null);
    return (
      <span
        ref={() => {
          current.state = state;
        }}
      >
        {state.trigger?.query}
      </span>
    );
  }
  const screen = await render(<Probe />);
  return {
    current,
    type: (text: string) => current.state.editTrigger(text, text.length, false),
    [Symbol.asyncDispose]: () => screen[Symbol.asyncDispose](),
  };
}

const folder = { label: "Foreign Subsidiaries", path: "docs/Foreign Subsidiaries" };

it("keeps an @ search open across a space, and Escape keeps it closed", async () => {
  await using composer = await openComposer();
  composer.type("@Foreign");
  composer.type("@Foreign ");
  composer.type("@Foreign Sub");
  const text = "@Foreign Sub";
  const open = composer.current.state.resolveTrigger(text, text.length);
  expect(open).toMatchObject({ kind: "path", query: "Foreign Sub", rangeStart: 0 });
  composer.current.state.dismissTrigger(open);
  composer.type("@Foreign Subs");
  expect(composer.current.state.resolveTrigger("@Foreign Subs", 13)).toBeNull();
});

it("does not let a late search answer replace the text typed after it", async () => {
  await using composer = await openComposer();
  composer.type("@Foreign");
  composer.type("@Foreign Sub");
  const searched = composer.current.state.resolveTrigger("@Foreign Sub", 12);
  const settled = settleComposerSearch({ trigger: searched, results: [folder], isPending: false });
  composer.type("@Foreign Subs");
  composer.current.state.settleTrigger(searched, settled.trigger);
  expect(composer.current.state.resolveTrigger("@Foreign Subs", 13)?.query).toBe("Foreign Subs");
});
