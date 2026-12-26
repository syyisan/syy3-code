import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";

const { openLink } = vi.hoisted(() => ({ openLink: vi.fn(async () => {}) }));
vi.mock(import("./useOpenLink"), () => ({ useOpenLink: () => openLink }));
vi.mock(import("./previewRuntime"), async (original) => ({
  ...(await original()),
  isPreviewAvailableFor: () => true,
}));
vi.mock(import("~/state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));

import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { render } from "../../test/render";
import { WebLink } from "./WebLink";

const href = "https://example.com/pull/1";
const threadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};

it.each<{
  name: string;
  target: "app" | "system";
  init?: MouseEventInit;
  threadRef: ScopedThreadRef | null;
  inApp: boolean;
}>([
  { name: "a click that opens in the app", target: "app", threadRef, inApp: true },
  { name: "the system browser setting", target: "system", threadRef, inApp: false },
  { name: "a modified click", target: "app", init: { ctrlKey: true }, threadRef, inApp: false },
  { name: "a page with no thread", target: "app", threadRef: null, inApp: false },
])("decides who follows the link for $name", async ({ target, init, threadRef, inApp }) => {
  openLink.mockClear();
  __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, browserLinkTarget: target });
  using _settings = {
    [Symbol.dispose]: () => __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS),
  };
  let prevented = false;
  await using screen = await render(
    // The wrapper keeps a click left to the browser from opening a tab in the test.
    <div
      onClick={(event) => {
        prevented = event.defaultPrevented;
        event.preventDefault();
      }}
    >
      <WebLink href={href} threadRef={threadRef}>
        Open
      </WebLink>
    </div>,
  );
  screen.container
    .querySelector("a")!
    .dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
  expect(prevented).toBe(inApp);
  expect(openLink).toHaveBeenCalledTimes(inApp ? 1 : 0);
});
