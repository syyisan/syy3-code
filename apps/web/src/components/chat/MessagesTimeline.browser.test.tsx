import { injectHtmlRenderBootstrap } from "@t3tools/shared/htmlRender";
import { HtmlRenderDocument } from "../files/BrowserDocumentFrame";
import { AudioPreview } from "../files/AudioPreview";
import { cdp, page, userEvent } from "vite-plus/test/browser";
import { RegistryContext } from "@effect/atom-react";
import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  ComposerContextId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  TurnItemId,
  ScheduledTaskId,
  ThreadId,
  type OrchestrationV2Subagent,
  type ServerProvider,
} from "@t3tools/contracts";
import { type LegendListRef } from "@legendapp/list/react";
import {
  createRef,
  Profiler,
  StrictMode,
  useState,
  type ComponentProps,
  type ReactElement,
  useRef,
} from "react";
import { createPortal } from "react-dom";
import * as DateTime from "effect/DateTime";
import { Atom, AsyncResult } from "effect/reactivity";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import "~/index.css";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentProjects } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { environmentThreadDetails, environmentThreadShells } from "../../state/threads";
import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import { SharedTooltipProvider } from "../ui/shared-tooltip";
import { observeResize } from "~/lib/observeResize";
import { OwnerWindowContext } from "~/lib/ownerWindow";
import { PortalContainerContext } from "../ui/portal-container";
import { RevertConfirmHost, openRevertConfirm } from "./ChatOverlayHosts";
import { MessagesTimeline } from "./MessagesTimeline";
import { ThreadSyncStatus } from "./ThreadNow";
import { ScrollToEndButton } from "./TimelineOverlays";
import { useTimelineFollow } from "./useTimelineFollow";
import { V2LifecycleRow } from "./V2LifecycleRow";
import { createWorkspaceFocusController, workspaceAreaProps } from "../../lib/workspaceFocus";
import { resolveTimelineIsAtEnd } from "./MessagesTimeline.logic";
import { makeStreamingTimelineFixture } from "../../test-fixtures";
import {
  type PendingApproval,
  deriveTimelineEntriesFromVisibleTurnItems,
} from "../../session-logic";
import { ViewedImagesTimelineRow } from "./TimelineWorkEntryRow";
import {
  THOUGHT_PREVIEW_MAX_LENGTH,
  THOUGHT_PREVIEW_SOURCE_MAX_LENGTH,
  thoughtPreviewMarkdown,
} from "./TimelineWorkEntryRow.logic";
import { wordsHast } from "~/markdown/wordsHast";
import { TimelineRowCtx } from "./timelineRowContext";
import { TimelineMinimap } from "./TimelineMinimap";
import { searchableMessageSegments } from "@t3tools/shared/threadFindText";
import { countThreadSearchOccurrences } from "@t3tools/shared/threadSearch";
import { collectThreadFindRanges } from "./threadFindHighlights";
import { toastManager } from "../ui/toast";
import type { CitedHistory } from "./citationProcedure";
import { __setClientSettingsForTests } from "../../hooks/useSettings";
import type { TimelineNavigation } from "./timelineViewport";
import { rememberTimelinePosition } from "./timelineScrollAnchoring";
import {
  COMPOSER_CONTEXT_CLIPBOARD_MIME,
  decodeComposerContextFragment,
} from "@t3tools/shared/composerContextClipboard";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
} from "@t3tools/shared/composerContextReferences";

const environmentQuery = vi.hoisted(() => ({
  error: "Pull request not found" as string | null,
  data: null as unknown,
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (() => ({
    data: environmentQuery.data,
    dataUpdatedAt: 0,
    error: environmentQuery.error,
    failure: null,
    isPending: false,
    isSuccess: false,
    refresh: () => {},
  })) as never,
}));

const stubbedAsset = vi.hoisted(() => ({
  url: "",
  failed: false,
  imageDimensions: undefined as { width: number; height: number } | undefined,
}));
const previewAccess = vi.hoisted(() => ({ granted: false }));
vi.mock(import("~/browser/previewRuntime"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    isPreviewAvailableFor: ((...args) =>
      previewAccess.granted ||
      actual.isPreviewAvailableFor(...args)) as typeof actual.isPreviewAvailableFor,
  };
});
vi.mock(import("~/state/session"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    readEnvironmentScope: ((...args) =>
      previewAccess.granted ||
      actual.readEnvironmentScope(...args)) as typeof actual.readEnvironmentScope,
  };
});

vi.mock(import("~/assets/assetUrls"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    useAssetUrlState: ((...args: Parameters<typeof actual.useAssetUrlState>) =>
      stubbedAsset.failed
        ? { _tag: "Failure" }
        : stubbedAsset.url
          ? {
              _tag: "Success",
              url: stubbedAsset.url,
              imageDimensions: stubbedAsset.imageDimensions,
            }
          : actual.useAssetUrlState(...args)) as typeof actual.useAssetUrlState,
    useAssetUrls: ((...args: Parameters<typeof actual.useAssetUrls>) =>
      stubbedAsset.url
        ? args[1].map(() => stubbedAsset.url)
        : actual.useAssetUrls(...args)) as typeof actual.useAssetUrls,
  };
});

const ENVIRONMENT_ID = EnvironmentId.make("environment-local");
const CREATED_AT = "2026-03-17T19:12:28.000Z";

type TimelineProps = ComponentProps<typeof MessagesTimeline>;
type Entry = TimelineProps["timelineEntries"][number];

// The timeline remembers scroll position and open disclosures per thread key,
// so every render gets a fresh thread.
function baseProps(): Omit<TimelineProps, "timelineEntries"> {
  return {
    isWorking: false,
    listRef: createRef<LegendListRef | null>(),
    latestRun: null,
    turnDiffSummaries: [],
    runs: [],
    routeThreadKey: `environment-local:thread-${Math.random().toString(36).slice(2)}`,
    onOpenThread: () => {},
    onForkFromRun: async () => {},
    supportsConversationRollback: false,
    onRevertToTurnCount: () => {},
    isRevertingCheckpoint: false,
    onImageExpand: () => {},
    activeThreadEnvironmentId: ENVIRONMENT_ID,
    markdownCwd: undefined,
    resolvedTheme: "light",
    timestampFormat: "locale",
    workspaceRoot: undefined,
    anchorMessageId: null,
    onAnchorReady: () => {},
    onAnchorSizeChanged: () => {},
    contentInsetEndAdjustment: 0,
    emptyPlaceholderInset: 0,
    liveFollowEnabled: true,
    onIsAtEndChange: () => {},
  };
}

function message(
  text: string,
  overrides: Partial<Extract<Entry, { kind: "message" }>["message"]> = {},
  id = "message-1",
): Entry {
  return {
    id: `entry-${id}`,
    kind: "message",
    createdAt: CREATED_AT,
    message: {
      id: MessageId.make(id),
      role: "user",
      text,
      runId: null,
      createdAt: CREATED_AT,
      updatedAt: CREATED_AT,
      streaming: false,
      ...overrides,
    },
  };
}

function work(id: string, entry: Record<string, unknown>): Entry {
  return {
    id,
    kind: "work",
    createdAt: CREATED_AT,
    entry: { id, createdAt: CREATED_AT, ...entry },
  } as Entry;
}

function v2Item(type: string, fields: Record<string, unknown>) {
  const id = (fields.id as string | undefined) ?? type;
  return {
    position: 0,
    visibility: "local",
    sourceThreadId: "thread-1",
    sourceItemId: id,
    item: {
      id,
      threadId: "thread-1",
      runId: "run-1",
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: {},
      type,
      ...fields,
    },
  } as never;
}

async function renderElement(element: ReactElement, options: { router?: false } = {}) {
  const container = document.createElement("div");
  container.style.cssText = "height: 1200px; width: 900px; display: flex; flex-direction: column;";
  const screen = await render(element, { container, ...options });
  const buttons = (name: string | RegExp) =>
    [...container.querySelectorAll<HTMLElement>("button, [role=button]")].filter((button) => {
      const label = button.getAttribute("aria-label") ?? button.textContent ?? "";
      return typeof name === "string" ? label === name : name.test(label);
    });
  return Object.assign(screen, {
    text: () => container.textContent ?? "",
    buttons,
    button: (name: string | RegExp) => {
      const [match] = buttons(name);
      if (!match) throw new Error(`Missing button: ${String(name)}`);
      return match;
    },
  });
}

function renderTimeline(entries: ReadonlyArray<Entry>, props: Partial<TimelineProps> = {}) {
  return renderElement(
    <MessagesTimeline {...baseProps()} timelineEntries={entries as Entry[]} {...props} />,
  );
}

async function click(element: HTMLElement) {
  await act(async () => element.click());
}

function setup({ scheduledTasks = [] as ReadonlyArray<{ id: string; title: string }> } = {}) {
  environmentQuery.error = "Pull request not found";
  environmentQuery.data = { tasks: scheduledTasks };
}

/**
 * LegendList hides its rows until its opening scroll to the end has finished. It undoes a scroll
 * made before then, unless the scroll came from an input it listens to, such as the wheel.
 */
function expectOpened(scroller: HTMLElement) {
  const row = scroller.querySelector("[data-timeline-row-id]");
  expect(row?.checkVisibility({ opacityProperty: true, visibilityProperty: true })).toBe(true);
}

const TASK_ID = ScheduledTaskId.make("task-1");
const AUTOMATION_PROMPT = "Triage the inbox\n\nLabel every new issue and close duplicates.";

it("opens Edit on the first destination prompt and only offers a conversation rewind", async () => {
  const props = baseProps();
  const runs = ["failed", "destination", "later"].map((id) => RunId.make(id));
  const entries = runs.map((runId) => message(runId, { runId, inputIntent: "turn_start" }, runId));
  const onConfirm = vi.fn();
  const capturedAt = DateTime.makeUnsafe(CREATED_AT);
  const projection = {
    checkpointScopes: [],
    checkpoints: [
      {
        id: CheckpointId.make("before-destination"),
        scopeId: CheckpointScopeId.make("root"),
        threadId: ThreadId.make("thread"),
        runId: null,
        nodeId: NodeId.make("destination"),
        parentCheckpointId: null,
        ordinalWithinScope: 1,
        appRunOrdinal: null,
        ref: CheckpointRef.make("refs/t3/baseline"),
        status: "ready" as const,
        files: [],
        capturedAt,
        conversationOnly: true as const,
      },
    ],
  };
  await using screen = await renderElement(
    <RegistryContext value={appAtomRegistry}>
      <MessagesTimeline
        {...props}
        timelineEntries={entries}
        supportsConversationRollback
        availableRevertTurnCounts={new Map(runs.map((id, index) => [id, index + 1]))}
        onRevertToTurnCount={(turnCount, messageId) =>
          openRevertConfirm(props.routeThreadKey, { turnCount, messageId })
        }
      />
      <RevertConfirmHost
        threadKey={props.routeThreadKey}
        environmentId={ENVIRONMENT_ID}
        projection={projection}
        worktreePath="/worktree"
        taskFolderPath={null}
        onConfirm={onConfirm}
      />
    </RegistryContext>,
  );
  const edits = screen.getByRole("button", { name: "Edit from here" });
  await expect.element(edits.nth(1)).toBeEnabled();
  await edits.first().click();
  await expect.element(page.getByRole("button", { name: "Revert files too" })).toBeDisabled();
  await page.getByRole("button", { name: "Revert and keep changes" }).click();
  expect(onConfirm).toHaveBeenCalledWith(1, MessageId.make("destination"), false);
});

describe("MessagesTimeline work rows", () => {
  it.each([
    { during: "at rest", streaming: false },
    { during: "during a smooth follow", streaming: true },
  ])(
    "stays at the end when a shorter question reveals an unmeasured earlier reply $during",
    async ({ streaming }) => {
      setup();
      const props = baseProps();
      const runId = RunId.make("active");
      const entries = [
        message("Run the checks.", {}, "earlier-prompt"),
        message("Previous result.\n\n".repeat(36), { role: "assistant" }, "earlier-reply"),
        message("Start another run.", { runId }, "prompt"),
        ...Array.from({ length: 12 }, (_, i) =>
          message(`Checking ${i}.`, { role: "assistant", runId }, `check-${i}`),
        ),
        work("question", {
          runId,
          label: "Input requested",
          itemType: "user_input_request",
          tone: "tool",
        }),
        message("Still working.", { role: "assistant", runId }, "last"),
      ];
      const timeline = (inset: number, timelineEntries = entries) => (
        <div style={{ height: 748, width: 900, display: "flex", flexDirection: "column" }}>
          <MessagesTimeline
            {...props}
            timelineEntries={timelineEntries}
            isWorking
            runningRunId={runId}
            awaitingUser="input"
            contentInsetEndAdjustment={inset}
          />
        </div>
      );
      await using screen = await render(timeline(500));
      const viewport = props.listRef.current!.getScrollableNode()!;
      const distance = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
      await vi.waitFor(() => {
        expect(screen.container.textContent).toContain("Still working.");
        expect(viewport.scrollTop).toBeGreaterThan(0);
        expect(distance()).toBeLessThanOrEqual(1);
      });
      let shown = entries;
      if (streaming) {
        using scrollTo = vi.spyOn(viewport, "scrollTo");
        shown = [
          ...entries,
          message("Next line.\n\n".repeat(3), { role: "assistant", runId }, "next"),
        ];
        await screen.rerender(timeline(500, shown));
        await vi.waitFor(
          () =>
            expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: "smooth" })),
          { interval: 1 },
        );
      }

      // Scroll events run before the frame's layout and end pin, so they also see positions that
      // never paint. A probe that resizes every frame reads after Legend's resize observers instead.
      const shortfalls: number[] = [];
      const probe = document.body.appendChild(document.createElement("div"));
      probe.style.cssText = "position: fixed; height: 1px;";
      probe.animate([{ width: "1px" }, { width: "1000px" }], { duration: 5_000 });
      const painted = new ResizeObserver(() => {
        if (viewport.textContent.includes("Previous result.")) shortfalls.push(distance());
      });
      onTestFinished(() => {
        painted.disconnect();
        probe.remove();
      });
      painted.observe(probe);

      await screen.rerender(timeline(275, shown));
      await vi.waitFor(() => {
        expect(shortfalls.length).toBeGreaterThan(2);
        expect(distance()).toBeLessThanOrEqual(1);
      });
      expect(Math.max(...shortfalls)).toBeLessThanOrEqual(1);
    },
  );

  it("settles an expanded group whose scrollHeight rounds 1px above its clientHeight", async () => {
    // Under 105% page zoom the rows' fractional height made Chromium report 313/312 for a
    // content-sized group (and 313/288 without the allowance). Pin that rounding here.
    const scrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, "scrollHeight")!;
    Object.defineProperty(Element.prototype, "scrollHeight", {
      configurable: true,
      get(this: Element) {
        const height = scrollHeight.get!.call(this) as number;
        return this.hasAttribute("data-tool-group-scroll") ? height + 1 : height;
      },
    });
    onTestFinished(() => {
      Object.defineProperty(Element.prototype, "scrollHeight", scrollHeight);
    });
    await using screen = await renderTimeline(
      Array.from({ length: 13 }, (_, index) =>
        work(`tool-${index}`, {
          tone: "tool",
          itemType: "dynamic_tool",
          label: `Tool ${index}`,
          toolLifecycleStatus: "completed",
        }),
      ),
    );
    await click(
      screen.container.querySelector<HTMLElement>('[data-timeline-row-kind="work-toggle"] button')!,
    );
    await vi.waitFor(() => {
      expect(
        screen.container.querySelector<HTMLElement>("[data-tool-group-scroll]")?.clientHeight,
      ).toBeGreaterThan(0);
    });
    expect(screen.text()).not.toContain("Maximum update depth exceeded");
  });

  it("keeps a tall HTML preview in place when its last accordion opens at the bottom", async () => {
    const props = baseProps();
    const html = injectHtmlRenderBootstrap(`<div style="height:1400px">Earlier preview content</div>
      <details><summary>More rows</summary><div style="height:900px">More rows</div></details>
      <script>addEventListener('message', e => { if(e.data === 'toggle') document.querySelector('details').open = !document.querySelector('details').open; }); parent.postMessage('listening', '*');</script>`);
    const src = URL.createObjectURL(new Blob([html], { type: "text/html" }));
    using _url = { [Symbol.dispose]: () => URL.revokeObjectURL(src) };
    // The frame loads on its own clock, and a toggle posted before its script runs is lost.
    const listening = new Promise<void>((resolve) => {
      const onMessage = (event: MessageEvent) => {
        if (event.data !== "listening") return;
        window.removeEventListener("message", onMessage);
        resolve();
      };
      window.addEventListener("message", onMessage);
    });
    function Preview() {
      const [height, setHeight] = useState(1437);
      return (
        <div style={{ height }}>
          <HtmlRenderDocument
            src={src}
            title="Tall preview"
            className="size-full"
            onContentHeight={setHeight}
          />
        </div>
      );
    }
    const container = document.createElement("div");
    container.style.cssText = "height:600px;width:900px;display:flex;flex-direction:column";
    await using screen = await render(
      <MessagesTimeline
        {...props}
        renderHtmlRender={() => <Preview />}
        timelineEntries={[
          {
            id: "preview",
            kind: "html-render",
            createdAt: CREATED_AT,
            runId: RunId.make("preview-run"),
            htmlRender: { attachmentId: "preview", title: "Tall preview", height: 1450 },
          },
          message("Done", { role: "assistant" }, "preview-done"),
        ]}
      />,
      { container },
    );
    const viewport = props.listRef.current!.getScrollableNode()!;
    const frame = screen.getByTitle("Tall preview").element() as HTMLIFrameElement;
    await vi.waitFor(() => {
      expect(frame.clientHeight).toBe(1437);
      expect(viewport.scrollTop).toBeGreaterThan(0);
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeLessThan(2);
    });
    await listening;
    const top = frame.getBoundingClientRect().top;
    frame.focus();
    frame.contentWindow!.postMessage("toggle", "*");
    await vi.waitFor(() => {
      expect(frame.clientHeight).toBe(2337);
      expect(frame.getBoundingClientRect().top).toBeCloseTo(top, 0);
    });
    frame.contentWindow!.postMessage("toggle", "*");
    await vi.waitFor(() => {
      expect(frame.clientHeight).toBe(1437);
      expect(frame.getBoundingClientRect().top).toBeCloseTo(top, 0);
    });
  });

  it("keeps the worked-for heading in place when expanded at the bottom", async () => {
    const props = baseProps();
    const runId = RunId.make("completed-run");
    const container = document.createElement("div");
    // Keep the heading on screen so Playwright does not scroll it before clicking.
    container.style.cssText =
      "height: min(600px, 100vh); width: 900px; display: flex; flex-direction: column;";
    await using screen = await render(
      <MessagesTimeline
        {...props}
        timelineEntries={[
          ...Array.from({ length: 12 }, (_, index) =>
            message(`Earlier context ${index}`, {}, `context-${index}`),
          ),
          message("Progress details\n\n".repeat(50), { role: "assistant", runId }, "progress"),
          // Two tools keep the long progress message folded.
          work("work-step", { runId, label: "Ran check", tone: "tool" }),
          work("work-test", { runId, label: "Ran tests", tone: "tool" }),
          message("Done", { role: "assistant", runId }, "final"),
        ]}
      />,
      { container },
    );
    const heading = screen.getByRole("button", { name: /^Worked for/ });
    // LegendList keeps rows click-through until its initial scroll settles on animation
    // frames, which the fake clock below would freeze.
    await expect.element(heading).toHaveStyle({ pointerEvents: "auto" });
    const viewport = props.listRef.current!.getScrollableNode()!;
    // Legend keeps rows transparent and unclickable until its initial scroll settles.
    await vi.waitFor(() => {
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeLessThan(2);
      expect(heading.element().checkVisibility({ opacityProperty: true })).toBe(true);
    });
    expect(viewport.scrollTop).toBeGreaterThan(0);
    const top = heading.element().getBoundingClientRect().top;
    const height = viewport.scrollHeight;
    using _timers = fakeTimers();
    await heading.click();
    await act(() => vi.advanceTimersByTime(1000));
    await vi.waitFor(() => {
      expect(viewport.scrollHeight).toBeGreaterThan(height + 500);
      expect(heading.element().getBoundingClientRect().top).toBeCloseTo(top, 0);
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeGreaterThan(
        500,
      );
    });
  });

  it("keeps following a streaming turn after a heading is expanded at the bottom", async () => {
    const props = { ...baseProps(), isWorking: true };
    const runId = RunId.make("live-run");
    const container = document.createElement("div");
    container.style.cssText =
      "height: min(600px, 100vh); width: 900px; display: flex; flex-direction: column;";
    const entries = [
      ...Array.from({ length: 12 }, (_, index) =>
        message(`Earlier context ${index}`, {}, `context-${index}`),
      ),
      message("Progress details\n\n".repeat(50), { role: "assistant", runId }, "progress"),
      // Two tools keep the long progress message folded.
      work("work-step", { runId, label: "Ran check", tone: "tool" }),
      work("work-test", { runId, label: "Ran tests", tone: "tool" }),
      message("Done", { role: "assistant", runId }, "final"),
    ];
    await using screen = await render(<MessagesTimeline {...props} timelineEntries={entries} />, {
      container,
    });
    const heading = screen.getByRole("button", { name: /^Worked for/ });
    await expect.element(heading).toHaveStyle({ pointerEvents: "auto" });
    const viewport = props.listRef.current!.getScrollableNode()!;
    const distanceFromEnd = () =>
      viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    await vi.waitFor(() => expect(distanceFromEnd()).toBeLessThan(2));
    await heading.click();
    await screen.rerender(
      <MessagesTimeline
        {...props}
        timelineEntries={[
          ...entries,
          message("Streamed reply\n\n".repeat(40), { role: "assistant", runId }, "streamed"),
        ]}
      />,
    );
    await vi.waitFor(() => expect(distanceFromEnd()).toBeLessThan(2));
  });

  it("keeps a turn the reader expanded open when the next run starts", async () => {
    const readRunId = RunId.make("read-run");
    const nextRunId = RunId.make("next-run");
    const settled = { startedAt: CREATED_AT, completedAt: CREATED_AT };
    const entries = [
      message("Check the services", { runId: readRunId }, "prompt"),
      message("Interim findings", { role: "assistant", runId: readRunId }, "interim"),
      work("work-step", { runId: readRunId, label: "Ran check", tone: "tool" }),
      work("work-test", { runId: readRunId, label: "Ran tests", tone: "tool" }),
      message("Done", { role: "assistant", runId: readRunId }, "final"),
    ];
    const props = {
      ...baseProps(),
      latestRun: { runId: readRunId, status: "completed" as const, ...settled },
    };
    await using screen = await renderElement(
      <MessagesTimeline {...props} timelineEntries={entries} />,
    );
    await click(screen.button(/^Worked for/));
    expect(screen.text()).toContain("Interim findings");

    await screen.rerender(
      <MessagesTimeline
        {...props}
        isWorking
        runningRunId={nextRunId}
        latestRun={{
          runId: nextRunId,
          status: "running",
          startedAt: CREATED_AT,
          completedAt: null,
        }}
        timelineEntries={[...entries, message("Follow-up", { runId: nextRunId }, "follow-up")]}
      />,
    );

    expect(screen.text()).toContain("Follow-up");
    expect(screen.text()).toContain("Interim findings");
  });

  it("lines compaction notices up with tool calls and keeps the failure text selectable", async () => {
    const compaction = (id: string, item: Record<string, unknown>) =>
      work(id, {
        label: String(item.label),
        runId: `run-${id}`,
        sourceActivityKind: "context-compaction",
        structuredPayload: { type: "compaction", ...item },
      });
    await using _screen = await render(
      <MessagesTimeline
        {...baseProps()}
        timelineEntries={[
          work("tool", { label: "Read file", itemType: "dynamic_tool_call" }),
          compaction("done", {
            label: "Context compacted 45.6K → 12.5K tokens",
            status: "completed",
            beforeTokenCount: 45_600,
            afterTokenCount: 12_500,
          }),
          compaction("failed", {
            label: "Context compaction failed",
            status: "failed",
            summary: "The provider rejected the request.",
          }),
        ]}
      />,
    );
    await vi.waitFor(() => expect(document.querySelector('[role="separator"]')).not.toBeNull());
    const [done, failed] = [...document.querySelectorAll('[role="separator"]')];
    expect(done!.textContent).toContain("Context compacted (45.6K");
    expect(failed!.getAttribute("aria-label")).toBe(
      "Context compaction failed: The provider rejected the request.",
    );
    const reason = [...failed!.querySelectorAll("span")].find(
      (span) => span.textContent === "The provider rejected the request.",
    )!;
    expect(getComputedStyle(reason).userSelect).toBe("text");
    expect(done!.querySelector("svg")!.getBoundingClientRect().left).toBe(
      failed!.querySelector("svg")!.getBoundingClientRect().left,
    );
    const tool = [...document.querySelectorAll('[class*="timeline-row"]')].find((row) =>
      row.textContent?.includes("Read file"),
    )!;
    expect(done!.querySelector('[class*="timeline-row"]')!.getBoundingClientRect().left).toBe(
      tool.getBoundingClientRect().left,
    );
  });

  it("pins the live end immediately when the timeline narrows or shrinks during a turn", async () => {
    const props = { ...baseProps(), isWorking: true };
    const runId = RunId.make("live-run");
    const container = document.createElement("div");
    container.style.cssText =
      "height: min(600px, 100vh); width: 900px; display: flex; flex-direction: column;";
    const wrappedParagraph =
      "Narrowing the chat column during an active turn rewraps every mounted paragraph onto more lines and pushes the latest output below the viewport unless end pinning snaps instead of smooth scrolling. ".repeat(
        8,
      );
    const reply = (id: string) =>
      message(`${wrappedParagraph}\n\n${wrappedParagraph}`, { role: "assistant", runId }, id);
    const entries = [
      ...Array.from({ length: 6 }, (_, index) =>
        message(`Earlier context ${index}: ${wrappedParagraph}`, {}, `context-${index}`),
      ),
      reply("progress"),
    ];
    // The app shell subscribes to the shared resize observer before any list mounts, so it is
    // notified before Legend measures the resized viewport and rewrapped rows.
    const shell = document.body.appendChild(document.createElement("div"));
    onTestFinished(() => shell.remove());
    onTestFinished(observeResize(shell, () => {}));
    await using screen = await render(<MessagesTimeline {...props} timelineEntries={entries} />, {
      container,
    });
    const viewport = props.listRef.current!.getScrollableNode()!;
    const distanceFromEnd = () =>
      viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    await vi.waitFor(() => expect(distanceFromEnd()).toBeLessThan(2));
    using scrollTo = vi.spyOn(viewport, "scrollTo");
    const pinnedEnd = (behavior: ScrollBehavior) =>
      vi.waitFor(() => {
        expect(scrollTo).toHaveBeenLastCalledWith(expect.objectContaining({ behavior }));
        expect(distanceFromEnd()).toBeLessThan(2);
      });

    // Read after Legend's resize observers and their microtasks, before the frame paints.
    const distanceAfterResize = (change: () => void) =>
      new Promise<number>((resolve) => {
        const observer = new ResizeObserver(() => {
          observer.disconnect();
          resolve(distanceFromEnd());
        });
        observer.observe(viewport);
        change();
      });

    // Start a smooth streaming pin, then narrow the viewport while it is running.
    await screen.rerender(
      <MessagesTimeline {...props} timelineEntries={[...entries, reply("first")]} />,
    );
    await vi.waitFor(() =>
      expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: "smooth" })),
    );
    expect(
      await distanceAfterResize(() => {
        container.style.width = "380px";
      }),
    ).toBeLessThan(2);
    await pinnedEnd("instant");

    // Normal streaming growth with a steady viewport still scrolls smoothly.
    await screen.rerender(
      <MessagesTimeline
        {...props}
        timelineEntries={[...entries, reply("first"), reply("second")]}
      />,
    );
    await pinnedEnd("smooth");

    // Shrinking height (terminal drawer) pins immediately, including concurrent row growth
    // and while scrollToOffset temporarily clears Legend's isFollowingEnd.
    const newestRow = viewport.querySelectorAll<HTMLElement>("[data-timeline-row-id]");
    const lastRow = newestRow[newestRow.length - 1]!;
    expect(
      await distanceAfterResize(() => {
        lastRow.style.paddingBottom = "180px";
        container.style.height = "300px";
      }),
    ).toBeLessThan(2);
    expect(
      await distanceAfterResize(() => {
        void props.listRef.current!.scrollToOffset({
          offset: viewport.scrollHeight - viewport.clientHeight,
          animated: false,
        });
        expect(props.listRef.current!.getState().isFollowingEnd).toBe(false);
        container.style.width = "320px";
      }),
    ).toBeLessThan(2);

    // A reader scrolled up in history is never pulled back to the end on resize.
    viewport.scrollTop = 0;
    await vi.waitFor(() => expect(props.listRef.current!.getState().isFollowingEnd).toBe(false));
    scrollTo.mockClear();
    expect(
      await distanceAfterResize(() => {
        container.style.width = "640px";
      }),
    ).toBeGreaterThan(500);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it.each(["delegated", "legacy", "missing"] as const)(
    "uses the reported task for %s completion notifications",
    async (source) => {
      setup();
      const now = DateTime.makeUnsafe(CREATED_AT);
      const childThreadId = ThreadId.make("shared-child");
      const task = (
        id: string,
        status: OrchestrationV2Subagent["status"],
        result: string,
      ): OrchestrationV2Subagent => ({
        id: NodeId.make(id),
        threadId: ThreadId.make("thread-1"),
        runId: null,
        parentNodeId: NodeId.make("parent-root"),
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Simplify delivery",
        title: "Simplify delivery",
        model: null,
        status,
        result,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      });
      const tasks = [
        task("original", "interrupted", "Old interrupted progress"),
        task("continued", "completed", "Final implementation report"),
        task(
          "follow-up",
          "completed",
          "## Follow-up\n**Result:** `#` starts a comment in <Config>",
        ),
      ];
      using _threadAtom = vi.spyOn(environmentThreadDetails, "threadAtom").mockReturnValue(
        Atom.make({
          projection: { subagents: tasks, turnItems: [], visibleTurnItems: [] },
        }) as never,
      );
      const onOpenThread = vi.fn();
      await using screen = await renderTimeline(
        (source === "delegated" ? ["continued", "follow-up"] : [source]).map((id) =>
          work(`notification-${id}`, {
            label: "Notification fallback",
            tone: "info",
            itemType: "notification",
            projectedItem: v2Item("notification", {
              id: `notification-${id}`,
              source:
                source === "legacy"
                  ? { kind: "subagent", childThreadId }
                  : { kind: "delegated_task", childThreadId, taskIds: [NodeId.make(id)] },
              outcome: "completed",
              summary: "Notification fallback",
            }),
          }),
        ),
        { onOpenThread },
      );
      if (source === "delegated") {
        expect(screen.text()).toContain("Final implementation report");
        expect(screen.text()).toContain("Follow-up Result: # starts a comment in <Config>");
        expect(screen.text()).not.toContain("Old interrupted progress");
        await click(screen.buttons("Open Simplify delivery")[0]!);
        // A subagent's card says how it was clicked, so it opens beside the thread or in its place.
        expect(onOpenThread).toHaveBeenCalledWith(childThreadId, undefined, "primary");
      } else if (source === "legacy") {
        expect(screen.text()).toContain("Old interrupted progress");
      } else {
        expect(screen.text()).toContain("Notification fallback");
        expect(screen.text()).not.toContain("Old interrupted progress");
      }
    },
  );

  it("keeps a subagent group's disclosure per thread when a fork shares its rows", async () => {
    setup();
    using _threadAtom = vi
      .spyOn(environmentThreadDetails, "threadAtom")
      .mockReturnValue(Atom.make({ projection: { subagents: [] } }) as never);
    const entries = ["child-a", "child-b"].map((id): Entry => ({
      id,
      kind: "event",
      createdAt: CREATED_AT,
      projectedItem: v2Item("subagent", {
        id,
        status: "running",
        subagentId: id,
        origin: "app_owned",
        driver: "codex",
        providerInstanceId: "codex",
        childThreadId: `${id}-thread`,
        prompt: `Inspect ${id}`,
        result: null,
      }),
    }));
    const props = baseProps();
    const parent = props.routeThreadKey;
    const timeline = (routeThreadKey: string) => (
      <MessagesTimeline {...props} routeThreadKey={routeThreadKey} timelineEntries={entries} />
    );
    await using screen = await renderElement(timeline(parent));
    const group = screen.getByRole("button", { name: "2 subagents" });
    await group.click();
    await expect.element(group).toHaveAttribute("aria-expanded", "true");

    await screen.rerender(timeline(`${parent}-fork`));
    await expect.element(group).toHaveAttribute("aria-expanded", "false");

    await screen.rerender(timeline(parent));
    await expect.element(group).toHaveAttribute("aria-expanded", "true");
  });

  it("resolves a remote subagent tooltip against its child environment and drops the remote driver label when disconnected", async () => {
    const now = DateTime.makeUnsafe(CREATED_AT);
    const parentThreadId = ThreadId.make("thread-1");
    const remoteEnvId = EnvironmentId.make("environment-remote");
    const offlineEnvId = EnvironmentId.make("environment-offline");
    const remoteThreadId = ThreadId.make("remote-child");
    const parentProjectId = ProjectId.make("project-parent");
    const remoteProjectId = ProjectId.make("project-remote");
    const instanceId = ProviderInstanceId.make("codex-work");
    const provider = (
      id: ProviderInstanceId,
      driver: ProviderDriverKind,
      displayName: string,
      modelName: string,
    ): ServerProvider => ({
      instanceId: id,
      driver,
      displayName,
      status: "ready",
      enabled: true,
      installed: true,
      version: null,
      auth: { status: "authenticated" },
      checkedAt: CREATED_AT,
      models: [{ slug: "gpt-5.4", name: modelName, isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
    });

    const providersByEnv = new Map<EnvironmentId, Atom.Atom<ReadonlyArray<ServerProvider>>>([
      [
        ENVIRONMENT_ID,
        Atom.make([
          provider(
            instanceId,
            ProviderDriverKind.make("claudeAgent"),
            "Parent Stub",
            "Wrong Model",
          ),
        ]),
      ],
      [
        remoteEnvId,
        Atom.make([
          provider(
            ProviderInstanceId.make("codex"),
            ProviderDriverKind.make("codex"),
            "Codex",
            "GPT-5.4",
          ),
          provider(instanceId, ProviderDriverKind.make("codex"), "Work Codex", "GPT-5.4"),
        ]),
      ],
    ]);
    const missing = Atom.make(null);
    using _providers = vi
      .spyOn(serverEnvironment, "providersValueAtom")
      .mockImplementation((envId) => (providersByEnv.get(envId) ?? missing) as never);

    const shells = new Map([
      [
        `${ENVIRONMENT_ID}:${parentThreadId}`,
        Atom.make({
          source: {
            id: parentThreadId,
            projectId: parentProjectId,
            title: "Parent thread",
            branch: "main",
            worktreePath: "/workspace/parent",
          },
        }),
      ],
      [
        `${remoteEnvId}:${remoteThreadId}`,
        Atom.make({
          source: {
            id: remoteThreadId,
            projectId: remoteProjectId,
            title: "Verified remote checkout",
            branch: "feat/remote-branch",
            worktreePath: "/workspace/remote-wt",
          },
        }),
      ],
    ]);
    using _threadShell = vi
      .spyOn(environmentThreadShells, "threadShellAtom")
      .mockImplementation(
        (ref) => (shells.get(`${ref.environmentId}:${ref.threadId}`) ?? missing) as never,
      );

    const remoteProject = Atom.make({
      id: remoteProjectId,
      title: "Remote Repo",
      workspaceRoot: "/workspace/remote",
    });
    using _project = vi
      .spyOn(environmentProjects, "projectAtom")
      .mockImplementation(
        (ref) =>
          (ref.environmentId === remoteEnvId && ref.projectId === remoteProjectId
            ? remoteProject
            : missing) as never,
      );

    const makeSubagent = (
      id: string,
      remoteChild: { environmentId: EnvironmentId; threadId: ThreadId; label: string },
    ): OrchestrationV2Subagent => ({
      id: NodeId.make(id),
      threadId: parentThreadId,
      runId: null,
      parentNodeId: NodeId.make("parent-root"),
      origin: "app_owned",
      createdBy: "agent",
      driver: ProviderDriverKind.make("remote"),
      providerInstanceId: instanceId,
      providerThreadId: null,
      childThreadId: null,
      nativeTaskRef: null,
      prompt: "Audit remote checkout",
      title: "Initial prompt title",
      model: "gpt-5.4",
      status: "completed",
      result: "Checked remote files",
      startedAt: now,
      completedAt: now,
      updatedAt: now,
      remoteChild,
    });
    using _threadAtom = vi.spyOn(environmentThreadDetails, "threadAtom").mockReturnValue(
      Atom.make({
        projection: {
          subagents: [
            makeSubagent("remote-connected", {
              environmentId: remoteEnvId,
              threadId: remoteThreadId,
              label: "Remote host",
            }),
            {
              ...makeSubagent("remote-offline", {
                environmentId: offlineEnvId,
                threadId: ThreadId.make("offline-child"),
                label: "Offline host",
              }),
              executedModel: "gpt-5.4-mini",
              executedEffort: { id: "reasoningEffort", value: "high" },
            },
          ],
        },
      }) as never,
    );
    const makeItem = (subagentId: string, title: string) =>
      ({
        id: TurnItemId.make(subagentId),
        threadId: parentThreadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 0,
        status: "completed",
        title,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
        type: "subagent",
        subagentId: NodeId.make(subagentId),
        origin: "app_owned",
        driver: ProviderDriverKind.make("remote"),
        providerInstanceId: instanceId,
        childThreadId: null,
        prompt: "Audit remote checkout",
        result: "Checked remote files",
      }) as const;

    const rtlTitle = "Codex يراجع الملفات في مساحة العمل البعيدة";
    await using screen = await render(
      <div>
        <V2LifecycleRow
          environmentId={ENVIRONMENT_ID}
          item={makeItem("remote-connected", "Initial prompt title")}
          runs={[]}
          onOpenThread={() => {}}
        />
        <V2LifecycleRow
          environmentId={ENVIRONMENT_ID}
          item={makeItem("remote-offline", rtlTitle)}
          runs={[]}
          onOpenThread={() => {}}
        />
      </div>,
    );

    const openPopup = () =>
      document.querySelector<HTMLElement>('[data-slot="tooltip-popup"]:not([data-ending-style])');
    const rows = [
      ...screen.container.querySelectorAll<HTMLElement>('[data-v2-item-type="subagent"]'),
    ];
    expect(rows).toHaveLength(2);
    await userEvent.hover(rows[0]!);
    await vi.waitFor(() => {
      const text = openPopup()?.textContent ?? "";
      expect(text).toContain("Verified remote checkout");
      expect(text).toContain("GPT-5.4 · Work Codex");
      expect(text).toContain("Remote Repo");
      expect(text).toContain("feat/remote-branch");
      expect(text).not.toContain("Wrong Model");
    });

    await userEvent.hover(rows[1]!);
    await vi.waitFor(() => {
      const popup = openPopup();
      const text = popup?.textContent ?? "";
      expect(text).toContain(rtlTitle);
      expect(text).toContain("GPT-5.4-Mini · high");
      expect(text).not.toContain("Wrong Model");
      const iconSlot = popup?.querySelector(".grid > div")?.firstElementChild;
      expect(iconSlot?.matches("svg.lucide-bot")).toBe(true);
      const title = rows[1]?.querySelector<HTMLElement>(".truncate[dir]");
      expect(title?.textContent).toBe(rtlTitle);
      expect(title).toHaveAttribute("dir", "rtl");
      expect(iconSlot?.textContent).toBe("");
    });
  });

  it("keeps expanded tool output outside the row's toggle button", async () => {
    setup();
    await using screen = await renderTimeline([
      work("tool-command", {
        label: "Ran command",
        tone: "tool",
        itemType: "command_execution",
        command: "npm test",
        detail: "TOOL_OUTPUT_MARKER",
      }),
    ]);
    const toggle = screen.button(/npm test/);
    await click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const output = [...document.querySelectorAll("pre")].find((pre) =>
      pre.textContent?.includes("TOOL_OUTPUT_MARKER"),
    );
    expect(output).toBeDefined();
    expect(output!.closest('[role="button"]')).toBeNull();
    expect(document.getElementById(toggle.getAttribute("aria-controls") ?? "")).toContain(output);
  });

  it("opens a web search result in the thread's Browser when links open in T3 Code", async () => {
    setup();
    previewAccess.granted = true;
    __setClientSettingsForTests({ ...DEFAULT_CLIENT_SETTINGS, browserLinkTarget: "app" });
    onTestFinished(() => {
      previewAccess.granted = false;
      __setClientSettingsForTests(DEFAULT_CLIENT_SETTINGS);
    });
    await using screen = await renderTimeline([
      work("web-search", {
        label: "https://example.com/",
        tone: "tool",
        itemType: "web_search",
        projectedItem: v2Item("web_search", {
          id: "web-search",
          patterns: ["https://example.com/"],
          results: [{ url: "https://example.com/", title: "Example Domain" }],
        }),
      }),
    ]);
    await click(screen.button("Web search"));
    const link = [...screen.container.querySelectorAll("a")].find(
      (anchor) => anchor.textContent === "Example Domain",
    );
    expect(link).toBeDefined();
    // A _blank click the app leaves to the browser goes to Electron's popup handler, which
    // sends it to the system browser.
    let followedNatively = true;
    await act(async () => {
      followedNatively = link!.dispatchEvent(
        new MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }),
      );
    });
    expect(followedNatively).toBe(false);
  });
  it("names the file of an open edit row once, wrapped instead of cut off", async () => {
    setup();
    const fileName = `src/${"long-folder-name/".repeat(20)}app.ts`;
    const edit = (id: string, path: string) => {
      const structuredPayload = { type: "file_change", fileName: path } as never;
      return work(id, {
        label: "Edited file",
        tone: "tool",
        itemType: "file_change",
        changedFiles: [path],
        projectedItem: v2Item("file_change", { id, fileName: path, additions: 2, deletions: 1 }),
        structuredPayload,
      });
    };
    await using screen = await renderTimeline([edit("edit-1", fileName), edit("edit-2", "b.ts")]);
    await click(screen.button("Changed 2 files"));
    const toggle = await vi.waitFor(() => screen.button(fileName));
    await click(toggle);
    const row = toggle.closest("[data-work-entry-id]")!;
    await vi.waitFor(() => expect(row.textContent).toContain("+2"));
    expect(row.textContent!.split("app.ts")).toHaveLength(2);
    const label = [...row.querySelectorAll("span")].find((span) => span.textContent === fileName)!;
    expect(label.scrollWidth).toBeLessThanOrEqual(label.clientWidth);
    expect(label.clientHeight).toBeGreaterThan(30);
  });

  it("keeps a standalone tool row expanded across thread switches", async () => {
    setup();
    const props = baseProps();
    const entries = [
      work("standalone-tool", {
        label: "Ran command",
        tone: "tool",
        itemType: "command_execution",
        command: "npm test",
        detail: "STANDALONE_TOOL_DETAIL",
      }),
    ];
    await using screen = await renderElement(
      <MessagesTimeline {...props} timelineEntries={entries} />,
    );
    const toggle = screen.getByRole("button", { name: /npm test/ });
    await toggle.click();
    await screen.rerender(
      <MessagesTimeline
        {...props}
        routeThreadKey={`${props.routeThreadKey}-other`}
        timelineEntries={[message("Other thread")]}
      />,
    );
    await screen.rerender(<MessagesTimeline {...props} timelineEntries={entries} />);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "true");
  });

  it("shows empty answers to a question in the row and its details", async () => {
    setup();
    await using screen = await renderTimeline(
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [
          v2Item("user_input_request", {
            updatedAt: DateTime.makeUnsafe(CREATED_AT),
            requestId: "question",
            questions: [
              {
                id: "target",
                header: "Target",
                question: "Which target?",
                options: [{ label: "Submit empty value", description: "", value: "" }],
              },
              {
                id: "extras",
                header: "Extras",
                question: "Which extras?",
                options: [],
                multiSelect: true,
              },
            ],
            questionAnswer: {
              requestId: "question",
              answers: { target: "", extras: [] },
              attachmentsByQuestionId: {},
              questionTextById: { target: "Which target?", extras: "Which extras?" },
            },
          }),
        ],
        optimisticMessages: [],
      }),
    );
    const row = screen.button(/Which target\?/);
    expect(row.textContent).toContain("Submit empty value · None selected");
    await click(row);
    await vi.waitFor(() => expect(screen.text()).toContain("Which extras?None selected"));
  });

  it("names the thread whose agent answered a question or stopped the run, and opens it", async () => {
    setup();
    const onOpenThread = vi.fn();
    const updatedAt = DateTime.makeUnsafe(CREATED_AT);
    const answeredBy = { threadId: ThreadId.make("thread-answerer"), title: "Release lead" };
    const stoppedBy = {
      environmentId: EnvironmentId.make("environment-linked"),
      threadId: ThreadId.make("thread-stopper"),
      title: "Night watch",
    };
    await using screen = await renderTimeline(
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [
          v2Item("user_input_request", {
            updatedAt,
            requestId: "question",
            questions: [{ id: "target", header: "Target", question: "Which target?", options: [] }],
            questionAnswer: {
              requestId: "question",
              answers: { target: "staging" },
              attachmentsByQuestionId: {},
              questionTextById: { target: "Which target?" },
            },
            answeredBy,
          }),
          v2Item("run_interrupt_request", { updatedAt, ordinal: 1, stoppedBy }),
          v2Item("run_interrupt_result", { updatedAt, ordinal: 2, message: null }),
        ],
        optimisticMessages: [],
      }),
      { onOpenThread },
    );
    await click(screen.button("Open thread Release lead"));
    expect(onOpenThread).toHaveBeenLastCalledWith(answeredBy.threadId, ENVIRONMENT_ID);
    expect(screen.button(/Which target\?/).getAttribute("aria-expanded")).toBe("false");
    await click(screen.button("Open thread Night watch"));
    expect(onOpenThread).toHaveBeenLastCalledWith(stoppedBy.threadId, stoppedBy.environmentId);
  });

  it("wraps fetched file reads and highlights more lines as they scroll into view", async () => {
    setup();
    const path = "/repo/src/a/long/path/to/worker.ts";
    const firstLine = `    const workerName = "${"background worker ".repeat(6)}";`;
    const lines = [
      firstLine,
      "/* A multiline comment",
      ...Array.from({ length: 36 }, () => "    continue;"),
      "*/",
      "    continue;",
    ];
    const fields = {
      id: "read-source",
      runId: null,
      toolName: "read",
      input: { path },
      updatedAt: DateTime.makeUnsafe(CREATED_AT),
    };
    const fetched = v2Item("dynamic_tool", {
      ...fields,
      output: [
        {
          type: "text",
          text: [
            `Read file ${path}, lines 2115-2154`,
            ...lines.map((text, index) => `${2115 + index}: ${text}`),
          ].join("\n"),
        },
      ],
    }) as { item: unknown };
    environmentQuery.error = null;
    environmentQuery.data = { item: fetched.item };
    await using screen = await renderTimeline(
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [v2Item("dynamic_tool", { ...fields, outputOmitted: true })],
        optimisticMessages: [],
      }),
      { workspaceRoot: "/repo" },
    );
    screen.container.style.width = "390px";
    const toggle = screen.button(/^Read .*worker\.ts/);
    await click(toggle);
    const output = await vi.waitFor(() => {
      const region = screen.container.querySelector<HTMLElement>('[aria-label="File contents"]');
      expect(region).not.toBeNull();
      return region!;
    });
    const codeLines = Array.from(output.querySelectorAll("code"));
    const [first, second] = codeLines;
    const last = codeLines.at(-1)!;
    expect(first?.textContent).toBe(firstLine);
    expect(first!.getBoundingClientRect().height).toBeGreaterThan(
      second!.getBoundingClientRect().height,
    );
    expect(output.scrollWidth).toBe(output.clientWidth);
    expect(output.scrollHeight).toBeGreaterThan(output.clientHeight);
    expect(screen.text()).toContain("L2115-2154");
    expect(screen.text()).not.toContain("Read file ");

    await userEvent.hover(page.getByText("worker.ts", { exact: true }));
    await vi.waitFor(() => {
      const viewport = document.querySelector('[data-slot="tooltip-viewport"]');
      expect(viewport?.textContent).toBe(path);
      expect(viewport?.querySelectorAll(":scope > span > span")).toHaveLength(
        path.split("/").length,
      );
    });

    // The highlighter loads on demand, which takes over a second on a busy machine.
    await vi.waitFor(() => expect(first?.querySelector("span")?.style.color).toBeTruthy(), {
      timeout: 10_000,
    });
    expect(last.querySelector("span")).toBeNull();
    await act(async () => {
      output.scrollTop = output.scrollHeight;
    });
    await vi.waitFor(() => expect(last.querySelector("span")?.style.color).toBeTruthy(), {
      timeout: 10_000,
    });
    expect(codeLines[37]?.querySelector("span")?.style.color).toBe(
      second?.querySelector("span")?.style.color,
    );
    expect(last.textContent).toBe(lines.at(-1));

    await click(output);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    await click(toggle);
    expect(screen.container.contains(output)).toBe(false);
  });

  it("shows the absolute path once in an expanded missing-file error", async () => {
    setup();
    const relativePath = "opencode/missing.txt";
    const path = `/worktrees/feature/${relativePath}`;
    const fields = {
      id: "read-missing",
      runId: null,
      status: "failed",
      toolName: "read",
      input: { path: relativePath },
      updatedAt: DateTime.makeUnsafe(CREATED_AT),
    };
    const fetched = v2Item("dynamic_tool", {
      ...fields,
      output: [{ type: "text", text: `File not found: ${relativePath}` }],
    }) as { item: unknown };
    environmentQuery.error = null;
    environmentQuery.data = { item: fetched.item };
    await using screen = await renderTimeline(
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [v2Item("dynamic_tool", { ...fields, outputOmitted: true })],
        optimisticMessages: [],
      }),
      { workspaceRoot: "/repo", markdownCwd: "/worktrees/feature" },
    );
    const toggle = screen.button(/^Read .*missing\.txt/);
    await click(toggle);
    const details = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
    await vi.waitFor(() => {
      expect(details?.textContent).toBe(`File not found: ${path}`);
    });
  });

  it.each([
    {
      provider: "Cursor SDK",
      path: "/repo/config.json",
      content: '{\n\n  "enabled": true\n}',
      output: { content: '{\n\n  "enabled": true\n}', totalLines: 4, fileSize: 22 },
    },
    {
      provider: "Grok ACP",
      path: "/repo/README.md",
      content: "# todo_list",
      // From the archived Grok 1.0.41 todo_list recording, with the workspace path resolved.
      output: {
        type: "ReadFile",
        FileContent: {
          content: "1→# todo_list\n",
          content_concise: "1→# todo_list\n",
          absolute_path: "/repo/README.md",
          offset: null,
          raw_output: "# todo_list\n",
          total_lines: 2,
        },
      },
    },
  ])(
    "opens a whole-file $provider read without a gutter or range",
    async ({ path, content, output }) => {
      setup();
      await using screen = await renderTimeline(
        deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: [
            v2Item("dynamic_tool", {
              id: "read-config",
              runId: null,
              toolName: "Read",
              input: { path },
              output,
              updatedAt: DateTime.makeUnsafe(CREATED_AT),
            }),
          ],
          optimisticMessages: [],
        }),
        { workspaceRoot: "/repo" },
      );
      const toggle = screen.button(/^Read /);
      await click(toggle);
      const details = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
      const region = details?.querySelector('[aria-label="File contents"]');
      const lines = Array.from(region?.querySelectorAll("code") ?? []);
      expect(lines.map((line) => line.textContent)).toEqual(content.split("\n"));
      for (const line of lines) {
        expect(line.getBoundingClientRect().height).toBeGreaterThan(0);
      }
      expect(region?.querySelector('[aria-hidden="true"]')).toBeNull();
      expect(details?.textContent).not.toMatch(/L\d+-\d+/);
      // Copy takes the selection's text, which must keep the file's blank lines.
      const selection = document.getSelection()!;
      selection.selectAllChildren(region!);
      expect(selection.toString()).toBe(content);
      selection.removeAllRanges();
    },
  );

  it("does not keep showing the full provider retry delay while the wait runs down", async () => {
    setup();
    using _timers = fakeTimers();
    vi.setSystemTime(CREATED_AT);
    const at = DateTime.makeUnsafe(CREATED_AT);
    await using screen = await renderTimeline(
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [
          v2Item("error", {
            runId: null,
            status: "running",
            startedAt: at,
            updatedAt: at,
            failure: {
              class: "transport_error",
              message: "Provider unreachable.",
              code: null,
              retryable: true,
            },
            retry: { attempt: 6, maxAttempts: 10, retryDelayMs: 30_000 },
          }),
        ],
        optimisticMessages: [],
      }),
    );
    await click(screen.button(/Retrying provider/));
    await act(() => vi.advanceTimersByTimeAsync(100));
    await click(screen.buttons(/Retrying provider/).at(-1)!);
    expect(screen.text()).toContain("Provider unreachable.");

    await act(() => vi.advanceTimersByTimeAsync(20_000));

    expect(screen.text()).toContain("Provider unreachable.");
    expect(screen.text()).not.toContain("Retrying in 30s");
  });

  it("offers no empty details for a file search whose label already shows its pattern", async () => {
    setup();
    const searchRow = (fields: Record<string, unknown>) => {
      const projectedItem = v2Item("file_search", {
        updatedAt: DateTime.makeUnsafe(CREATED_AT),
        ...fields,
      });
      const [derived] = deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [projectedItem],
        optimisticMessages: [],
      });
      if (derived?.kind !== "work") throw new Error("Expected a work-log entry");
      const { label, detail, tone, itemType, toolTitle, toolLifecycleStatus } = derived.entry;
      return [
        work("search", {
          label,
          detail,
          tone,
          itemType,
          toolTitle,
          toolLifecycleStatus,
          projectedItem,
        }),
      ];
    };
    // ACP searches put the pattern in the title, so with no results there is nothing to expand.
    for (const [label, fields] of [
      ["Searched FIXME", { title: "Searched FIXME", pattern: "FIXME" }],
      ["Searched TODO", { status: "interrupted", title: "Searched TODO", pattern: "TODO" }],
    ] as const) {
      await using screen = await renderTimeline(searchRow(fields));
      await vi.waitFor(() => expect(screen.text()).toContain(label));
      const toggles = screen
        .buttons(new RegExp(label))
        .filter((button) => button.hasAttribute("aria-expanded"));
      expect(toggles, label).toHaveLength(0);
    }

    await using screen = await renderTimeline(
      searchRow({
        title: "Searched needle",
        pattern: "needle",
        results: [{ fileName: "src/a.ts", line: 3, preview: "const needle = 1;" }],
      }),
    );
    await click(screen.button(/Searched needle/));
    await vi.waitFor(() => expect(screen.text()).toContain("const needle = 1;"));
  });
});

describe("MessagesTimeline messages", () => {
  it("shows the empty-response fallback when a whitespace-only reply finishes streaming", async () => {
    const props = baseProps();
    const timeline = (streaming: boolean) => (
      <MessagesTimeline
        {...props}
        timelineEntries={[message("\n", { role: "assistant", streaming })]}
      />
    );
    await using screen = await renderElement(timeline(true));
    expect(screen.text()).not.toContain("(empty response)");
    await screen.rerender(timeline(false));
    await expect.element(screen.getByText("(empty response)", { exact: true })).toBeVisible();
  });

  it("shows the sync status without moving the chat, and over an empty thread too", async () => {
    setup();
    const props = baseProps();
    const entries = [
      message("Question", {}, "user"),
      message("Answer", { role: "assistant" }, "a"),
    ];
    const timeline = (
      phase: "syncing" | "failed" | null,
      timelineEntries: TimelineProps["timelineEntries"],
      hideEmptyPlaceholder = false,
    ) => (
      <MessagesTimeline
        {...props}
        timelineEntries={timelineEntries}
        contentInsetEndAdjustment={120}
        hideEmptyPlaceholder={hideEmptyPlaceholder}
        footerStatus={
          phase === null ? null : (
            <ThreadSyncStatus
              phase={phase}
              error={phase === "failed" ? "Database unreadable" : null}
            />
          )
        }
      />
    );
    await using screen = await renderElement(timeline(null, entries));
    await expect.element(screen.getByText("Answer")).toBeVisible();
    const answerTop = () => screen.getByText("Answer").element().getBoundingClientRect().top;
    const scrollHeight = () => props.listRef.current!.getScrollableNode()!.scrollHeight;
    const before = { top: answerTop(), height: scrollHeight() };

    await screen.rerender(timeline("syncing", entries));
    const status = () => screen.container.querySelector("[data-composer-sync-status]");
    await vi.waitFor(() => expect(status()).not.toBeNull());
    expect({ top: answerTop(), height: scrollHeight() }).toEqual(before);

    await screen.rerender(timeline("syncing", []));
    await expect.element(screen.getByText("No messages yet")).toBeVisible();
    expect(status()).not.toBeNull();
    await screen.rerender(timeline("syncing", [], true));
    await vi.waitFor(() => expect(screen.text()).not.toContain("No messages yet"));
    expect(status()).not.toBeNull();

    await screen.rerender(timeline("failed", [], true));
    await expect.element(screen.getByRole("alert").getByText("Database unreadable")).toBeVisible();
  });

  it("settles when equally long messages have very different rendered heights", async () => {
    const props = baseProps();
    const tall = message("a\n\n".repeat(6000), { role: "assistant" }, "tall");
    const earlier = Array.from({ length: 80 }, (_, index) =>
      message(
        `<details><summary>Reply ${index}</summary>${"compact ".repeat(2250)}</details>`,
        { role: "assistant" },
        `earlier-${index}`,
      ),
    );
    const list = message("- item\n".repeat(200), { role: "assistant" }, "list");
    const replies = Array.from({ length: 580 }, (_, index) =>
      message(`Done ${index}.`, { role: "assistant" }, `reply-${index}`),
    );
    let nestedCommits = 0;
    let maxNestedCommits = 0;
    const onRender = (_id: string, phase: string) => {
      nestedCommits = phase === "nested-update" ? nestedCommits + 1 : 0;
      maxNestedCommits = Math.max(maxNestedCommits, nestedCommits);
    };
    const timeline = (entries: Entry[]) => (
      <Profiler id="timeline" onRender={onRender}>
        <MessagesTimeline {...props} timelineEntries={entries} />
      </Profiler>
    );
    await using screen = await renderElement(timeline([list, tall]));
    (screen.container as HTMLElement).style.height = "2560px";
    await vi.waitFor(() =>
      expect(props.listRef.current?.getState().sizeAtIndex(1)).toBeGreaterThan(100_000),
    );
    const viewport = props.listRef.current!.getScrollableNode()!;
    await act(() => {
      viewport.scrollTop = 0;
      viewport.dispatchEvent(new Event("scroll"));
    });
    await vi.waitFor(() =>
      expect(props.listRef.current!.getState().sizeAtIndex(0)).toBeGreaterThan(4_000),
    );
    const entries = [...earlier, list, tall, ...replies];
    await screen.rerender(timeline(entries));
    await act(() => {
      void props.listRef.current!.scrollToIndex({ index: 0, animated: false });
    });
    await vi.waitFor(async () => {
      await act(() => {
        viewport.scrollTop = 0;
        viewport.dispatchEvent(new Event("scroll"));
      });
      expect(screen.text().includes("Reply 0")).toBe(true);
      expect(props.listRef.current!.getState().sizeAtIndex(0)).toBeGreaterThan(0);
    });
    await act(() => {
      viewport.scrollTop = viewport.scrollHeight;
      viewport.dispatchEvent(new Event("scroll"));
    });
    await vi.waitFor(() => {
      expect(props.listRef.current!.getState().sizeAtIndex(entries.length - 1)).toBeLessThan(100);
      expect(screen.text()).toContain("Done 579.");
    });
    expect(maxNestedCommits).toBeLessThan(20);
  });

  it("folds a user message only when the fold hides at least as much as it shows", async () => {
    setup();
    const lines = (count: number) =>
      Array.from({ length: count }, (_, index) => `Line ${index}`).join("\n");
    await using screen = await renderTimeline([
      message(lines(12), {}, "medium"),
      message(lines(60), {}, "long"),
    ]);
    await vi.waitFor(() => expect(screen.buttons("Show full message")).toHaveLength(1));
    const [medium, long] = [
      ...screen.container.querySelectorAll<HTMLElement>("[data-user-message-body]"),
    ];
    expect(medium!.dataset.userMessageCollapsible).toBe("false");
    expect(medium!.textContent).toContain("Line 11");
    const foldedHeight = long!.offsetHeight;
    await click(screen.button("Show full message"));
    expect(long!.offsetHeight).toBeGreaterThanOrEqual(foldedHeight * 2);
  });

  it("keeps the first and last message headings reachable from either end", async () => {
    setup();
    const props = baseProps();
    // Folded messages at both ends: their headings must not live inside the fold.
    const entries = Array.from({ length: 120 }, (_, index) =>
      index === 0
        ? message("First turn", { scheduledTaskId: TASK_ID }, "turn-0")
        : index === 119
          ? message(
              "Last turn",
              { createdBy: "agent", senderThreadId: ThreadId.make("thread-sender") },
              "turn-119",
            )
          : message(
              `Turn ${index}:\n\n${"x ".repeat(200)}`,
              { role: index % 2 === 0 ? "user" : "assistant" },
              `turn-${index}`,
            ),
    );
    await using screen = await renderElement(
      <MessagesTimeline {...props} timelineEntries={entries} />,
    );
    const headings = () => [...screen.container.querySelectorAll("h3")];
    const headingFor = (text: string) =>
      headings().find((heading) => heading.parentElement?.textContent?.includes(text));
    const viewport = props.listRef.current!.getScrollableNode()!;
    // A screen reader scrolls the heading it moves to into view.
    const expectHeadingInView = async (text: string, neighbour: string) => {
      await act(() => headingFor(text)!.scrollIntoView({ block: "start" }));
      await vi.waitFor(() => expect(screen.text()).toContain(neighbour));
      const row = headingFor(text)!.parentElement!.getBoundingClientRect();
      const view = viewport.getBoundingClientRect();
      expect(row.top).toBeLessThan(view.bottom);
      expect(row.bottom).toBeGreaterThan(view.top);
    };

    await vi.waitFor(() => expect(screen.text()).toContain("Turn 118:"));
    expect(screen.text()).not.toContain("Turn 60:");
    // Wrapping follows DOM order, so the ends must also sit first and last.
    await vi.waitFor(() => {
      expect(headings()[0]).toBe(headingFor("First turn"));
      expect(headings().at(-1)).toBe(headingFor("Last turn"));
    });

    await expectHeadingInView("First turn", "Turn 1:");
    expect(headingFor("Last turn")).toBeDefined();
    await expectHeadingInView("Last turn", "Turn 118:");
  });

  it("scrolls from the keyboard once F6 moves into the conversation", async () => {
    setup();
    const props = baseProps();
    const entries = Array.from({ length: 40 }, (_, index) =>
      message(`Turn ${index}:\n\n${"x ".repeat(200)}`, {}, `turn-${index}`),
    );
    await using _screen = await renderElement(
      <>
        <div
          {...workspaceAreaProps("conversation", 1, "Conversation")}
          className="relative flex min-h-0 flex-1 flex-col"
        >
          <MessagesTimeline {...props} timelineEntries={entries} />
        </div>
        <div {...workspaceAreaProps("composer", 2, "Message input")}>
          <button type="button">Send</button>
        </div>
      </>,
    );
    const focus = createWorkspaceFocusController(document);
    using _focus = { [Symbol.dispose]: focus.dispose };
    const viewport = props.listRef.current!.getScrollableNode()!;
    await vi.waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(0));
    const atEnd = viewport.scrollTop;
    page.getByRole("button", { name: "Send" }).element().focus();
    await userEvent.keyboard("{F6}");
    focus.move(-1);
    expect(viewport).toHaveAttribute("data-workspace-keyboard-focus");
    await userEvent.keyboard("{PageUp}");
    await vi.waitFor(() => expect(viewport.scrollTop).toBeLessThan(atEnd));
  });

  it("keeps the visible sentence in a long message when the chat width changes", async () => {
    setup();
    const size = { width: window.innerWidth, height: window.innerHeight };
    onTestFinished(() => page.viewport(size.width, size.height));
    await page.viewport(1200, 1400);
    const props = { ...baseProps(), liveFollowEnabled: false };
    const paragraphs = Array.from(
      { length: 30 },
      (_, index) =>
        `Paragraph ${index + 1}. ${"A side panel should not move the sentence being read out of view. ".repeat(5)}`,
    );
    await using screen = await renderTimeline(
      [message(paragraphs.join("\n\n"), { role: "assistant" })],
      props,
    );
    screen.container.style.width = "900px";
    const viewport = props.listRef.current!.getScrollableNode()!;
    const target = page.getByText(paragraphs[15]!.trim(), { exact: true }).element();
    await vi.waitFor(() => {
      expect(viewport.scrollHeight).toBeGreaterThan(1000);
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeLessThan(2);
    });
    await props.listRef.current!.scrollToOffset({
      offset:
        viewport.scrollTop +
        target.getBoundingClientRect().top -
        viewport.getBoundingClientRect().top -
        24,
      animated: false,
    });
    viewport.dispatchEvent(new Event("scroll"));
    const before = target.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
    expect(Math.abs(before - 24)).toBeLessThan(2);
    for (const width of [500, 900]) {
      screen.container.style.width = `${width}px`;
      await vi.waitFor(() => {
        const after = target.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
        expect(Math.abs(after - before)).toBeLessThan(30);
      });
    }
  });

  it("disables the minimap's next turn button at the bottom of the thread", async () => {
    setup();
    const props = baseProps();
    const entries = Array.from({ length: 16 }, (_, index) => [
      message(`Question ${index}`, {}, `user-${index}`),
      message(`Answer ${index}`, { role: "assistant" }, `assistant-${index}`),
    ]).flat();
    await using screen = await renderTimeline(entries, props);
    const viewport = props.listRef.current!.getScrollableNode()!;
    const strips = () => [
      ...screen.container.querySelectorAll<HTMLElement>("[data-minimap-strip]"),
    ];
    // Several final turns share the last screen, so the current turn is not the last one.
    await vi.waitFor(() => {
      expect(viewport.scrollTop).toBeGreaterThan(0);
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeLessThan(2);
      expect(strips()[0]?.dataset.inView).toBe("false");
      expect(
        strips()
          .slice(-2)
          .map((strip) => strip.dataset.inView),
      ).toEqual(["true", "true"]);
      expect(screen.button("Previous turn")).not.toBeDisabled();
    });

    expect(screen.button("Next turn")).toBeDisabled();

    viewport.scrollTop -= 30;
    await vi.waitFor(() => expect(screen.button("Next turn")).not.toBeDisabled());
    // Legend keeps its initial end anchor until a scroll leaves the end, and re-pins on resize.
    viewport.scrollTop = 0;
    await vi.waitFor(() => expect(strips()[0]?.dataset.inView).toBe("true"));

    // Shrinking a detached viewport moves the bottom away without a scroll event.
    await screen.rerender(
      <MessagesTimeline {...props} timelineEntries={entries} liveFollowEnabled={false} />,
    );
    viewport.scrollTop = viewport.scrollHeight;
    await vi.waitFor(() => expect(screen.button("Next turn")).toBeDisabled());
    screen.container.style.height = "600px";
    await vi.waitFor(() => {
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeGreaterThan(
        500,
      );
      expect(screen.button("Next turn")).not.toBeDisabled();
    });

    // So does a footer that grows below a detached bottom.
    viewport.scrollTop = viewport.scrollHeight;
    await vi.waitFor(() => expect(screen.button("Next turn")).toBeDisabled());
    await screen.rerender(
      <MessagesTimeline
        {...props}
        timelineEntries={entries}
        liveFollowEnabled={false}
        footer={<div style={{ height: 400 }} />}
      />,
    );
    await vi.waitFor(() => {
      expect(viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop).toBeGreaterThan(
        300,
      );
      expect(screen.button("Next turn")).not.toBeDisabled();
    });
  });

  it("keeps minimap marks apart in a thread with many user messages", async () => {
    setup();
    const entries = Array.from({ length: 400 }, (_, index) =>
      message(`Question ${index}`, {}, `user-${index}`),
    );
    await using screen = await renderTimeline(entries);
    const tops = () =>
      [...screen.container.querySelectorAll<HTMLElement>("[data-minimap-strip]")]
        .map((strip) => strip.getBoundingClientRect().top)
        .sort((a, b) => a - b);
    await vi.waitFor(() => expect(tops().length).toBeGreaterThan(1));
    const markTops = tops();
    const gaps = markTops.slice(1).map((top, index) => top - markTops[index]!);
    // A mark is 2px tall; closer than 4px apart and neighbours read as one bar.
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(4);
  });

  it("wraps long history errors inside the chat lane without horizontal timeline overflow", async () => {
    setup();
    const props = baseProps();
    const longCursor =
      "eyJ2IjoxLCJzZXEiOjEwMDAyMDEwLCJzdCI6IjAwMDAwMDAwLTAwMDAtNDAwMC04MDAwLTAwMDAwMDAwMDAwMSIsInNpIjoidHVybi1pdGVtOnByb3ZpZGVyOmV4YW1wbGU6bmF0aXZlLWl0ZW06cHJvdmlkZXItaW5zdGFuY2UlM0FleGFtcGxlJTNBMTIzNDU2NzgtMTIzNC0xMjM0LTEyMzQtMTIzNDU2Nzg5MDEyJTNBdHVybiUzQTg0JTNBam9iJTNBMTcyIiwicCI6Mn0";
    const error = `Remote environment endpoint http://127.0.0.1:3783/api/orchestration/threads/00000000-0000-4000-8000-000000000001/history?cursor=${longCursor}&deferWork=1&compactIds=1 timed out after 6000ms.`;
    await using screen = await renderElement(
      <div
        data-chat-canvas
        style={{ display: "flex", flexDirection: "column", height: 420, width: 920 }}
        className="[--chat-lane-inset-end:240px]"
      >
        <MessagesTimeline
          {...props}
          timelineEntries={[message("Latest turn")]}
          historyControls={{
            hasMoreHistory: true,
            loading: false,
            error,
            onLoadEarlier: () => {},
          }}
        />
      </div>,
    );

    const status = await vi.waitFor(() => {
      const node = screen.container.querySelector<HTMLElement>(
        '.chat-content-lane > p[role="status"]',
      );
      expect(node).not.toBeNull();
      return node!;
    });
    const lane = status.closest<HTMLElement>(".chat-content-lane")!;
    const viewport = props.listRef.current!.getScrollableNode()!;

    await vi.waitFor(() => {
      expect(getComputedStyle(viewport).overflowX).toBe("hidden");
      expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth);
      expect(status.scrollWidth).toBeLessThanOrEqual(lane.clientWidth);
    });
  });
  it("keeps the minimap off the copy button when the chat lane is shifted left", async () => {
    setup();
    const pageSize = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1280, 800);
    await using _pageSize = {
      [Symbol.asyncDispose]: () => page.viewport(pageSize.width, pageSize.height),
    };
    const props = baseProps();
    const entries = Array.from({ length: 6 }, (_, index) => [
      message(`Question ${index}`, {}, `user-${index}`),
      message(`Answer ${index}`, { role: "assistant" }, `assistant-${index}`),
    ]).flat();
    // ChatCanvas at 1024px with the details card open: a 48px left gutter, not a centered one.
    await using screen = await renderElement(
      <div
        data-chat-canvas
        style={{ display: "flex", flexDirection: "column", height: 800, width: 1024 }}
        className="[--chat-lane-inset-end:276px]"
      >
        <MessagesTimeline {...props} timelineEntries={entries} />
      </div>,
    );
    const viewport = props.listRef.current!.getScrollableNode()!;
    const lane = screen.container.querySelector<HTMLElement>("[data-timeline-root]")!;
    await vi.waitFor(() => {
      expect(screen.container.querySelector("[data-minimap-strip]")).not.toBeNull();
      const laneRect = lane.getBoundingClientRect();
      const viewportRect = viewport.getBoundingClientRect();
      expect(laneRect.left - viewportRect.left).toBeLessThan(viewportRect.right - laneRect.right);
    });

    const jump = screen.buttons(/^Jump to message/)[0]!;
    await vi.waitFor(() =>
      expect(jump.getBoundingClientRect().right).toBeLessThanOrEqual(
        lane.getBoundingClientRect().left,
      ),
    );
  });

  it("moves the minimap off the chat lane when the lane shifts left without resizing", async () => {
    setup();
    const pageSize = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1600, 800);
    await using _pageSize = {
      [Symbol.asyncDispose]: () => page.viewport(pageSize.width, pageSize.height),
    };
    const props = baseProps();
    const entries = Array.from({ length: 6 }, (_, index) => [
      message(`Question ${index}`, {}, `user-${index}`),
      message(`Answer ${index}`, { role: "assistant" }, `assistant-${index}`),
    ]).flat();
    await using screen = await renderElement(
      <div
        data-chat-canvas
        style={{ display: "flex", flexDirection: "column", height: 800, width: 1600 }}
      >
        <MessagesTimeline {...props} timelineEntries={entries} />
      </div>,
    );
    const canvas = screen.container.querySelector<HTMLElement>("[data-chat-canvas]")!;
    const lane = screen.container.querySelector<HTMLElement>("[data-timeline-root]")!;
    await vi.waitFor(() =>
      expect(screen.container.querySelector("[data-minimap-strip]")).not.toBeNull(),
    );
    const laneWidth = lane.getBoundingClientRect().width;

    // Opening the details card on a wide canvas moves the lane left at full width.
    canvas.style.setProperty("--chat-lane-inset-end", "740px");
    const jump = screen.buttons(/^Jump to message/)[0]!;
    await vi.waitFor(() => {
      expect(lane.getBoundingClientRect().width).toBe(laneWidth);
      expect(jump.getBoundingClientRect().right).toBeLessThanOrEqual(
        lane.getBoundingClientRect().left,
      );
    });
  });

  it("enables the minimap's next turn button on a thread restored above its bottom", async () => {
    setup();
    const base = baseProps();
    const turns = (prefix: string) =>
      Array.from({ length: 16 }, (_, index) => [
        message(`${prefix} question ${index}`, {}, `${prefix}-user-${index}`),
        message(`${prefix} answer ${index}`, { role: "assistant" }, `${prefix}-assistant-${index}`),
      ]).flat();
    const other = "environment-local:thread-minimap-restored";
    rememberTimelinePosition(
      other,
      { rowId: "entry-b-user-4", offsetWithinRow: 0, scrollOffset: 0, atEnd: false },
      false,
    );
    await using screen = await renderElement(
      <MessagesTimeline {...base} timelineEntries={turns("a")} />,
    );
    const viewport = base.listRef.current!.getScrollableNode()!;
    await vi.waitFor(() => {
      expect(viewport.scrollTop).toBeGreaterThan(0);
      expect(screen.button("Next turn")).toBeDisabled();
    });

    await screen.rerender(
      <MessagesTimeline
        {...base}
        routeThreadKey={other}
        timelineEntries={turns("b")}
        liveFollowEnabled={false}
      />,
    );
    await vi.waitFor(() => {
      const row = screen.container.querySelector('[data-timeline-row-id="entry-b-user-4"]');
      expect(row).not.toBeNull();
      expect(
        Math.abs(row!.getBoundingClientRect().top - viewport.getBoundingClientRect().top),
      ).toBeLessThanOrEqual(2);
      expect(screen.button("Next turn")).not.toBeDisabled();
    });
  });

  it("keeps rows in item order after a reload or thread switch, before any timer runs", async () => {
    setup();
    // NVDA's browse mode keeps the first DOM order it reads, so a timer that sorts rows later is too late.
    using _timers = fakeTimers();
    const thread = (name: string) =>
      Array.from({ length: 120 }, (_, index) =>
        message(
          `${name} turn ${index}:\n\n${"x ".repeat(200)}`,
          { role: index % 2 === 0 ? "user" : "assistant" },
          `${name}-${index}`,
        ),
      );
    const props = baseProps();
    await using screen = await renderElement(
      <MessagesTimeline {...props} timelineEntries={thread("A")} />,
    );
    const turnsInDomOrder = () =>
      [...screen.container.querySelectorAll("h3")].map((heading) =>
        Number(/turn (\d+):/.exec(heading.parentElement?.textContent ?? "")?.[1]),
      );
    const expectItemOrder = () => {
      const turns = turnsInDomOrder();
      expect(turns).toEqual(turns.toSorted((a, b) => a - b));
    };

    expect(screen.text()).toContain("A turn 118:");
    expect(turnsInDomOrder()).toContain(0);
    expectItemOrder();

    await screen.rerender(
      <MessagesTimeline
        {...props}
        routeThreadKey={`${props.routeThreadKey}-other`}
        timelineEntries={thread("B")}
      />,
    );
    expect(screen.text()).toContain("B turn 118:");
    expect(screen.text()).not.toContain("A turn");
    expectItemOrder();
  });

  it("opens a working parent thread at its end without landing short", async () => {
    setup();
    const props = baseProps();
    const parent = Array.from({ length: 30 }, (_, index) =>
      message(
        `Parent turn ${index}:\n\n${"x ".repeat(200)}`,
        { role: index % 2 === 0 ? "user" : "assistant" },
        `parent-${index}`,
      ),
    );
    await using screen = await renderElement(
      <MessagesTimeline
        {...props}
        parentThreadLink={{ title: "Parent thread", open: () => {} }}
        timelineEntries={[message("Short child reply.", { role: "assistant" }, "child-0")]}
      />,
    );
    expect(screen.text()).toContain("Subagent of");
    const viewport = props.listRef.current!.getScrollableNode()!;
    const end = () => viewport.scrollHeight - viewport.clientHeight;
    // Distance from the end as each scroll lands, against the content height at that moment.
    const shortfalls: number[] = [];
    viewport.addEventListener("scroll", () =>
      shortfalls.push(Math.round(end() - viewport.scrollTop)),
    );

    // A working parent's footer (queued turns, its subagents) is taller than the child's.
    await screen.rerender(
      <MessagesTimeline
        {...props}
        routeThreadKey={`${props.routeThreadKey}-parent`}
        timelineEntries={parent}
        footer={<div style={{ height: 300 }}>Waiting on 4 subagents</div>}
        isWorking
      />,
    );
    await vi.waitFor(() => {
      expect(screen.text()).toContain("Parent turn 29:");
      expect(end() - viewport.scrollTop).toBeLessThanOrEqual(1);
      expect(shortfalls.length).toBeGreaterThan(0);
    });

    expect(shortfalls).toEqual(shortfalls.map(() => 0));
  });

  it("puts rows back in item order soon after a continuous scroll stops", async () => {
    setup();
    const props = baseProps();
    await using screen = await renderElement(
      <MessagesTimeline
        {...props}
        timelineEntries={Array.from({ length: 120 }, (_, index) =>
          message(
            `Turn ${index}:\n\n${"x ".repeat(200)}`,
            { role: index % 2 === 0 ? "user" : "assistant" },
            `turn-${index}`,
          ),
        )}
      />,
    );
    await vi.waitFor(() => expect(screen.text()).toContain("Turn 118:"));
    using _timers = fakeTimers();
    const turnsInDomOrder = () =>
      [...screen.container.querySelectorAll("h3")].map((heading) =>
        Number(/Turn (\d+):/.exec(heading.parentElement?.textContent ?? "")?.[1]),
      );
    const viewport = props.listRef.current!.getScrollableNode()!;

    const scroll = async (by: number) => {
      for (let step = 0; step < 40; step++) {
        await act(() => {
          viewport.scrollTop += by;
          viewport.dispatchEvent(new Event("scroll"));
          vi.advanceTimersByTime(16);
        });
      }
      // Wrapping right after a scroll must still reach the first and last message.
      expect(turnsInDomOrder()[0]).toBe(0);
      expect(turnsInDomOrder().at(-1)).toBe(119);
    };

    await act(() => {
      viewport.scrollTop = 0;
      viewport.dispatchEvent(new Event("scroll"));
      vi.advanceTimersByTime(300);
    });
    await scroll(300);
    expect(turnsInDomOrder().filter((turn) => turn > 0 && turn < 100).length).toBeGreaterThan(0);
    await scroll(-300);

    await act(() => vi.advanceTimersByTime(300));
    const turns = turnsInDomOrder();
    expect(turns).toEqual(turns.toSorted((a, b) => a - b));
  });

  it("steps the minimap's next turn past two adjacent user messages", async () => {
    const props = baseProps();
    const reply = (id: string) => message("Reply.\n\n".repeat(120), { role: "assistant" }, id);
    const userIds = ["turn-0", "turn-1", "turn-2", "pair-a", "pair-b", "turn-3", "turn-4"];
    const entries = [
      ...["turn-0", "turn-1", "turn-2"].flatMap((id) => [message(id, {}, id), reply(`${id}-r`)]),
      message("pair-a", {}, "pair-a"),
      message("pair-b", {}, "pair-b"),
      reply("pair-b-r"),
      ...["turn-3", "turn-4"].flatMap((id) => [message(id, {}, id), reply(`${id}-r`)]),
    ];
    const session = cdp();
    await session.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    try {
      await using screen = await renderTimeline(entries, props);
      const viewport = props.listRef.current!.getScrollableNode()!;
      const strips = () => [...screen.container.querySelectorAll("[data-minimap-strip]")];
      const turnAtTop = () =>
        userIds.find((id) => {
          const row = screen.container.querySelector(`[data-message-id="${id}"]`);
          if (!row) return false;
          const offset = row.getBoundingClientRect().top - viewport.getBoundingClientRect().top;
          return offset >= 0 && offset < 100;
        });
      await act(() => {
        void props.listRef.current!.scrollToIndex({ index: 0, animated: false });
      });
      await vi.waitFor(() => expect(strips()[0]?.getAttribute("data-in-view")).toBe("true"));

      // Clicks again while the view has not moved, as a user would.
      for (const id of userIds.slice(1)) {
        const from = turnAtTop();
        await vi.waitFor(async () => {
          if (turnAtTop() === from) await click(screen.button("Next turn"));
          expect(turnAtTop(), "turn at the top after Next turn").toBe(id);
        });
      }
    } finally {
      await session.send("Emulation.setEmulatedMedia", { features: [] });
    }
  });

  it("dismisses the minimap preview card on Escape while keeping focus on the jump button", async () => {
    await using screen = await renderTimeline(
      [0, 1, 2].flatMap((i) => [
        message(`Question ${i}`, {}, `user-${i}`),
        message(`Answer ${i}`, { role: "assistant" }, `assistant-${i}`),
      ]),
    );
    const minimap = screen.getByTestId("timeline-minimap");
    const jumpButton = minimap.getByRole("button", { name: /^Jump to message:/ });
    await expect.element(jumpButton).toBeVisible();

    const escapes: Array<{ target: "pane" | "window"; defaultPrevented: boolean }> = [];
    const listeners = new AbortController();
    using _cleanup = { [Symbol.dispose]: () => listeners.abort() };
    const onEscape = (target: "pane" | "window") => (e: KeyboardEvent) => {
      if (e.key === "Escape") escapes.push({ target, defaultPrevented: e.defaultPrevented });
    };
    const opts = { signal: listeners.signal };
    minimap.element().parentElement!.addEventListener("keydown", onEscape("pane"), opts);
    window.addEventListener("keydown", onEscape("window"), opts);

    await act(() => {
      (jumpButton.element() as HTMLElement).focus();
    });
    await expect.element(jumpButton).toHaveFocus();
    // The card is painted outside the scroller, so it is not a descendant of the button.
    const previewCard = () => screen.container.querySelector(".dropdown-glass");
    await vi.waitFor(() => expect(previewCard()?.textContent).toMatch(/^Question \d/));

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() => expect(previewCard()).toBeNull());
    await expect.element(jumpButton).toHaveFocus();
    await vi.waitFor(() => expect(escapes).toEqual([]));

    await userEvent.keyboard("{Escape}");
    await vi.waitFor(() =>
      expect(escapes).toEqual([
        { target: "pane", defaultPrevented: false },
        { target: "window", defaultPrevented: false },
      ]),
    );
  });

  it("preserves XML-like tags and comparisons in user messages as text", async () => {
    const source = [
      'Without reading a file, do you have <global-agent-instructions scope="workspace">',
      'Before <nested data-value="a&b">inside</nested> after',
      "</global-agent-instructions> in your context?",
      "Comparison: 2 < 3 and 5 > 4.",
    ];
    await using screen = await renderTimeline([message(source.join("\n"))]);
    for (const line of source) expect(screen.text()).toContain(line);
    expect(screen.container.querySelector("global-agent-instructions, nested")).toBeNull();
  });

  it("renders unsafe user HTML as inert source text", async () => {
    const source =
      '<script>globalThis.__t3Xss = 1</script><img src="x" onerror="globalThis.__t3Xss = 2">';
    await using screen = await renderTimeline([message(source)]);
    expect(screen.text()).toContain(source);
    expect(screen.container.querySelector("script, img")).toBeNull();
    expect((globalThis as { __t3Xss?: number }).__t3Xss).toBeUndefined();
  });

  it("shows the spaces typed at the start of user lines, where find also matches them", async () => {
    const source = "Plan\n   Step one\n\tDetail";
    await using screen = await renderTimeline([
      message(source),
      message(source, { role: "assistant" }, "assistant-1"),
    ]);
    const [user, assistant] = screen.container.querySelectorAll<HTMLElement>(
      "[data-timeline-row-kind=message]",
    );
    expect(user?.querySelector<HTMLElement>("[data-user-message-body]")?.innerText).toBe(source);
    expect(assistant?.querySelector<HTMLElement>(".chat-markdown")?.innerText).toBe(
      "Plan Step one Detail",
    );
    // Leading whitespace matches any run of it, so the line break joins the hit.
    const query = "   Step one";
    const rowIdOf = (row: HTMLElement | undefined) =>
      row?.closest("[data-timeline-row-id]")?.getAttribute("data-timeline-row-id");
    const indexed = searchableMessageSegments({ role: "user", text: source, streaming: false });
    const ranges = collectThreadFindRanges(screen.container, query);
    expect(ranges.map(({ rowId, range }) => [rowId, range.toString()])).toEqual([
      [rowIdOf(user), "\n   Step one"],
      [rowIdOf(assistant), "\nStep one"],
    ]);
    const userRanges = ranges.filter(({ rowId }) => rowId === rowIdOf(user));
    expect(
      indexed?.reduce((count, segment) => count + countThreadSearchOccurrences(segment, query), 0),
    ).toBe(userRanges.length);
  });

  it("keeps single tildes in user paths literal without changing double tildes or assistant text", async () => {
    const source =
      "Install the skill as ~/folder-a/skills/x, then follow the guide (~/folder-a/guide.md).";
    await using screen = await renderTimeline([
      message(source),
      message("Drop ~~the old plan~~", {}, "message-2"),
      message(source, { role: "assistant" }, "assistant-1"),
    ]);
    const [user, doubleTilde, assistant] = screen.container.querySelectorAll<HTMLElement>(
      "[data-timeline-row-kind=message]",
    );
    expect(user?.textContent).toContain(source);
    expect(user?.querySelector("del")).toBeNull();
    expect(doubleTilde?.querySelector("del")?.textContent).toBe("the old plan");
    expect(assistant?.querySelector("del")?.textContent).toBe(
      "/folder-a/skills/x, then follow the guide (",
    );
  });

  it("renders sanitized raw HTML in assistant messages", async () => {
    await using screen = await renderTimeline([
      message(
        [
          '<details onclick="globalThis.__t3Xss = 1">',
          "<summary>Safe details</summary>",
          "<script>globalThis.__t3Xss = 2</script>",
          '<img src="x" onerror="globalThis.__t3Xss = 3">',
          '<a href="javascript:globalThis.__t3Xss = 4">Unsafe link</a>',
          "</details>",
        ].join(""),
        { role: "assistant" },
      ),
    ]);
    expect(screen.container.querySelector("[data-markdown-details]")?.textContent).toContain(
      "Safe details",
    );
    expect(screen.text()).not.toContain("<details");
    expect(screen.container.querySelector("script, [onclick], [onerror]")).toBeNull();
    expect(screen.container.innerHTML).not.toContain("javascript:");
    await click(screen.button("Safe details"));
    expect((globalThis as { __t3Xss?: number }).__t3Xss).toBeUndefined();
  });

  it("stills the busy fork glyph under reduced motion", async () => {
    const fork = Promise.withResolvers<void>();
    const projectedItem = v2Item("assistant_message", {
      id: "assistant-fork",
      messageId: "assistant-fork",
      text: "Forkable answer",
      streaming: false,
    });
    const session = cdp();
    await session.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    try {
      await using screen = await renderTimeline(
        [
          {
            ...message("Forkable answer", { role: "assistant" }, "assistant-fork"),
            projectedItem,
          } as Entry,
        ],
        { onForkFromRun: () => fork.promise },
      );
      const button = screen.button("Fork from this response") as HTMLButtonElement;
      await click(button);
      expect(button.disabled).toBe(true);
      expect(getComputedStyle(button.querySelector("svg")!).animationName).toBe("none");
      await act(async () => fork.resolve());
    } finally {
      await session.send("Emulation.setEmulatedMedia", { features: [] });
    }
  });

  const revealModes = ["inline", "at-end", "delayed", "grouped-delayed", "grouped-end"];
  it.each(revealModes)("reveals %s output", async (mode) => {
    const inline = mode === "inline" || mode === "at-end";
    setup();
    environmentQuery.data =
      mode === "grouped-end"
        ? {
            output: { text: `${"output line\n".repeat(10)}TOOL_INPUT_END`, truncated: false },
            running: false,
          }
        : null;
    environmentQuery.error = null;
    const props = baseProps();
    const composerOverlayHeight = mode === "grouped-end" ? 140 : 200;
    const tallEntries = Array.from({ length: 12 }, (_, index) =>
      message(
        `Message ${index}\n\n${"Long paragraph. ".repeat(80)}`,
        { role: "assistant" },
        `tall-${index}`,
      ),
    );
    const projectedItem = makeStreamingTimelineFixture().visibleTurnItems[1]!;
    const source = {
      detail: () => Atom.make(AsyncResult.initial()),
      commandOutput: () => Atom.make(AsyncResult.initial()),
    };
    let outerGrowth = false;
    let routeThreadKey = props.routeThreadKey;
    const timeline = () => (
      <MessagesTimeline
        {...props}
        routeThreadKey={routeThreadKey}
        liveFollowEnabled={false}
        {...(inline
          ? {}
          : {
              turnItemSource: {
                detail: () => source.detail(),
                commandOutput: () => source.commandOutput(),
              },
            })}
        contentInsetEndAdjustment={composerOverlayHeight}
        timelineEntries={[
          ...tallEntries.slice(0, 6),
          {
            id: "tool-near-composer",
            kind: "work",
            createdAt: CREATED_AT,
            entry: {
              id: "tool-near-composer",
              createdAt: CREATED_AT,
              label: "Example tool",
              toolTitle: "Example tool",
              tone: "tool",
              itemType: "dynamic_tool",
              toolLifecycleStatus: "completed",
              toolData: { input: { query: `${"x".repeat(1200)} TOOL_INPUT_END` } },
              ...(inline
                ? {}
                : {
                    itemType: "command_execution",
                    projectedItem,
                    structuredPayload: projectedItem.item,
                  }),
            },
          },
          ...(mode.startsWith("grouped-")
            ? [
                {
                  id: "another-tool",
                  kind: "work" as const,
                  createdAt: CREATED_AT,
                  entry: {
                    id: "another-tool",
                    createdAt: CREATED_AT,
                    label: "Other tool",
                    tone: "tool" as const,
                    itemType: "dynamic_tool" as const,
                    toolLifecycleStatus: "completed" as const,
                    toolData: { input: { query: "other" } },
                  },
                },
              ]
            : []),
          ...(mode === "grouped-end"
            ? [message("Completed.", { role: "assistant" }, "final-message")]
            : mode === "at-end"
              ? [message("Done.", { role: "assistant" }, "final-message")]
              : tallEntries.slice(6)),
          ...(outerGrowth
            ? [message("Later output\n\n".repeat(20), { role: "assistant" }, "outer-growth")]
            : []),
        ]}
      />
    );
    await using screen = await renderElement(
      mode === "grouped-delayed" ? (
        <MessagesTimeline {...props} timelineEntries={[message("Previous thread")]} />
      ) : (
        timeline()
      ),
    );
    if (mode === "grouped-end") screen.container.style.height = "648px";
    await vi.waitFor(() => expect(props.listRef.current?.getScrollableNode()).toBeTruthy());
    const viewport = props.listRef.current!.getScrollableNode()!;
    if (mode === "grouped-delayed") {
      routeThreadKey = `${routeThreadKey}-switched`;
      await screen.rerender(timeline());
      await vi.waitFor(() => expect(viewport.scrollHeight).toBeGreaterThan(3000));
      await act(() => viewport.dispatchEvent(new WheelEvent("wheel", { deltaY: -1 })));
    }
    if (mode.startsWith("grouped-")) {
      await act(() => {
        void props.listRef.current!.scrollToIndex({ index: 6, animated: false });
      });
      await vi.waitFor(() =>
        expect(
          screen.container.querySelector('[data-timeline-row-kind="work-toggle"] button'),
        ).not.toBeNull(),
      );
      const group = () =>
        screen.container.querySelector<HTMLElement>(
          '[data-timeline-row-kind="work-toggle"] button',
        )!;
      await click(group());
      await vi.waitFor(() =>
        expect(
          screen.container.querySelector('[data-work-entry-id="tool-near-composer"]'),
        ).not.toBeNull(),
      );
      if (mode === "grouped-delayed") {
        await click(
          screen.container.querySelector<HTMLElement>('[data-work-entry-id="tool-near-composer"]')!,
        );
        await vi.waitFor(() => expect(screen.text()).toContain("Loading output"));
        await click(group());
      }
    }
    const header = () => {
      if (mode === "grouped-end")
        return screen.container.querySelector<HTMLElement>(
          '[data-work-entry-id="tool-near-composer"]',
        )!;
      if (mode === "grouped-delayed")
        return screen.container.querySelector<HTMLElement>(
          '[data-timeline-row-kind="work-toggle"] button',
        )!;
      const rows = screen.container.querySelectorAll<HTMLElement>(
        '[data-timeline-row-kind="work"] [role="button"]',
      );
      if (!rows[0]) throw new Error(screen.text());
      return rows[0];
    };
    const visibleBottom = () => viewport.getBoundingClientRect().bottom - composerOverlayHeight;
    await act(() => {
      void props.listRef.current!.scrollToIndex({ index: 6, animated: false });
    });
    if (mode === "at-end") {
      await act(() => {
        void props.listRef.current!.scrollToEnd({ animated: false });
      });
      await vi.waitFor(() =>
        expect(resolveTimelineIsAtEnd(props.listRef.current!.getState())).toBe(true),
      );
    } else {
      await vi.waitFor(async () => {
        await act(() => {
          viewport.scrollTop += header().getBoundingClientRect().bottom - (visibleBottom() - 8);
          viewport.dispatchEvent(new Event("scroll"));
        });
        expect(resolveTimelineIsAtEnd(props.listRef.current!.getState())).toBe(false);
        expect(header().getBoundingClientRect().bottom).toBeLessThanOrEqual(visibleBottom());
        expect(header().getBoundingClientRect().top).toBeGreaterThan(
          viewport.getBoundingClientRect().top,
        );
      });
    }

    const collapsedScrollTop = viewport.scrollTop;
    using scrollBy = vi.spyOn(viewport, "scrollBy");
    // The nested row can measure before the outer scroller gains its new range.
    if (mode === "grouped-delayed") scrollBy.mockImplementationOnce(() => {});
    await click(header());
    if (mode === "grouped-delayed") {
      await vi.waitFor(() => expect(scrollBy).toHaveBeenCalled());
      outerGrowth = true;
      await screen.rerender(timeline());
      await vi.waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(collapsedScrollTop));
    }
    if (!inline && mode !== "grouped-end") {
      await vi.waitFor(() =>
        expect(header().getBoundingClientRect().bottom).toBeLessThanOrEqual(visibleBottom() + 1),
      );
      await vi.waitFor(() => expect(screen.text()).toContain("Loading output"));
      environmentQuery.data = {
        output: { text: `${"output line\n".repeat(20)}TOOL_INPUT_END`, truncated: false },
        running: false,
      };
      await screen.rerender(timeline());
    }
    const inputEnd = () =>
      Array.from(screen.container.querySelectorAll<HTMLElement>("*")).findLast((element) =>
        element.textContent?.includes("TOOL_INPUT_END"),
      )!;
    await vi.waitFor(() =>
      expect(inputEnd().getBoundingClientRect().bottom).toBeLessThanOrEqual(visibleBottom() + 1),
    );
    await vi.waitFor(() =>
      expect(header().getBoundingClientRect().top).toBeGreaterThanOrEqual(
        viewport.getBoundingClientRect().top,
      ),
    );
  });
});

function usageLimitEntries(resetAt: string) {
  const threadId = ThreadId.make("usage-limit-thread");
  const at = DateTime.makeUnsafe(CREATED_AT);
  return deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: [
      {
        position: 0,
        visibility: "local",
        sourceThreadId: threadId,
        sourceItemId: TurnItemId.make("usage-limit"),
        item: {
          id: TurnItemId.make("usage-limit"),
          threadId,
          runId: RunId.make("usage-limit-run"),
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 0,
          title: null,
          startedAt: at,
          completedAt: at,
          updatedAt: at,
          type: "error",
          status: "failed",
          failure: {
            class: "usage_limit",
            message: "You've hit your usage limit.",
            code: null,
            retryable: true,
            resetAt,
          },
        },
      },
    ],
    optimisticMessages: [],
  });
}

describe("MessagesTimeline usage limit notice", () => {
  it("labels the retry time with the viewer's timezone", async () => {
    await using screen = await renderTimeline(usageLimitEntries("2026-03-17T19:30:00.000Z"));
    const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    expect(screen.text()).toMatch(/Usage limit reached\. Retry after .+\./);
    expect(screen.text()).toContain(`(${timeZone})`);
  });

  it("keeps the retry time in the named zone after the viewer's timezone changes", async () => {
    const resetAt = "2026-07-01T19:30:00.000Z";
    const session = cdp();
    await session.send("Emulation.setTimezoneOverride", { timezoneId: "Europe/Madrid" });
    try {
      {
        await using _madrid = await renderTimeline(usageLimitEntries(resetAt));
      }
      await session.send("Emulation.setTimezoneOverride", { timezoneId: "America/New_York" });
      await using screen = await renderTimeline(usageLimitEntries(resetAt));
      const newYorkTime = new Date(resetAt).toLocaleTimeString(undefined, {
        hour: "numeric",
        minute: "2-digit",
        timeZone: "America/New_York",
      });
      expect(screen.text()).toContain(`${newYorkTime} (America/New_York)`);
    } finally {
      await session.send("Emulation.setTimezoneOverride", { timezoneId: "" });
    }
  });

  // regression: a message sent in a thread opened at its tail was pinned to the top over blank space
  it("keeps a sent message at the end while earlier history is not loaded", async () => {
    setup();
    const tail = Array.from({ length: 12 }, (_, index) =>
      message(
        `Finding ${index}\n\n${"detail line\n\n".repeat(4)}`,
        { role: "assistant" },
        `tail-${index}`,
      ),
    );
    const sent = message("Can you also check the mobile build?", {}, "sent");
    const props = {
      ...baseProps(),
      historyControls: {
        hasMoreHistory: true,
        loading: false,
        error: null,
        onLoadEarlier: () => {},
      },
    };
    const timeline = (sending: Partial<TimelineProps>, entries: Entry[]) => (
      <div style={{ height: 480, width: 720 }}>
        <MessagesTimeline {...props} {...sending} timelineEntries={entries} />
      </div>
    );
    await using screen = await renderElement(timeline({}, tail));
    const viewport = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
    const distanceFromEnd = () =>
      viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    await vi.waitFor(() => {
      expect(viewport.scrollTop).toBeGreaterThan(200);
      expect(distanceFromEnd()).toBeLessThan(2);
    });
    await screen.rerender(
      timeline({ isWorking: true, anchorMessageId: MessageId.make("sent") }, [...tail, sent]),
    );
    await vi.waitFor(() => {
      const row = screen.container.querySelector('[data-timeline-row-id="entry-sent"]');
      expect(row).not.toBeNull();
      const spaceUnderSent =
        viewport.getBoundingClientRect().bottom - row!.getBoundingClientRect().bottom;
      expect(spaceUnderSent + distanceFromEnd()).toBeLessThan(viewport.clientHeight / 2);
      expect(distanceFromEnd()).toBeLessThan(2);
    });
  });
});

const CITATION_REQUEST = {
  key: "activation-1",
  citation: {
    version: 1,
    environmentId: ENVIRONMENT_ID,
    threadId: ThreadId.make("thread-cited"),
    messageId: MessageId.make("cited"),
    text: "the cited answer",
    start: 0,
    end: 16,
    prefix: "",
    suffix: "",
  },
} satisfies NonNullable<TimelineProps["citationRequest"]>;

describe("MessagesTimeline citations", () => {
  it("offers Cite for text an agent sent with send_to_user", async () => {
    const text = "The draft the next question refers to";
    await using screen = await renderTimeline(
      [
        {
          id: "sent",
          kind: "sent-message",
          createdAt: CREATED_AT,
          runId: RunId.make("run-sent"),
          text,
        },
      ],
      { onCiteAssistantText: () => true },
    );
    await expect.element(screen.getByText(text)).toHaveStyle({ pointerEvents: "auto" });
    await userEvent.tripleClick(screen.getByText(text));
    await expect
      .element(page.getByRole("button", { name: "Cite selection in composer" }))
      .toBeVisible();
  });

  it("keeps the selection until a side chat takes it", async () => {
    let started = false;
    const asked: string[] = [];
    await using screen = await renderTimeline(
      [message("the cited answer", { role: "assistant" }, "cited")],
      {
        onAskAssistantTextInSideChat: (citation) => {
          asked.push(citation.text);
          return started;
        },
      },
    );
    await userEvent.tripleClick(screen.getByText("the cited answer"));
    const ask = page.getByRole("button", { name: "Ask in side chat" });
    await userEvent.click(ask);
    expect(window.getSelection()?.toString()).toContain("the cited answer");
    await expect.element(ask).toBeVisible();

    started = true;
    await userEvent.click(ask);
    await expect.element(ask).not.toBeInTheDocument();
    expect(window.getSelection()?.toString()).toBe("");
    expect(asked).toEqual(["the cited answer", "the cited answer"]);
  });

  it("lands a citation present at mount under StrictMode", async () => {
    await using _screen = await renderElement(
      <StrictMode>
        <MessagesTimeline
          {...baseProps()}
          timelineEntries={[
            message("A question", {}, "question"),
            message("the cited answer", { role: "assistant" }, "cited"),
          ]}
          citationRequest={CITATION_REQUEST}
          citationHistory={{ _tag: "found" }}
        />
      </StrictMode>,
      // The test router mounts route content without StrictMode's effect replay.
      { router: false },
    );
    // StrictMode replays effect cleanups on mount; the activation must survive them.
    await vi.waitFor(() =>
      expect(document.querySelector("[data-citation-highlighted]")?.textContent).toContain(
        "the cited answer",
      ),
    );
  });

  it("moves focus to the cited response so screen readers follow it", async () => {
    await using _screen = await renderTimeline(
      [
        message("A question", {}, "question"),
        message("the cited answer", { role: "assistant" }, "cited"),
      ],
      { citationRequest: CITATION_REQUEST, citationHistory: { _tag: "found" } },
    );
    await vi.waitFor(() => {
      const cited = document.querySelector("[data-citation-highlighted]");
      expect(cited?.textContent).toContain("the cited answer");
      expect(cited?.contains(document.activeElement)).toBe(true);
    });
  });

  it("keeps the citation highlight through an IME Escape", async () => {
    await using _screen = await renderTimeline(
      [
        message("A question", {}, "question"),
        message("the cited answer", { role: "assistant" }, "cited"),
      ],
      { citationRequest: CITATION_REQUEST, citationHistory: { _tag: "found" } },
    );
    const highlighted = () => document.querySelector("[data-citation-highlighted]");
    await vi.waitFor(() => expect(highlighted()).not.toBeNull());
    const pressEscape = (init: KeyboardEventInit, prevented = false) =>
      act(() => {
        const event = new KeyboardEvent("keydown", {
          key: "Escape",
          ...init,
          bubbles: true,
          cancelable: true,
        });
        // The composer's editor prevents every plain Escape before it reaches the document.
        if (prevented) event.preventDefault();
        document.body.dispatchEvent(event);
      });

    for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
      await pressEscape(init);
      expect(highlighted()).not.toBeNull();
    }
    await pressEscape({ keyCode: 27 }, true);
    expect(highlighted()).toBeNull();
  });

  it("keeps the citation highlight when Escape closes Find in Thread", async () => {
    const props = baseProps();
    const entries = [
      message("A question", {}, "question"),
      message("the cited answer", { role: "assistant" }, "cited"),
    ];
    const renderWithFind = (findOpen: boolean) => (
      <>
        <div data-side-chat-pane="side">
          <div data-thread-find-bar />
        </div>
        {findOpen ? (
          <div data-thread-find-bar>
            <input type="search" aria-label="Find in thread" />
          </div>
        ) : null}
        <MessagesTimeline
          {...props}
          timelineEntries={entries}
          citationRequest={CITATION_REQUEST}
          citationHistory={{ _tag: "found" }}
        />
      </>
    );
    await using screen = await renderElement(renderWithFind(true));
    const highlighted = () => document.querySelector("[data-citation-highlighted]");
    await vi.waitFor(() => expect(highlighted()).not.toBeNull());

    const findInput = screen
      .getByRole("searchbox", { name: "Find in thread" })
      .element() as HTMLInputElement;
    findInput.focus();
    await userEvent.keyboard("{Escape}");
    expect(highlighted()).not.toBeNull();

    await screen.rerender(renderWithFind(false));
    await userEvent.keyboard("{Escape}");
    expect(highlighted()).toBeNull();
  });

  it("opens the superseded attempt that folds the cited response", async () => {
    const runId = RunId.make("run-steered");
    const attempt = (id: string, ordinal: number, status: "superseded" | "running") => ({
      id: RunAttemptId.make(id),
      runId,
      attemptOrdinal: ordinal,
      rootNodeId: `node-${id}` as never,
      status,
      completedAt: null,
    });
    const superseded = attempt("attempt-1", 1, "superseded");
    const active = attempt("attempt-2", 2, "running");
    const inAttempt = (entry: Entry, entryAttempt: typeof superseded): Entry => ({
      ...entry,
      attempt: entryAttempt,
    });
    await using _screen = await renderTimeline(
      [
        inAttempt(message("Build it", { runId }, "question"), superseded),
        inAttempt(message("the cited answer", { role: "assistant", runId }, "cited"), superseded),
        inAttempt(message("Change direction", { runId }, "steer"), active),
        inAttempt(message("Current response", { role: "assistant", runId }, "current"), active),
      ],
      {
        latestRun: { runId, status: "running", startedAt: CREATED_AT, completedAt: null },
        citationRequest: CITATION_REQUEST,
        citationHistory: { _tag: "found" },
      },
    );
    await vi.waitFor(() =>
      expect(document.querySelector("[data-citation-highlighted]")?.textContent).toContain(
        "the cited answer",
      ),
    );
  });

  it("waits for cited history to load before giving up on a response outside the window", async () => {
    using toast = vi.spyOn(toastManager, "add");
    const props = baseProps();
    const citationRequest = CITATION_REQUEST;
    const recent = message("A recent question", {}, "recent");
    const timeline = (entries: Entry[], citationHistory: CitedHistory) => (
      <MessagesTimeline
        {...props}
        timelineEntries={entries}
        citationRequest={citationRequest}
        citationHistory={citationHistory}
      />
    );
    await using screen = await renderElement(timeline([recent], { _tag: "loading" }));
    await expect.element(screen.getByText("A recent question")).toBeVisible();

    await screen.rerender(
      timeline([message("the cited answer", { role: "assistant" }, "cited"), recent], {
        _tag: "found",
      }),
    );
    await expect.element(screen.getByText("the cited answer")).toBeVisible();
    expect(toast).not.toHaveBeenCalled();
  });

  function longCitationThreadEntries(): Entry[] {
    return Array.from({ length: 22 }, (_, index) => {
      const id =
        index === 1 ? "cited-early" : index === 21 ? "cited-late" : `turn-message-${index}`;
      const text =
        index === 1
          ? "the early cited answer near the top"
          : index === 21
            ? "the latest cited answer at the bottom"
            : `Message ${index} with enough text to push the timeline past the viewport height.`;
      return message(text, { role: index % 2 === 0 ? "user" : "assistant" }, id);
    });
  }

  function citationRequestFor(
    messageId: string,
    text: string,
    key: string,
  ): NonNullable<TimelineProps["citationRequest"]> {
    return {
      key,
      citation: {
        version: 1,
        environmentId: ENVIRONMENT_ID,
        threadId: ThreadId.make("thread-cited"),
        messageId: MessageId.make(messageId),
        text,
        start: 0,
        end: text.length,
        prefix: "",
        suffix: "",
      },
    };
  }

  function CitationFollowTimeline({
    entries,
    routeThreadKey,
    citationRequest,
  }: {
    entries: Entry[];
    routeThreadKey: string;
    citationRequest: NonNullable<TimelineProps["citationRequest"]> | null;
  }) {
    const [staticProps] = useState(baseProps);
    const listRef = useRef<LegendListRef | null>(null);
    const [, setTimelineAnchor] = useState<{
      readonly threadKey: string | null;
      readonly messageId: MessageId | null;
    }>({ threadKey: routeThreadKey, messageId: null });
    const follow = useTimelineFollow({
      legendListRef: listRef,
      composerTimelineInset: 0,
      routeThreadKey,
      activeThreadKey: routeThreadKey,
      isServerThread: false,
      detailLoaded: false,
      conversationRows: [],
      workRows: [],
      threadStatus: "live",
      activeActivityRun: null,
      activeRunningTurnId: null,
      timelineEntries: entries,
      timelineAnchorMessageId: null,
      setTimelineAnchor,
    });
    return (
      <div className="relative flex h-80 w-[640px] flex-col">
        <MessagesTimeline
          {...staticProps}
          listRef={listRef}
          routeThreadKey={routeThreadKey}
          displayThreadKey={routeThreadKey}
          timelineEntries={entries}
          citationRequest={citationRequest}
          citationHistory={{ _tag: "found" }}
          liveFollowEnabled={follow.timelineLiveFollowEnabled}
          onIsAtEndChange={follow.onIsAtEndChangeStable}
          onViewportAttach={follow.attachTimelineViewport}
        />
        {follow.showScrollToBottom ? (
          <ScrollToEndButton
            summary={null}
            bottom={4}
            onScrollToEnd={() => follow.scrollToEnd(true)}
          />
        ) : null}
      </div>
    );
  }

  it("releases follow when a diagonal wheel over the minimap scrolls the timeline up", async () => {
    setup();
    const routeThreadKey = `environment-local:thread-wheel-${Math.random().toString(36).slice(2)}`;
    const entries = Array.from({ length: 16 }, (_, index) => [
      message(`Question ${index}`, {}, `user-${index}`),
      message(`Answer ${index}`, { role: "assistant" }, `assistant-${index}`),
    ]).flat();
    await using screen = await renderElement(
      <CitationFollowTimeline
        entries={entries}
        routeThreadKey={routeThreadKey}
        citationRequest={null}
      />,
    );
    const viewport = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
    await vi.waitFor(() => expect(viewport.scrollTop).toBeGreaterThan(0));
    const start = viewport.scrollTop;
    const reached: WheelEvent[] = [];
    const record = (event: WheelEvent) => reached.push(event);
    viewport.addEventListener("wheel", record);
    using _listener = { [Symbol.dispose]: () => viewport.removeEventListener("wheel", record) };

    await userEvent.wheel(screen.button(/^Jump to message/), { delta: { x: 180, y: -100 } });

    await vi.waitFor(() => expect(viewport.scrollTop).toBeLessThan(start));
    expect(
      reached.map((event) => [
        event.isTrusted,
        event.target instanceof Element &&
          event.target.closest('[data-testid="timeline-minimap"]') !== null,
        event.defaultPrevented,
      ]),
    ).toEqual([[true, true, false]]);
    await expect.element(screen.getByRole("button", { name: "Scroll to end" })).toBeVisible();
  });

  it("updates Scroll to end where a citation jump lands", async () => {
    const entries = longCitationThreadEntries();
    const routeThreadKey = `environment-local:thread-${Math.random().toString(36).slice(2)}`;
    const session = cdp();
    await session.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-reduced-motion", value: "reduce" }],
    });
    try {
      await using screen = await renderElement(
        <CitationFollowTimeline
          entries={entries}
          routeThreadKey={routeThreadKey}
          citationRequest={null}
        />,
      );
      const viewport = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
      await vi.waitFor(() => {
        expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight * 3);
        expect(viewport.scrollTop).toBeGreaterThan(viewport.clientHeight);
      });
      await expect
        .element(screen.getByRole("button", { name: "Scroll to end" }))
        .not.toBeInTheDocument();

      await screen.rerender(
        <CitationFollowTimeline
          entries={entries}
          routeThreadKey={routeThreadKey}
          citationRequest={citationRequestFor(
            "cited-early",
            "the early cited answer near the top",
            "jump-early",
          )}
        />,
      );
      await vi.waitFor(() => {
        expect(document.querySelector("[data-citation-highlighted]")?.textContent).toContain(
          "the early cited answer near the top",
        );
        expect(viewport.scrollTop).toBeLessThan(viewport.clientHeight);
      });
      await expect.element(screen.getByRole("button", { name: "Scroll to end" })).toBeVisible();

      await screen.rerender(
        <CitationFollowTimeline
          entries={entries}
          routeThreadKey={routeThreadKey}
          citationRequest={citationRequestFor(
            "cited-late",
            "the latest cited answer at the bottom",
            "jump-late",
          )}
        />,
      );
      await vi.waitFor(() =>
        expect(document.querySelector("[data-citation-highlighted]")?.textContent).toContain(
          "the latest cited answer at the bottom",
        ),
      );
      await expect
        .element(screen.getByRole("button", { name: "Scroll to end" }))
        .not.toBeInTheDocument();
    } finally {
      await session.send("Emulation.setEmulatedMedia", { features: [] });
    }
  });

  it("shows Scroll to end when opening a remembered scrolled-up thread", async () => {
    setup();
    const routeThreadKey = `environment-local:thread-remount-${Math.random().toString(36).slice(2)}`;
    const entries = Array.from({ length: 16 }, (_, index) => [
      message(`Question ${index}`, {}, `remount-user-${index}`),
      message(`Answer ${index}`, { role: "assistant" }, `remount-assistant-${index}`),
    ]).flat();
    rememberTimelinePosition(
      routeThreadKey,
      { rowId: "entry-remount-user-4", offsetWithinRow: 0, scrollOffset: 0, atEnd: false },
      false,
    );
    await using screen = await renderElement(
      <CitationFollowTimeline
        entries={entries}
        routeThreadKey={routeThreadKey}
        citationRequest={null}
      />,
    );
    const viewport = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
    await vi.waitFor(() => {
      const row = screen.container.querySelector('[data-timeline-row-id="entry-remount-user-4"]');
      expect(row).not.toBeNull();
      expect(
        Math.abs(row!.getBoundingClientRect().top - viewport.getBoundingClientRect().top),
      ).toBeLessThanOrEqual(2);
      expect(screen.button("Next turn")).not.toBeDisabled();
    });
    await expect.element(screen.getByRole("button", { name: "Scroll to end" })).toBeVisible();

    viewport.scrollTop = viewport.scrollHeight;
    await expect
      .element(screen.getByRole("button", { name: "Scroll to end" }))
      .not.toBeInTheDocument();
  });

  it("shows Scroll to end after a text selection drag scrolls the timeline up", async () => {
    setup();
    const routeThreadKey = `environment-local:thread-select-${Math.random().toString(36).slice(2)}`;
    const entries = Array.from({ length: 16 }, (_, index) => [
      message(`Question ${index}`, {}, `select-user-${index}`),
      message(`Answer ${index} `.repeat(40), { role: "assistant" }, `select-assistant-${index}`),
    ]).flat();
    await using screen = await renderElement(
      <CitationFollowTimeline
        entries={entries}
        routeThreadKey={routeThreadKey}
        citationRequest={null}
      />,
    );
    const viewport = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
    const distanceFromEnd = () =>
      viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight;
    await vi.waitFor(() => {
      expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight * 3);
      expect(distanceFromEnd()).toBeLessThanOrEqual(2);
    });
    const lastAnswer = screen.container.querySelector<HTMLElement>(
      '[data-timeline-row-id="entry-select-assistant-15"]',
    )!;
    const answerBox = lastAnswer.getBoundingClientRect();
    const box = viewport.getBoundingClientRect();
    const x = Math.round(answerBox.left + 60);
    const startY = Math.round(Math.min(answerBox.bottom, box.bottom) - 30);
    const mouse = (
      type: "mousePressed" | "mouseMoved" | "mouseReleased",
      y: number,
      buttons: number,
    ) =>
      cdp().send("Input.dispatchMouseEvent", {
        type,
        x,
        y,
        button: "left",
        buttons,
        clickCount: 1,
      });
    await mouse("mousePressed", startY, 1);
    await mouse("mouseMoved", startY - 20, 1);
    // Holding the drag above the viewport makes the browser scroll the selection into history.
    let step = 0;
    await vi.waitFor(
      async () => {
        step += 1;
        await mouse("mouseMoved", Math.max(1, Math.round(box.top) - 30 - (step % 2)), 1);
        expect(distanceFromEnd()).toBeGreaterThan(viewport.clientHeight * 2);
      },
      { timeout: 5_000, interval: 50 },
    );
    await mouse("mouseReleased", Math.max(1, Math.round(box.top) - 30), 0);
    expect(distanceFromEnd()).toBeGreaterThan(viewport.clientHeight);
    expect(String(getSelection()).length).toBeGreaterThan(0);

    await expect.element(screen.getByRole("button", { name: "Scroll to end" })).toBeVisible();
  });

  it("keeps a selection's start when Shift-click extends it across unmounted rows", async () => {
    setup();
    const routeThreadKey = `environment-local:thread-extend-${Math.random().toString(36).slice(2)}`;
    const entries = Array.from({ length: 80 }, (_, index) => [
      message(`Question ${index}`, {}, `extend-user-${index}`),
      message(`Marker[${index}] reply`, { role: "assistant" }, `extend-assistant-${index}`),
    ]).flat();
    await using screen = await renderElement(
      <CitationFollowTimeline
        entries={entries}
        routeThreadKey={routeThreadKey}
        citationRequest={null}
      />,
    );
    const viewport = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
    const reply = (index: number) =>
      screen.container.querySelector<HTMLElement>(
        `[data-timeline-row-id="entry-extend-assistant-${index}"] p`,
      );
    await vi.waitFor(() => expect(reply(79)).not.toBeNull());
    const start = reply(79)!.firstChild!;
    const selection = getSelection()!;
    selection.setBaseAndExtent(start, 12, start, 4);

    await userEvent.wheel(viewport, { delta: { y: -20_000 } });
    await vi.waitFor(() => {
      expect(viewport.scrollTop).toBe(0);
      expect(reply(1)).not.toBeNull();
      expect(reply(40)).toBeNull();
    });
    await userEvent.click(reply(1)!, { modifiers: ["Shift"], position: { x: 20, y: 8 } });

    await vi.waitFor(() => expect(reply(40)).not.toBeNull());
    expect(selection.anchorNode).toBe(start);
    expect(selection.anchorOffset).toBe(12);
    expect(reply(1)!.contains(selection.focusNode)).toBe(true);
    for (const index of [2, 40, 78]) expect(String(selection)).toContain(`Marker[${index}]`);
  });
});

describe("MessagesTimeline automation prompts", () => {
  it("folds an automation prompt into a bubble titled by its task", async () => {
    setup({ scheduledTasks: [{ id: TASK_ID, title: "Nightly triage" }] });
    await using screen = await renderTimeline([
      message(AUTOMATION_PROMPT, { scheduledTaskId: TASK_ID }),
    ]);
    const row = screen.button(/^Automation/);
    expect(row.textContent).toContain("Nightly triage");
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(screen.text()).not.toContain("close duplicates");

    await click(row);
    expect(screen.text()).toContain("Label every new issue and close duplicates.");
    const link = [...screen.container.querySelectorAll("a")].find(
      (anchor) => anchor.textContent === "Open automation",
    );
    expect(link?.getAttribute("href")).toContain(`taskId=${TASK_ID}`);
    expect(screen.buttons(/copy/i)).not.toHaveLength(0);
  });

  it("falls back to the prompt's first line without a task title", async () => {
    setup();
    await using screen = await renderTimeline([
      message(AUTOMATION_PROMPT, { scheduledTaskId: TASK_ID }),
    ]);
    expect(screen.button(/^Automation/).textContent).toContain("Triage the inbox");
  });

  it("leaves ordinary user messages as full bubbles", async () => {
    setup();
    await using screen = await renderTimeline([message(AUTOMATION_PROMPT)]);
    expect(screen.buttons(/^Automation/)).toHaveLength(0);
    expect(screen.text()).toContain("Label every new issue and close duplicates.");
  });

  it("reveals a find match beyond the folded automation prompt's initial viewport", async () => {
    setup();
    const prompt = `${"Inspect the next item.\n\n".repeat(16)}Close duplicates.`;
    await using screen = await renderTimeline([message(prompt, { scheduledTaskId: TASK_ID })], {
      findExpanded: true,
      findQuery: "duplicates",
      activeFindMatch: { entryId: "entry-message-1", runId: null, occurrence: 0 },
    });
    await vi.waitFor(() =>
      expect(screen.button(/^Automation/).getAttribute("aria-expanded")).toBe("true"),
    );
    const { range } = collectThreadFindRanges(screen.container, "duplicates")[0]!;
    const details = screen.container.querySelector("[data-thread-find-text]")!;
    expect(range.getBoundingClientRect().top - details.getBoundingClientRect().top).toBeGreaterThan(
      384,
    );
    expect(range.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      details.getBoundingClientRect().bottom,
    );
  });

  it("shows edit-from-here once an automation prompt is expanded", async () => {
    setup();
    const runId = RunId.make("run-1");
    await using screen = await renderTimeline(
      [
        message(
          AUTOMATION_PROMPT,
          { scheduledTaskId: TASK_ID, runId, inputIntent: "turn_start" },
          "user-1",
        ),
        message("Done", { role: "assistant", runId }, "assistant-1"),
      ],
      {
        supportsConversationRollback: true,
        threadStartCheckpointAvailable: true,
        turnDiffSummaries: [
          {
            runId,
            checkpointTurnCount: 1,
            checkpointRef: "checkpoint-1" as never,
            status: "ready",
            files: [],
            assistantMessageId: MessageId.make("assistant-1"),
            completedAt: CREATED_AT,
          },
        ],
      },
    );
    expect(screen.buttons("Edit from here")).toHaveLength(0);
    await click(screen.button(/^Automation/));
    expect(screen.buttons("Edit from here")).toHaveLength(1);
  });
});

const SENDER_THREAD_ID = ThreadId.make("thread-sender");
const AGENT_MESSAGE = "Review finished\n\nThe migration drops the index before backfilling it.";

describe("MessagesTimeline agent messages", () => {
  it("folds a message from another agent into a one-line preview", async () => {
    setup();
    const onOpenThread = vi.fn();
    await using screen = await renderTimeline(
      [
        message(AGENT_MESSAGE, { createdBy: "agent", senderThreadId: SENDER_THREAD_ID }),
        // Sent from a linked environment this client does not reach.
        message(
          "Linked review finished",
          {
            createdBy: "agent",
            linkedSender: {
              environmentId: EnvironmentId.make("environment-linked"),
              threadId: SENDER_THREAD_ID,
              title: "Release lead",
            },
          },
          "message-linked",
        ),
      ],
      { onOpenThread },
    );
    // The sender's name opens its thread in one click, without unfolding the message.
    await click(screen.button("Agent"));
    expect(onOpenThread).toHaveBeenLastCalledWith(SENDER_THREAD_ID, ENVIRONMENT_ID);
    // The linked sender shows the title it sent; the opener decides how to reach it.
    await click(screen.button("Release lead"));
    expect(onOpenThread).toHaveBeenLastCalledWith(
      SENDER_THREAD_ID,
      EnvironmentId.make("environment-linked"),
    );
    const row = screen.button("Review finished");
    expect(row.getAttribute("aria-expanded")).toBe("false");
    expect(screen.text()).not.toContain("drops the index");

    await click(row);
    expect(screen.text()).toContain("The migration drops the index before backfilling it.");
    await click(row);
    expect(screen.text()).not.toContain("drops the index");
  });

  it("leaves messages sent by syy3code as full bubbles", async () => {
    setup();
    await using screen = await renderTimeline([
      message(AGENT_MESSAGE, { createdBy: "agent", creationSource: "server" }),
    ]);
    expect(screen.buttons(/^Agent/)).toHaveLength(0);
    expect(screen.text()).toContain("drops the index");
  });

  it("reveals a find match inside a folded agent message", async () => {
    setup();
    const text = `${"Checked the next file.\n\n".repeat(16)}The migration drops the index.`;
    await using screen = await renderTimeline(
      [message(text, { createdBy: "agent", senderThreadId: SENDER_THREAD_ID })],
      {
        findExpanded: true,
        findQuery: "drops the index",
        activeFindMatch: { entryId: "entry-message-1", runId: null, occurrence: 0 },
      },
    );
    await vi.waitFor(() =>
      expect(screen.button("Checked the next file.").getAttribute("aria-expanded")).toBe("true"),
    );
    const { range } = collectThreadFindRanges(screen.container, "drops the index")[0]!;
    const body = screen.container.querySelector("[data-user-message-body]")!;
    expect(range.getBoundingClientRect().height).toBeGreaterThan(0);
    expect(range.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      body.getBoundingClientRect().bottom,
    );
  });
});

describe("MessagesTimeline attachments", () => {
  const annotation = {
    version: 1 as const,
    kind: "preview-annotation" as const,
    contextId: ComposerContextId.make("preview-annotation_sidebar"),
    label: "Sidebar feedback",
    annotationId: "sidebar",
    pageUrl: "https://example.com/",
    pageTitle: "Example",
    comment: "Leave more space by the sidebar",
    targetSummary: "1 marked region",
    styleChanges: [],
    regionCount: 1,
  };
  it("shows an attached image whose file name starts with preview-annotation-", async () => {
    const name = "preview-annotation-1.png";
    const src =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    await using screen = await renderTimeline([
      message("", {
        attachments: [
          {
            type: "image",
            id: "shot",
            name,
            mimeType: "image/png",
            sizeBytes: 70,
            previewUrl: src,
          },
        ],
      }),
    ]);
    await expect.element(screen.getByRole("img", { name })).toBeVisible();
  });

  const legacyAnnotationText = [
    "Review this sidebar",
    "",
    "<preview_annotation>",
    "Preview annotation:",
    "Id: sidebar",
    "Page: Example",
    "Comment: Leave more space by the sidebar",
    "Targets: 1 marked region",
    "The attached screenshot is the annotated preview crop.",
    "</preview_annotation>",
  ].join("\n");
  it.each([
    {
      label: "shows the screenshot its record names inside the annotation",
      screenshotContextId: "image_shot",
      name: "shot.png",
      legacy: false,
      inAnnotation: true,
    },
    {
      label: "shows a legacy message's screenshot named after the annotation inside the annotation",
      screenshotContextId: undefined,
      name: "preview-annotation-sidebar.png",
      legacy: true,
      inAnnotation: true,
    },
    {
      label: "keeps a preview-annotation- upload beside a screenshotless annotation in the gallery",
      screenshotContextId: undefined,
      name: "preview-annotation-mockup.png",
      legacy: false,
      inAnnotation: false,
    },
    {
      label: "keeps an upload named after a screenshotless annotation in the gallery",
      screenshotContextId: undefined,
      name: "preview-annotation-sidebar.png",
      legacy: false,
      inAnnotation: false,
    },
  ])("$label", async ({ screenshotContextId, name, legacy, inAnnotation }) => {
    const image = {
      version: 1 as const,
      kind: "image" as const,
      contextId: ComposerContextId.make("image_shot"),
      label: name,
      attachmentId: "shot",
      name,
      mimeType: "image/png",
      sizeBytes: 70,
    };
    const record = screenshotContextId
      ? { ...annotation, screenshotContextId: ComposerContextId.make(screenshotContextId) }
      : annotation;
    await using screen = await renderTimeline([
      message(
        legacy
          ? legacyAnnotationText
          : `Review this sidebar\n\n${formatComposerContextReference(annotation)}`,
        {
          attachments: [
            {
              type: "image",
              id: "shot",
              name,
              mimeType: "image/png",
              sizeBytes: 70,
              previewUrl:
                "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
            },
          ],
          ...(legacy ? {} : { context: { version: 1, records: [record, image] } }),
        },
      ),
    ]);
    await click(screen.button(/^Preview annotation,/));
    if (inAnnotation) {
      await expect.element(page.getByRole("dialog").getByRole("img")).toBeVisible();
      expect(screen.buttons(`Preview ${name}`)).toHaveLength(0);
    } else {
      await expect.element(page.getByText("Screenshot unavailable")).toBeVisible();
      expect(screen.buttons(`Preview ${name}`)).toHaveLength(1);
    }
  });

  describe("images referenced in the text", () => {
    const picture = (id: string, width = 400, height = 240) => {
      const name = `${id}.png`;
      const contextId = ComposerContextId.make(`image_${id}`);
      const image = {
        type: "image" as const,
        id,
        name,
        mimeType: "image/png",
        sizeBytes: 70,
        previewUrl: `data:image/svg+xml,${encodeURIComponent(
          `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="teal"/></svg>`,
        )}`,
      };
      const record = {
        version: 1 as const,
        kind: "image" as const,
        contextId,
        label: name,
        attachmentId: id,
        name,
        mimeType: image.mimeType,
        sizeBytes: image.sizeBytes,
      };
      return { name, image, record, reference: formatComposerContextReference(record) };
    };
    const withPictures = (text: string, pictures: ReadonlyArray<ReturnType<typeof picture>>) =>
      message(text, {
        attachments: pictures.map(({ image }) => image),
        context: { version: 1, records: pictures.map(({ record }) => record) },
      });
    const body = (screen: { container: HTMLElement }) =>
      screen.container.querySelector<HTMLElement>("[data-user-message-body]")!;
    const previewed = (scope: HTMLElement) =>
      [...scope.querySelectorAll<HTMLElement>("button")].flatMap((button) =>
        button.querySelector("img:not([data-slot])") &&
        button.getAttribute("aria-label")?.startsWith("Preview ")
          ? [button.getAttribute("aria-label")!.slice("Preview ".length)]
          : [],
      );
    const inline = (screen: { container: HTMLElement }) => [
      ...body(screen).querySelectorAll<HTMLElement>("[data-message-image]"),
    ];

    it("shows each between the words around it and leaves the rest above", async () => {
      const [first, second, loose] = [picture("first"), picture("second"), picture("loose")];
      const onImageExpand = vi.fn();
      await using screen = await renderTimeline(
        [
          withPictures(`Before ${second.reference} middle\n${first.reference}\nafter`, [
            first,
            second,
            loose,
          ]),
        ],
        { onImageExpand },
      );
      expect(inline(screen).map((image) => image.getAttribute("data-message-image"))).toEqual([
        second.name,
        first.name,
      ]);
      expect(previewed(screen.container)).toEqual([loose.name, second.name, first.name]);

      const lineOf = (words: string) => {
        const [found] = collectThreadFindRanges(screen.container, words);
        return found!.range.getBoundingClientRect();
      };
      const [upper, lower] = inline(screen).map((image) => image.getBoundingClientRect());
      expect(lineOf("Before").bottom).toBeLessThanOrEqual(upper!.top);
      expect(lineOf("middle").top).toBeGreaterThanOrEqual(upper!.bottom);
      expect(lineOf("middle").bottom).toBeLessThanOrEqual(lower!.top);
      expect(lineOf("after").top).toBeGreaterThanOrEqual(lower!.bottom);
      // No empty line where the text broke around the image.
      expect(lineOf("after").top - lower!.bottom).toBeLessThan(16);

      await click(screen.button(`Preview ${first.name}`));
      const preview = onImageExpand.mock.calls[0]![0];
      expect(preview.images.map((image: { name: string }) => image.name)).toEqual([
        loose.name,
        second.name,
        first.name,
      ]);
      expect(preview.index).toBe(2);
    });

    it("sets neighbours side by side, whole and never enlarged", async () => {
      const [wide, small] = [picture("wide", 800, 600), picture("small", 60, 30)];
      await using screen = await renderTimeline([
        withPictures(`Compare\n${wide.reference} ${small.reference}`, [wide, small]),
      ]);
      await vi.waitFor(() => {
        const [left, right] = inline(screen).map((image) =>
          image.querySelector("img")!.getBoundingClientRect(),
        );
        expect(left!.height).toBeCloseTo(192, 0);
        expect(left!.width).toBeCloseTo(256, 0);
        expect([right!.width, right!.height]).toEqual([60, 30]);
        expect(right!.left).toBeGreaterThan(left!.right);
      });
    });

    it("keeps a chip where an image would break the text, and for a repeat", async () => {
      const [once, heading, quoted, cell] = [
        picture("once"),
        picture("heading"),
        picture("quoted"),
        picture("cell"),
      ];
      await using screen = await renderTimeline([
        withPictures(
          [
            `See ${once.reference} and again ${once.reference}`,
            `# Title ${heading.reference}`,
            `> Quote ${quoted.reference}`,
            `| a |\n| - |\n| ${cell.reference} |`,
          ].join("\n\n"),
          [once, heading, quoted, cell],
        ),
      ]);
      expect(inline(screen).map((image) => image.getAttribute("data-message-image"))).toEqual([
        once.name,
      ]);
      const chips = [...body(screen).querySelectorAll("[data-slot=context-chip-label]")];
      expect(chips.map((chip) => chip.textContent.replace(/\s*1 KB$/, ""))).toEqual([
        once.name,
        heading.name,
        quoted.name,
        cell.name,
      ]);
    });

    it("shows a message of references alone as media, and still copies them", async () => {
      const [first, second] = [picture("first"), picture("second")];
      const text = `${first.reference} ${second.reference}`;
      await using screen = await renderTimeline([withPictures(text, [first, second])]);
      expect(previewed(screen.container)).toEqual([first.name, second.name]);
      expect(screen.container.querySelector("[data-user-message-body]")).toBeNull();
      using write = vi.spyOn(navigator.clipboard, "write").mockResolvedValue();
      await click(screen.button("Copy message"));
      await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
      const [item] = write.mock.calls[0]![0];
      expect(await (await item!.getType("text/plain")).text()).toBe(text);
    });

    it("copies a selection across an image as the reference it was sent with", async () => {
      const shot = picture("shot");
      const text = `Before\n${shot.reference}\nafter`;
      await using screen = await renderTimeline([withPictures(text, [shot])]);
      const selection = getSelection()!;
      selection.selectAllChildren(body(screen));
      const data = new DataTransfer();
      body(screen).dispatchEvent(
        new ClipboardEvent("copy", { bubbles: true, cancelable: true, clipboardData: data }),
      );
      selection.removeAllRanges();
      expect(data.getData("text/plain").trim()).toBe(text);
      expect(
        decodeComposerContextFragment(data.getData(COMPOSER_CONTEXT_CLIPBOARD_MIME))?.records,
      ).toEqual([shot.record]);
    });

    it("falls back to the chip when the image does not load", async () => {
      const broken = picture("broken");
      await using screen = await renderTimeline([
        withPictures(`Look at ${broken.reference} here`, [
          { ...broken, image: { ...broken.image, previewUrl: "data:image/png;base64,AAAA" } },
        ]),
      ]);
      await vi.waitFor(() => expect(inline(screen)).toHaveLength(0));
      expect(body(screen).textContent).toContain(broken.name);
      expect(body(screen).getBoundingClientRect().height).toBeLessThan(40);
    });

    it("folds by the length of the words, not the height of the images", async () => {
      const [first, second] = [picture("first"), picture("second")];
      const text = `One\n${first.reference}\ntwo\n${second.reference}\nthree`;
      await using screen = await renderTimeline([withPictures(text, [first, second])]);
      await vi.waitFor(() => expect(body(screen).offsetHeight).toBeGreaterThan(440));
      expect(screen.buttons("Show full message")).toHaveLength(0);
      const long = `${text}\n${Array.from({ length: 30 }, (_, line) => `Line ${line}`).join("\n")}`;
      await screen.rerender(
        <MessagesTimeline
          {...baseProps()}
          timelineEntries={[withPictures(long, [first, second])]}
        />,
      );
      await expect.element(page.getByRole("button", { name: "Show full message" })).toBeVisible();
    });

    it("keeps an image's place when the sent message replaces the one being sent", async () => {
      const sending = picture("sending", 300, 90);
      const text = `Before\n${sending.reference}\nafter`;
      const props = baseProps();
      await using screen = await renderElement(
        <MessagesTimeline {...props} timelineEntries={[withPictures(text, [sending])]} />,
      );
      const heightOf = () => inline(screen)[0]!.getBoundingClientRect().height;
      await vi.waitFor(() => expect(heightOf()).toBeCloseTo(90, 0));
      using _unloaded = vi
        .spyOn(HTMLImageElement.prototype, "naturalWidth", "get")
        .mockReturnValue(0);
      const sent = {
        ...sending,
        image: {
          ...sending.image,
          id: "sent",
          previewUrl: picture("sent", 300, 90).image.previewUrl,
        },
        record: { ...sending.record, attachmentId: "sent" },
      };
      await screen.rerender(
        <MessagesTimeline {...props} timelineEntries={[withPictures(text, [sent])]} />,
      );
      expect(heightOf()).toBeCloseTo(90, 0);
    });

    it("holds an image's place from the size its file reports, before it loads", async () => {
      const shot = picture("reported");
      const { previewUrl, ...image } = shot.image;
      stubbedAsset.url = previewUrl;
      stubbedAsset.imageDimensions = { width: 300, height: 90 };
      using _asset = {
        [Symbol.dispose]: () => {
          stubbedAsset.url = "";
          stubbedAsset.imageDimensions = undefined;
        },
      };
      using _unloaded = vi
        .spyOn(HTMLImageElement.prototype, "naturalWidth", "get")
        .mockReturnValue(0);
      await using screen = await renderTimeline([
        message(`Before\n${shot.reference}\nafter`, {
          attachments: [image],
          context: { version: 1, records: [shot.record] },
        }),
      ]);
      const [shown] = inline(screen);
      expect(shown!.getBoundingClientRect().height).toBeCloseTo(90, 0);
    });
  });

  it.each(["image", "file"] as const)(
    "copies only matching context records for a wordless %s attachment",
    async (kind) => {
      const attachment = {
        type: kind,
        id: "media",
        name: kind === "image" ? "photo.png" : "clip.mp4",
        mimeType: kind === "image" ? "image/png" : "video/mp4",
        sizeBytes: 100,
        downloadable: false,
      };
      const record = {
        version: 1 as const,
        ...(kind === "image" ? { kind: "image" as const } : { kind: "file" as const }),
        contextId: ComposerContextId.make("media-context"),
        label: attachment.name,
        attachmentId: attachment.id,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
      };
      await using screen = await renderTimeline([message("", { attachments: [attachment] })]);
      expect(screen.buttons("Copy message")).toHaveLength(0);
      await screen.rerender(
        <MessagesTimeline
          {...baseProps()}
          timelineEntries={[
            message("", {
              attachments: [attachment],
              context: { version: 1, records: [{ ...record, attachmentId: "other" }] },
            }),
          ]}
        />,
      );
      expect(screen.buttons("Copy message")).toHaveLength(0);
      await screen.rerender(
        <MessagesTimeline
          {...baseProps()}
          timelineEntries={[
            message("", {
              attachments: [attachment],
              context: {
                version: 1,
                records: [
                  record,
                  {
                    ...record,
                    contextId: ComposerContextId.make("other-context"),
                    attachmentId: "other",
                  },
                ],
              },
            }),
          ]}
        />,
      );
      using write = vi.spyOn(navigator.clipboard, "write").mockResolvedValue();
      await click(screen.button("Copy message"));
      await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
      const [item] = write.mock.calls[0]![0];
      const text = await (await item!.getType("text/plain")).text();
      const fragment = await (await item!.getType(COMPOSER_CONTEXT_CLIPBOARD_MIME)).text();
      expect(
        collectComposerContextReferences(text).map((reference) => reference.contextId),
      ).toEqual([record.contextId]);
      expect(decodeComposerContextFragment(fragment)?.records).toEqual([record]);
    },
  );

  it.each(["loadedmetadata", "loadeddata", "canplay"])(
    "plays audio with unknown duration after %s and updates the total later",
    async (readyEvent) => {
      const onOpen = vi.fn();
      const preview = (failed = false) => (
        <AudioPreview
          compact
          src="data:audio/webm;base64,"
          name="recording.webm"
          failed={failed}
          onOpen={onOpen}
        />
      );
      await using screen = await renderElement(<div dir="rtl">{preview()}</div>);
      const audio = screen.container.querySelector("audio")!;
      const duration = vi.spyOn(audio, "duration", "get").mockReturnValue(Infinity);
      const play = vi.spyOn(audio, "play").mockResolvedValue();
      expect(screen.button("Loading recording.webm")).toHaveProperty("disabled", true);
      await act(() => audio.dispatchEvent(new Event(readyEvent)));
      expect(screen.button("Play recording.webm")).toHaveProperty("disabled", false);
      expect(screen.text()).toContain("0:00");
      expect(screen.text()).not.toContain("/");
      await click(screen.button("Play recording.webm"));
      expect(play).toHaveBeenCalledOnce();
      await act(() => {
        vi.spyOn(audio, "currentTime", "get").mockReturnValue(3);
        audio.dispatchEvent(new Event("play"));
        audio.dispatchEvent(new Event("timeupdate"));
      });
      expect(screen.button("Pause recording.webm")).toHaveProperty("disabled", false);
      expect(screen.text()).toContain("0:03");
      const progress = screen.container.querySelector<HTMLElement>("span[aria-hidden]")!;
      expect(progress.style.width).toBe("0%");
      await act(() => {
        duration.mockReturnValue(10);
        audio.dispatchEvent(new Event("durationchange"));
      });
      expect(screen.text()).toContain("0:03 / 0:10");
      expect(
        getComputedStyle(screen.container.querySelector("audio")!.previousElementSibling!)
          .direction,
      ).toBe("ltr");
      expect(progress.style.width).toBe("30%");
      await act(() => {
        duration.mockReturnValue(NaN);
        audio.dispatchEvent(new Event("durationchange"));
      });
      expect(screen.text()).not.toContain("/");
      expect(progress.style.width).toBe("0%");
      expect(screen.button("Pause recording.webm")).toHaveProperty("disabled", false);
      await screen.rerender(preview(true));
      expect(screen.text()).toContain("Unavailable");
      await click(screen.button("Audio unavailable. Open recording.webm"));
      expect(onOpen).toHaveBeenCalledOnce();
    },
  );

  it("sizes a lone message image's frame to a short image", async () => {
    const src = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="40"><rect width="100" height="40"/></svg>')}`;
    stubbedAsset.url = src;
    onTestFinished(() => {
      stubbedAsset.url = "";
    });
    await using screen = await renderTimeline(
      [
        message(
          "",
          {
            role: "user",
            attachments: [
              {
                type: "image",
                id: "attachment-short",
                name: "short.svg",
                mimeType: "image/svg+xml",
                sizeBytes: 100,
                previewUrl: src,
              },
            ],
          },
          "short-image",
        ),
      ],
      baseProps(),
    );
    await vi.waitFor(() => {
      const image = screen.container.querySelector<HTMLImageElement>('img[alt="short.svg"]')!;
      const { width, height } = image.getBoundingClientRect();
      expect([width, height]).toEqual([100, 40]);
    });
  });

  it.each(["pause", "error"])("unpins audio after %s", async (event) => {
    const NativeObserver = IntersectionObserver;
    using _observer = stubGlobal(
      "IntersectionObserver",
      class extends NativeObserver {
        constructor(
          private readonly notify: IntersectionObserverCallback,
          options?: IntersectionObserverInit,
        ) {
          super(notify, options);
        }
        override observe(target: Element) {
          this.notify([{ target, isIntersecting: true } as IntersectionObserverEntry], this);
        }
      },
    );
    const src =
      "data:audio/wav;base64,UklGRiUAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQEAAACA";
    stubbedAsset.url = src;
    onTestFinished(() => {
      stubbedAsset.url = "";
    });
    const props = baseProps();
    await using screen = await renderTimeline(
      [
        // The first message row is always mounted, so the recordings go in the second.
        message("Start of the thread.", { role: "user" }, "opening"),
        message(
          "Two recordings.",
          {
            attachments: ["one", "two"].map((name) => ({
              type: "file",
              id: `attachment-${name}`,
              name: `${name}.wav`,
              mimeType: "audio/wav",
              sizeBytes: 45,
              previewUrl: src,
            })),
          },
          "audio",
        ),
        ...Array.from({ length: 40 }, (_, index) =>
          message("Conversation history. ".repeat(40), { role: "user" }, `history-${index}`),
        ),
      ],
      props,
    );
    screen.container.style.height = "600px";
    screen.container.scrollIntoView({ block: "start" });
    await vi.waitFor(
      async () => {
        await act(() => {
          void props.listRef.current?.scrollToIndex({ index: 1, animated: false });
        });
        expect(screen.container.querySelectorAll("audio")).toHaveLength(2);
      },
      { timeout: 5000 },
    );
    const [one, two] = [...screen.container.querySelectorAll("audio")];
    await act(async () => {
      vi.spyOn(one!, "paused", "get").mockReturnValue(false);
      vi.spyOn(two!, "paused", "get").mockReturnValue(false);
      one!.dispatchEvent(new Event("play"));
      two!.dispatchEvent(new Event("play"));
    });
    await vi.waitFor(async () => {
      await act(() => {
        void props.listRef.current!.scrollToEnd({ animated: false });
      });
      const scroll = props.listRef.current!.getScrollableNode()!;
      expect(scroll.scrollTop).toBeGreaterThan(5000);
    });
    expect(one!.isConnected).toBe(true);
    expect(two!.isConnected).toBe(true);
    await act(async () => {
      vi.spyOn(one!, "paused", "get").mockReturnValue(true);
      one!.dispatchEvent(new Event("pause"));
    });
    expect(two!.isConnected).toBe(true);
    await act(async () => {
      if (event === "pause") vi.spyOn(two!, "paused", "get").mockReturnValue(true);
      two!.dispatchEvent(new Event(event));
    });
    await act(() => {
      void props.listRef.current!.scrollToIndex({ index: 20, animated: false });
    });
    await vi.waitFor(() => expect(one!.isConnected).toBe(false));
  });

  it("opens a viewed image as a gallery of the images beside it", async () => {
    stubbedAsset.url =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    onTestFinished(() => {
      stubbedAsset.url = "";
    });
    const onImageExpand = vi.fn<ComponentProps<typeof MessagesTimeline>["onImageExpand"]>();
    await using screen = await renderElement(
      <TimelineRowCtx
        value={
          {
            threadRef: { environmentId: ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") },
            workspaceRoot: "/repo",
            onImageExpand,
          } as never
        }
      >
        <ViewedImagesTimelineRow
          row={{
            kind: "viewed-images",
            id: "viewed",
            createdAt: CREATED_AT,
            images: [
              { path: "/repo/first.png" },
              { path: "/repo/second.png" },
              { path: "/repo/third.png" },
            ],
          }}
        />
      </TimelineRowCtx>,
    );
    await screen.getByRole("button", { name: "Preview second.png" }).click();
    expect(onImageExpand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        index: 1,
        images: ["first.png", "second.png", "third.png"].map((name) =>
          expect.objectContaining({ name }),
        ),
      }),
    );
  });

  it("opens a file reference whose attachment also previews as an image", async () => {
    const file = {
      version: 1 as const,
      kind: "file" as const,
      contextId: ComposerContextId.make("file_photo"),
      label: "photo.jfif",
      attachmentId: "photo",
      name: "photo.jfif",
      mimeType: "application/octet-stream",
      sizeBytes: 70,
    };
    const attachment = {
      type: "file" as const,
      id: "photo",
      name: "photo.jfif",
      mimeType: "application/octet-stream",
      sizeBytes: 70,
    };
    const onFileOpen = vi.fn();
    await using screen = await renderTimeline(
      [
        message(`Look at ${formatComposerContextReference(file)} please`, {
          attachments: [attachment],
          context: { version: 1, records: [file] },
        }),
      ],
      { onFileOpen },
    );
    await click(screen.button(/^File attachment, photo\.jfif,/));
    expect(onFileOpen).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "photo" }));
  });

  it("expands a photo sent as a generic file beside an image attachment", async () => {
    const previewUrl =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    const onImageExpand = vi.fn<ComponentProps<typeof MessagesTimeline>["onImageExpand"]>();
    await using screen = await renderTimeline(
      [
        message("Compare Photo.jpg and Photo.jfif", {
          attachments: [
            {
              type: "image",
              id: "jpg",
              name: "Photo.jpg",
              mimeType: "image/jpeg",
              sizeBytes: 70,
              previewUrl,
            },
            {
              type: "file",
              id: "jfif",
              name: "Photo.jfif",
              mimeType: "application/octet-stream",
              sizeBytes: 70,
              previewUrl,
            },
          ],
        }),
      ],
      { onImageExpand },
    );
    await click(screen.button("Preview Photo.jfif"));
    expect(onImageExpand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        index: 1,
        images: [
          expect.objectContaining({ name: "Photo.jpg" }),
          expect.objectContaining({ name: "Photo.jfif", mimeType: "image/jpeg" }),
        ],
      }),
    );
  });

  it("keeps an unavailable viewed image inside the 10rem work-log strip", async () => {
    stubbedAsset.failed = true;
    onTestFinished(() => {
      stubbedAsset.failed = false;
    });
    await using screen = await renderElement(
      <TimelineRowCtx
        value={
          {
            threadRef: { environmentId: ENVIRONMENT_ID, threadId: ThreadId.make("thread-1") },
            workspaceRoot: "/repo",
          } as never
        }
      >
        <ViewedImagesTimelineRow
          row={{
            kind: "viewed-images",
            id: "viewed",
            createdAt: CREATED_AT,
            images: [{ path: "/repo/step-1.jpg" }, { path: "/repo/step-3.jpg" }],
          }}
        />
      </TimelineRowCtx>,
    );
    const frame = await vi.waitFor(() => {
      const element = screen.container.querySelector<HTMLElement>(
        '[data-image-gallery] [role="alert"]',
      );
      expect(element).toBeTruthy();
      return element!;
    });
    const size = await vi.waitFor(() => {
      const rect = frame.getBoundingClientRect();
      expect(rect.width).toBeGreaterThan(0);
      return rect;
    });
    expect(size.height).toBeLessThanOrEqual(161);
    expect(size.width).toBeLessThanOrEqual(285);
    expect(Math.abs(size.width / size.height - 16 / 9)).toBeLessThan(0.02);
  });

  it("shows a viewed image once when its Read output holds the same image", async () => {
    setup();
    stubbedAsset.url =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    environmentQuery.error = null;
    onTestFinished(() => {
      stubbedAsset.url = "";
      environmentQuery.data = null;
    });
    const fields = {
      id: "read-shot",
      runId: null,
      toolName: "Read",
      input: { file_path: "/repo/shot.png" },
      viewedImagePath: "/repo/shot.png",
      updatedAt: DateTime.makeUnsafe(CREATED_AT),
    };
    const fetched = v2Item("dynamic_tool", {
      ...fields,
      output: {
        content: [
          { type: "image", source: { type: "base64", media_type: "image/png", sizeBytes: 68 } },
        ],
        structuredContent: {
          type: "image",
          file: { type: "image/png", originalSize: 68, sizeBytes: 68 },
        },
      },
    }) as { item: unknown };
    environmentQuery.data = { item: fetched.item };
    await using screen = await renderTimeline(
      deriveTimelineEntriesFromVisibleTurnItems({
        visibleTurnItems: [v2Item("dynamic_tool", { ...fields, outputOmitted: true })],
        optimisticMessages: [],
      }),
      { workspaceRoot: "/repo" },
    );
    await click(screen.button(/^Read/));
    await vi.waitFor(() => expect(screen.text()).toContain("/repo/shot.png"));
    expect(screen.container.querySelector('img[alt="Tool output image"]')).toBeNull();
    expect(screen.text()).not.toContain("originalSize");
    expect(screen.text()).not.toContain("No output.");
  });
  it("opens an image from an expanded tool row as a gallery of the turn's viewed images", async () => {
    stubbedAsset.url =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
    onTestFinished(() => {
      stubbedAsset.url = "";
    });
    const onImageExpand = vi.fn<ComponentProps<typeof MessagesTimeline>["onImageExpand"]>();
    const read = (name: string) =>
      work(`read-${name}`, {
        label: `Read ${name}`,
        toolTitle: "Read",
        tone: "tool",
        itemType: "dynamic_tool",
        toolLifecycleStatus: "completed",
        viewedImagePath: `/repo/${name}`,
      });
    await using screen = await renderTimeline(
      [read("first.png"), read("second.png"), read("third.png")],
      { onImageExpand, workspaceRoot: "/repo" },
    );
    await click(screen.button(/^Read 3 files/));
    await vi.waitFor(() => expect(screen.buttons("Read")).toHaveLength(3));
    await click(screen.buttons("Read")[1]!);
    const inRow = await vi.waitFor(() => {
      const image = [...screen.container.querySelectorAll("img")].find(
        (img) => img.alt === "second.png" && !img.closest("[data-image-gallery]"),
      );
      expect(image).toBeTruthy();
      return image!;
    });
    await click(inRow.closest<HTMLElement>("button, [role=button]")!);
    expect(onImageExpand).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        index: 1,
        images: ["first.png", "second.png", "third.png"].map((name) =>
          expect.objectContaining({ name }),
        ),
      }),
    );
  });

  it("shows the quoted lines of a file comment on a .diff file", async () => {
    const comment = {
      version: 1 as const,
      kind: "review-comment" as const,
      contextId: ComposerContextId.make("review-comment_patch"),
      label: "patches/fix.diff:L5 to L6",
      sectionId: "file:patches/fix.diff",
      sectionTitle: "File comment",
      filePath: "patches/fix.diff",
      startIndex: 4,
      endIndex: 5,
      rangeLabel: "L5 to L6",
      text: "Is this still needed?",
      diff: "-const retries = 1;\n+const retries = 3;",
      fenceLanguage: "diff",
    };
    await using screen = await renderTimeline([
      message(`Please check\n\n${formatComposerContextReference(comment)}`, {
        context: { version: 1, records: [comment] },
      }),
    ]);
    await click(screen.button(/^Review comment,/));
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByText("Is this still needed?")).toBeVisible();
    await vi.waitFor(() =>
      expect(dialog.element().textContent).toContain("-const retries = 1;\n+const retries = 3;"),
    );
  });

  it("shows quoted file lines under their own line numbers, below the message", async () => {
    const quote = {
      version: 1 as const,
      kind: "review-comment" as const,
      contextId: ComposerContextId.make("review-comment_quote"),
      label: "retry.ts L7 to L9",
      sectionId: "file:src/retry.ts",
      sectionTitle: "File comment",
      filePath: "src/retry.ts",
      startIndex: 6,
      endIndex: 8,
      rangeLabel: "L7 to L9",
      text: "",
      diff: "const retries = 1;\nconst wait = 2;\nconst cap = 3;",
      fenceLanguage: "ts",
    };
    await using screen = await renderTimeline([
      message(`Why ${formatComposerContextReference(quote)} here?`, {
        context: { version: 1, records: [quote] },
      }),
    ]);
    const card = screen.button(/^File excerpt, retry\.ts L7 to L9/);
    await vi.waitFor(() => expect(card.textContent).toContain("7\n8"));
    expect(card.textContent).toContain("const retries = 1;");
    expect(card.textContent).not.toContain("const cap = 3;");
    await expect.element(page.getByText("Why here?")).toBeVisible();

    await click(card);
    const dialog = page.getByRole("dialog");
    await expect
      .element(dialog.getByText("File excerpt · L7 to L9", { exact: true }))
      .toBeVisible();
    await vi.waitFor(() => expect(dialog.element().textContent).toContain("const cap = 3;"));
  });
});

describe("MessagesTimeline reopened thread", () => {
  function ReopenTimeline({
    entries,
    routeThreadKey,
    isWorking,
    syncing,
  }: {
    entries: Entry[];
    routeThreadKey: string;
    isWorking: boolean;
    syncing: boolean;
  }) {
    const [staticProps] = useState(baseProps);
    const listRef = useRef<LegendListRef | null>(null);
    const follow = useTimelineFollow({
      legendListRef: listRef,
      composerTimelineInset: 0,
      routeThreadKey,
      activeThreadKey: routeThreadKey,
      isServerThread: false,
      detailLoaded: false,
      conversationRows: [],
      workRows: [],
      threadStatus: "live",
      activeActivityRun: null,
      activeRunningTurnId: null,
      timelineEntries: entries,
      timelineAnchorMessageId: null,
      setTimelineAnchor: () => {},
    });
    return (
      <div className="relative flex h-[900px] w-[900px] flex-col">
        <MessagesTimeline
          {...staticProps}
          listRef={listRef}
          routeThreadKey={routeThreadKey}
          displayThreadKey={routeThreadKey}
          timelineEntries={entries}
          isWorking={isWorking}
          syncing={syncing}
          liveFollowEnabled={follow.timelineLiveFollowEnabled}
          onIsAtEndChange={follow.onIsAtEndChangeStable}
          onViewportAttach={follow.attachTimelineViewport}
        />
        {follow.showScrollToBottom ? (
          <ScrollToEndButton
            summary={null}
            bottom={4}
            onScrollToEnd={() => follow.scrollToEnd(true)}
          />
        ) : null}
      </div>
    );
  }

  it.each([
    { left: "at its end", atEnd: true, isWorking: true },
    { left: "scrolled up", atEnd: false, isWorking: true },
    { left: "scrolled up", atEnd: false, isWorking: false },
  ])(
    "opens a thread left $left where it stays when a short syncing copy catches up (working: $isWorking)",
    async ({ atEnd, isWorking }) => {
      setup();
      using _timers = fakeTimers();
      const routeThreadKey = `environment-local:thread-reopen-${Math.random().toString(36).slice(2)}`;
      const prompt = message("Do the task", {}, "reopen-prompt");
      rememberTimelinePosition(
        routeThreadKey,
        { rowId: prompt.id, offsetWithinRow: 0, scrollOffset: 0, atEnd },
        atEnd,
      );
      const timeline = (entries: Entry[], working: boolean, stale: boolean) => (
        <ReopenTimeline
          entries={entries}
          routeThreadKey={routeThreadKey}
          isWorking={working}
          syncing={stale}
        />
      );
      await using screen = await renderElement(
        <ReopenTimeline
          entries={[message("Other", {}, "reopen-other")]}
          routeThreadKey={`${routeThreadKey}-other`}
          isWorking={false}
          syncing={false}
        />,
      );
      const viewport = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
      const layOut = () => act(() => vi.advanceTimersByTimeAsync(200));
      await layOut();
      await screen.rerender(timeline([prompt], false, true));
      await layOut();
      const note = message("Looking", { role: "assistant" }, "reopen-note");
      await screen.rerender(timeline([prompt, note], isWorking, true));
      await layOut();

      const reply = message(
        "A long paragraph of the answer.\n\n".repeat(140),
        { role: "assistant" },
        "reopen-reply",
      );
      const followUp = message("Look again", {}, "reopen-follow-up");
      const positions = new Set<number>();
      viewport.addEventListener("scroll", () => positions.add(Math.round(viewport.scrollTop)));
      await screen.rerender(timeline([prompt, reply, followUp], isWorking, false));

      await vi.waitFor(
        () => {
          const end = viewport.scrollHeight - viewport.clientHeight;
          expect(end).toBeGreaterThan(1000);
          // The row's own top padding may be scrolled away.
          expect(Math.abs(viewport.scrollTop - (atEnd ? end : 0))).toBeLessThanOrEqual(16);
          expect(screen.buttons("Scroll to end")).toHaveLength(atEnd ? 0 : 1);
        },
        { timeout: 3_000 },
      );
      // Measuring new rows may correct the offset once or twice; a glide passes through dozens.
      expect(positions.size).toBeLessThanOrEqual(3);
    },
  );

  it("follows live growth smoothly after a sync that brought nothing new", async () => {
    setup();
    const routeThreadKey = `environment-local:thread-resync-${Math.random().toString(36).slice(2)}`;
    const entries = [
      message("Do the task", {}, "resync-prompt"),
      message(
        "A long paragraph of the answer.\n\n".repeat(60),
        { role: "assistant" },
        "resync-reply",
      ),
    ];
    const timeline = (syncing: boolean) => (
      <ReopenTimeline
        entries={entries}
        routeThreadKey={routeThreadKey}
        isWorking
        syncing={syncing}
      />
    );
    await using screen = await renderElement(timeline(true));
    const viewport = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll")!;
    const distanceFromEnd = () =>
      viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    await vi.waitFor(() => {
      expect(viewport.scrollHeight - viewport.clientHeight).toBeGreaterThan(1000);
      expect(distanceFromEnd()).toBeLessThan(2);
    });
    await screen.rerender(timeline(false));
    using scrollTo = vi.spyOn(viewport, "scrollTo");

    // Streamed text grows its row in place; the timeline keeps the same rows.
    const rows = viewport.querySelectorAll<HTMLElement>("[data-timeline-row-id]");
    rows[rows.length - 1]!.style.paddingBottom = "180px";

    await vi.waitFor(() => {
      // Legend snaps the last pixels when a stalled page interrupts the glide, so read the first.
      expect(scrollTo).toHaveBeenNthCalledWith(1, expect.objectContaining({ behavior: "smooth" }));
      expect(distanceFromEnd()).toBeLessThan(2);
    });
  });
});

describe("MessagesTimeline thread find", () => {
  // Opening find is navigation; on a list already showing the thread the open
  // action navigates, so the list itself releases follow only when it starts
  // showing a thread whose find is already open.
  function renderObserved() {
    const navigations: TimelineNavigation[] = [];
    const base = baseProps();
    const element = (next: Partial<TimelineProps>) => (
      <MessagesTimeline
        {...base}
        timelineEntries={[message("Where is the sidebar fix?")]}
        onViewportAttach={(viewport) =>
          viewport.subscribe((navigation) => navigations.push(navigation))
        }
        {...next}
      />
    );
    return { navigations, element };
  }
  const released = { source: "command", releasesFollow: true };

  it("shows every gap at its history boundary when message times go backwards", async () => {
    setup();
    const entries = [
      { id: "before-gap", ordinal: 1, date: "2026-09-27T12:00:00Z", text: "Earlier in history" },
      { id: "after-gap", ordinal: 9, date: "2026-09-27T11:00:00Z", text: "Later in history" },
    ].map(({ id, ordinal, date, text }) =>
      v2Item("user_message", {
        id,
        messageId: MessageId.make(id),
        ordinal,
        text,
        startedAt: DateTime.makeUnsafe(date),
        updatedAt: DateTime.makeUnsafe(date),
        createdBy: "user",
        inputIntent: "turn_start",
      }),
    );
    const onLoadGap = vi.fn(async () => {});
    await using screen = await renderElement(
      <MessagesTimeline
        {...baseProps()}
        timelineEntries={deriveTimelineEntriesFromVisibleTurnItems({
          visibleTurnItems: entries,
          optimisticMessages: [],
        })}
        historyControls={{
          hasMoreHistory: false,
          loading: false,
          error: null,
          onLoadEarlier: () => {},
          gaps: [
            { seamItemId: "hidden-row", ordinal: 8 },
            { seamItemId: "after-gap", ordinal: 9 },
          ],
          onLoadGap,
        }}
      />,
    );
    const buttons = await vi.waitFor(() => {
      const controls = screen.buttons("Load skipped turns");
      expect(controls).toHaveLength(2);
      return controls;
    });
    const before = screen.getByText("Earlier in history", { exact: true }).element();
    const after = screen.getByText("Later in history", { exact: true }).element();
    for (const button of buttons) {
      expect(
        before.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(button.compareDocumentPosition(after) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      await click(button);
    }
    expect(onLoadGap.mock.calls).toEqual([["hidden-row"], ["after-gap"]]);
  });

  it("reveals the next unloaded find match after loading skipped turns fails", async () => {
    setup();
    const base = baseProps();
    const firstText = "Needle in the loaded turn";
    const skippedText = "Needle in the skipped turn";
    const first = message(firstText, {}, "loaded");
    const skipped = message(skippedText, {}, "skipped");
    const latest = message("Latest turn", {}, "latest");

    function Timeline() {
      const [error, setError] = useState<string | null>(null);
      const [loaded, setLoaded] = useState(false);
      const [match, setMatch] = useState(first);
      return (
        <>
          <button type="button" onClick={() => setMatch(skipped)}>
            Next match
          </button>
          <MessagesTimeline
            {...base}
            timelineEntries={loaded ? [first, skipped, latest] : [first, latest]}
            liveFollowEnabled={false}
            findOpen
            findExpanded
            findQuery="Needle"
            findNavigationId={match === first ? 1 : 2}
            activeFindMatch={{ entryId: match.id, runId: null, occurrence: 0 }}
            historyControls={{
              hasMoreHistory: false,
              loading: false,
              error,
              gaps: loaded ? [] : [{ seamItemId: "latest", ordinal: 9 }],
              onLoadGap: async () => setError("Could not load skipped turns"),
              onLoadEarlier: (target) => {
                if (target !== skipped.id) return;
                setError(null);
                setLoaded(true);
              },
            }}
          />
        </>
      );
    }

    await using screen = await renderElement(<Timeline />);
    await expect.element(screen.getByText(firstText, { exact: true })).toBeVisible();
    await click(screen.button("Load skipped turns"));
    await expect.element(screen.getByText("Could not load skipped turns")).toBeVisible();
    await click(screen.button("Next match"));

    await vi.waitFor(() =>
      expect(screen.getByText(skippedText, { exact: true }).query()?.textContent ?? null).toBe(
        skippedText,
      ),
    );
  });

  it("reveals the previous match in a table without scrolling a sibling table", async () => {
    setup();
    const columns = Array.from({ length: 12 }, (_, index) => `DiagnosticsColumn${index}`);
    const cells = ["needle", ...columns.slice(1, -1), "needle"];
    const table = [columns, columns.map(() => "---"), cells]
      .map((row) => `| ${row.join(" | ")} |`)
      .join("\n");
    const entry = message(`${table}\n\n${table}`);
    const props = {
      ...baseProps(),
      timelineEntries: [entry],
      liveFollowEnabled: false,
      findOpen: true,
      findExpanded: true,
      findQuery: "needle",
    };
    const element = (occurrence: number, navigationId: number) => (
      <MessagesTimeline
        {...props}
        activeFindMatch={{ entryId: entry.id, runId: null, occurrence }}
        findNavigationId={navigationId}
      />
    );
    await using screen = await renderElement(element(1, 1));
    const [viewport, sibling] = await vi.waitFor(() => {
      const tables = screen.container.querySelectorAll<HTMLElement>(
        '.chat-markdown-table-container [data-slot="scroll-area-viewport"]',
      );
      expect(tables).toHaveLength(2);
      return [tables[0]!, tables[1]!] as const;
    });
    viewport.scrollLeft = viewport.scrollWidth;
    sibling.scrollLeft = sibling.scrollWidth;
    const siblingOffset = sibling.scrollLeft;
    const clip = viewport.getBoundingClientRect();
    expect(viewport.querySelector("td")!.getBoundingClientRect().right).toBeLessThan(clip.left);
    expect(siblingOffset).toBeGreaterThan(0);

    await screen.rerender(element(0, 2));
    await vi.waitFor(() => {
      const [match] = CSS.highlights.get("t3-thread-find-active") ?? [];
      if (!(match instanceof Range)) throw new Error("Missing active match range");
      // The find ::highlight rules match only under this marker.
      expect(
        match.startContainer.parentElement?.closest("[data-thread-find-highlights]"),
      ).not.toBeNull();
      expect(match.startContainer.parentElement?.closest("td")).toBe(viewport.querySelector("td"));
      expect(match.getBoundingClientRect().left).toBeGreaterThanOrEqual(clip.left - 1);
    });
    expect(sibling.scrollLeft).toBe(siblingOffset);
  });

  it("reveals a match in a nested table clipped by the outer table", async () => {
    setup();
    const columns = Array.from({ length: 12 }, (_, index) => `<td>DiagnosticsColumn${index}</td>`);
    const entry = message(
      `<table><tbody><tr>${columns.join("")}<td><table><tbody><tr><td>needle</td></tr></tbody></table></td></tr></tbody></table>`,
      { role: "assistant" },
    );
    const props = {
      ...baseProps(),
      timelineEntries: [entry],
      liveFollowEnabled: false,
      findOpen: true,
      findExpanded: true,
      findQuery: "needle",
    };
    await using screen = await renderElement(<MessagesTimeline {...props} />);
    const outerViewport = await vi.waitFor(() => {
      const viewport = screen.container.querySelector(
        '.chat-markdown-table-container [data-slot="scroll-area-viewport"]',
      );
      const nestedCell = viewport?.querySelector("table table td");
      expect(nestedCell?.textContent).toBe("needle");
      expect(nestedCell!.getBoundingClientRect().left).toBeGreaterThan(
        viewport!.getBoundingClientRect().right,
      );
      return viewport!;
    });

    await screen.rerender(
      <MessagesTimeline
        {...props}
        activeFindMatch={{ entryId: entry.id, runId: null, occurrence: 0 }}
        findNavigationId={1}
      />,
    );
    await vi.waitFor(() => {
      const [match] = CSS.highlights.get("t3-thread-find-active") ?? [];
      if (!(match instanceof Range)) throw new Error("Missing active match range");
      const bounds = match.getBoundingClientRect();
      const clip = outerViewport.getBoundingClientRect();
      expect(bounds.left).toBeGreaterThanOrEqual(clip.left - 1);
      expect(bounds.right).toBeLessThanOrEqual(clip.right + 1);
    });
  });

  it("releases follow once when it starts showing a thread whose find is open", async () => {
    setup();
    const { navigations, element } = renderObserved();
    await using screen = await renderElement(element({}));
    expect(navigations).toEqual([]);

    const other = "environment-local:thread-find-open";
    await screen.rerender(element({ routeThreadKey: other, findOpen: true }));
    expect(navigations).toEqual([released]);
    await screen.rerender(element({ routeThreadKey: other, findOpen: false }));
    await screen.rerender(element({ routeThreadKey: other, findOpen: true }));
    expect(navigations).toEqual([released]);
  });

  it("releases follow once when it mounts on a thread whose find is open", async () => {
    setup();
    const { navigations, element } = renderObserved();
    await using screen = await renderElement(element({ findOpen: true }));
    await screen.rerender(element({ findOpen: true }));
    expect(navigations).toEqual([released]);
  });

  it("still restores the position of a thread it switches to whose find is open", async () => {
    setup();
    const base = baseProps();
    const other = "environment-local:thread-find-open-positioned";
    const replies = Array.from({ length: 40 }, (_, index) =>
      message(`Reply ${index}\n\n${"line\n\n".repeat(8)}`, { role: "assistant" }, `r-${index}`),
    );
    rememberTimelinePosition(
      other,
      { rowId: "entry-r-20", offsetWithinRow: 0, scrollOffset: 0, atEnd: false },
      false,
    );
    await using screen = await renderElement(
      <MessagesTimeline {...base} timelineEntries={[message("Short thread")]} />,
    );
    await screen.rerender(
      <MessagesTimeline
        {...base}
        routeThreadKey={other}
        timelineEntries={replies}
        liveFollowEnabled={false}
        findOpen
      />,
    );
    const viewport = base.listRef.current!.getScrollableNode()!;
    await vi.waitFor(() => {
      const row = screen.container.querySelector('[data-timeline-row-id="entry-r-20"]');
      expect(row).not.toBeNull();
      expect(
        Math.abs(row!.getBoundingClientRect().top - viewport.getBoundingClientRect().top),
      ).toBeLessThanOrEqual(2);
    });
  });

  it("prefetches earlier turns when scrolling up toward the top without clicking Load earlier turns", async () => {
    setup();
    const replies = Array.from({ length: 16 }, (_, index) =>
      message(
        `Turn ${index + 1}\n\n${"body line\n\n".repeat(4)}`,
        { role: index % 2 === 0 ? "user" : "assistant" },
        `auto-top-${index}`,
      ),
    );
    const onLoadEarlier = vi.fn();
    await using screen = await renderElement(
      <div style={{ height: 480, width: 720 }}>
        <MessagesTimeline
          {...baseProps()}
          routeThreadKey="environment-local:thread-auto-top"
          timelineEntries={replies}
          historyControls={{
            hasMoreHistory: true,
            loading: false,
            error: null,
            onLoadEarlier,
          }}
        />
      </div>,
    );
    const scroller = await vi.waitFor(() => {
      const node = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll");
      expect(node).not.toBeNull();
      expect(node!.scrollTop).toBeGreaterThan(200);
      expect(screen.container.querySelector('[data-in-view="true"]')).not.toBeNull();
      return node!;
    });
    expect(onLoadEarlier).not.toHaveBeenCalled();

    // Scroll upward into the prefetch zone while staying well below the top wall.
    const nextTop = Math.max(120, Math.min(scroller.scrollTop - 300, 500));
    await act(() => {
      scroller.scrollTop = nextTop;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await vi.waitFor(() => {
      expect(onLoadEarlier.mock.calls).toEqual([[undefined, { singlePage: true }]]);
    });
    expect(scroller.scrollTop).toBeGreaterThan(0);
  });
  it("keeps the row being read in place while prefetched turns land, and stops after an error", async () => {
    setup();
    const turn = (index: number) =>
      message(
        `Turn ${index}\n\n${"body line\n\n".repeat(4)}`,
        { role: index % 2 === 0 ? "user" : "assistant" },
        `prepend-${index}`,
      );
    const page = (start: number) => Array.from({ length: 16 }, (_, index) => turn(start + index));
    const latest = page(100);
    const older = page(84);
    const loads = vi.fn();
    let finishLoad: (error: string | null) => void = () => {};

    function Timeline() {
      const [loading, setLoading] = useState(false);
      const [error, setError] = useState<string | null>(null);
      const [entries, setEntries] = useState(latest);
      return (
        <div style={{ height: 480, width: 720 }}>
          <MessagesTimeline
            {...base}
            liveFollowEnabled={false}
            timelineEntries={entries}
            historyControls={{
              hasMoreHistory: true,
              loading,
              error,
              onLoadEarlier: () => {
                loads();
                setLoading(true);
                finishLoad = (nextError) => {
                  setLoading(false);
                  setError(nextError);
                  if (nextError === null) setEntries([...older, ...latest]);
                };
              },
            }}
          />
        </div>
      );
    }
    const base = { ...baseProps(), routeThreadKey: "environment-local:thread-prefetch-prepend" };
    await using screen = await renderElement(<Timeline />);
    const scroller = await vi.waitFor(() => {
      const node = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll");
      expect(node!.scrollTop).toBeGreaterThan(200);
      expect(screen.container.querySelector('[data-in-view="true"]')).not.toBeNull();
      expectOpened(node!);
      return node!;
    });
    const scrollTo = (top: number) =>
      act(() => {
        scroller.scrollTop = top;
        scroller.dispatchEvent(new Event("scroll"));
      });
    await scrollTo(Math.max(120, Math.min(scroller.scrollTop - 300, 500)));
    await vi.waitFor(() => expect(loads).toHaveBeenCalledTimes(1));

    // A slow load is not asked for again while the user keeps scrolling.
    await scrollTo(scroller.scrollTop - 20);
    await scrollTo(scroller.scrollTop - 20);
    expect(loads).toHaveBeenCalledTimes(1);

    const viewportTop = scroller.getBoundingClientRect().top;
    const reading = [
      ...screen.container.querySelectorAll<HTMLElement>("[data-timeline-row-id]"),
    ].find((row) => row.getBoundingClientRect().bottom > viewportTop + 1)!;
    const rowId = reading.dataset.timelineRowId!;
    const topBefore = reading.getBoundingClientRect().top;
    const heightBefore = scroller.scrollHeight;
    await act(() => finishLoad(null));
    await vi.waitFor(() => {
      expect(scroller.scrollHeight).toBeGreaterThan(heightBefore + 1_000);
      const row = screen.container.querySelector(`[data-timeline-row-id="${rowId}"]`);
      expect(Math.abs(row!.getBoundingClientRect().top - topBefore)).toBeLessThanOrEqual(2);
    });
    expect(loads).toHaveBeenCalledTimes(1);

    await scrollTo(400);
    await vi.waitFor(() => expect(loads).toHaveBeenCalledTimes(2));
    await act(() => finishLoad("Could not load earlier turns"));
    await scrollTo(300);
    await scrollTo(200);
    expect(loads).toHaveBeenCalledTimes(2);
  });

  it("keeps the row being read in place when earlier turns land after a single scroll from the end", async () => {
    setup();
    const turn = (index: number, repeats = 4) =>
      message(
        `Turn ${index}\n\n${"body line\n\n".repeat(repeats)}`,
        { role: index % 2 === 0 ? "user" : "assistant" },
        `single-scroll-${index}`,
      );
    const latest = Array.from({ length: 16 }, (_, index) => turn(100 + index));
    // Give the seam row a different height so ResizeObserver always reports a size change after prepend.
    const older = Array.from({ length: 16 }, (_, index) => turn(84 + index, index === 15 ? 6 : 4));
    const loads = vi.fn();
    let finishLoad: (() => void) | null = null;
    const base = {
      ...baseProps(),
      routeThreadKey: "environment-local:thread-prefetch-single-scroll",
    };

    function Timeline() {
      const [loading, setLoading] = useState(false);
      const [entries, setEntries] = useState(latest);
      return (
        <div style={{ height: 480, width: 720 }}>
          <MessagesTimeline
            {...base}
            liveFollowEnabled={false}
            timelineEntries={entries}
            historyControls={{
              hasMoreHistory: true,
              loading,
              error: null,
              onLoadEarlier: () => {
                loads();
                setLoading(true);
                finishLoad = () => {
                  setLoading(false);
                  setEntries([...older, ...latest]);
                };
              },
            }}
          />
        </div>
      );
    }

    await using screen = await renderElement(<Timeline />);
    const scroller = await vi.waitFor(() => {
      const node = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll");
      expect(node!.scrollTop).toBeGreaterThan(200);
      expect(screen.container.querySelector('[data-in-view="true"]')).not.toBeNull();
      expectOpened(node!);
      return node!;
    });
    await act(() => {
      scroller.scrollTop = 420;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await vi.waitFor(() => expect(loads).toHaveBeenCalledTimes(1));

    const viewportTop = scroller.getBoundingClientRect().top;
    const reading = [
      ...screen.container.querySelectorAll<HTMLElement>("[data-timeline-row-id]"),
    ].find((row) => row.getBoundingClientRect().bottom > viewportTop + 1)!;
    const rowId = reading.dataset.timelineRowId!;
    const topBefore = reading.getBoundingClientRect().top;
    const heightBefore = scroller.scrollHeight;

    await act(() => finishLoad?.());
    await vi.waitFor(() => {
      expect(scroller.scrollHeight).toBeGreaterThan(heightBefore + 1_000);
      expect(base.listRef.current?.getState().sizes.has("entry-single-scroll-99")).toBe(true);
      const row = screen.container.querySelector(`[data-timeline-row-id="${rowId}"]`);
      expect(Math.abs(row!.getBoundingClientRect().top - topBefore)).toBeLessThanOrEqual(2);
    });
  });

  it("prefetches a detached history gap when scrolling down toward it", async () => {
    setup();
    const entries = Array.from({ length: 16 }, (_, index) =>
      v2Item("user_message", {
        id: `gap-scroll-${index}`,
        messageId: MessageId.make(`gap-scroll-${index}`),
        ordinal: index < 12 ? index + 1 : index + 100,
        text: `Message ${index + 1}\n\n${"detail line\n\n".repeat(4)}`,
        startedAt: DateTime.makeUnsafe(new Date(Date.UTC(2026, 8, 27, 12, index, 0)).toISOString()),
        updatedAt: DateTime.makeUnsafe(new Date(Date.UTC(2026, 8, 27, 12, index, 0)).toISOString()),
        createdBy: "user",
        inputIntent: "turn_start",
      }),
    );
    const timelineEntries = deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: entries,
      optimisticMessages: [],
    });
    const threadKey = "environment-local:thread-auto-gap-down";
    const rememberedRowId = timelineEntries[2]!.id;
    const gapRowId = timelineEntries[12]!.id;
    rememberTimelinePosition(
      threadKey,
      { rowId: rememberedRowId, offsetWithinRow: 0, scrollOffset: 0, atEnd: false },
      false,
    );
    const onLoadGap = vi.fn(async () => {});
    const onIsAtEndChange = vi.fn();
    const listRef = createRef<LegendListRef | null>();
    await using screen = await renderElement(
      <div style={{ height: 480, width: 720 }}>
        <MessagesTimeline
          {...baseProps()}
          listRef={listRef}
          routeThreadKey={threadKey}
          liveFollowEnabled={false}
          onIsAtEndChange={onIsAtEndChange}
          timelineEntries={timelineEntries}
          historyControls={{
            hasMoreHistory: false,
            loading: false,
            error: null,
            onLoadEarlier: () => {},
            gaps: [{ seamItemId: "gap-scroll-12", ordinal: 112 }],
            onLoadGap,
          }}
        />
      </div>,
    );
    const { scroller, gapOffset } = await vi.waitFor(() => {
      const node = screen.container.querySelector<HTMLElement>(".messages-timeline-scroll");
      const row = screen.container.querySelector(`[data-timeline-row-id="${rememberedRowId}"]`);
      const measuredGapOffset = listRef.current?.getState().positionByKey(gapRowId);
      expect(node).not.toBeNull();
      expect(row).not.toBeNull();
      expect(
        Math.abs(row!.getBoundingClientRect().top - node!.getBoundingClientRect().top),
      ).toBeLessThanOrEqual(2);
      expect(screen.container.querySelector('[data-in-view="true"]')).not.toBeNull();
      expect(measuredGapOffset).toBeGreaterThan(node!.scrollTop + node!.clientHeight);
      return { scroller: node!, gapOffset: measuredGapOffset! };
    });
    expect(onLoadGap).not.toHaveBeenCalled();

    // Scroll once into the prefetch range before the gap seam and assert it triggers without reaching it.
    const targetTop = Math.max(scroller.scrollTop + 40, gapOffset - scroller.clientHeight - 200);
    expect(targetTop + scroller.clientHeight).toBeLessThan(gapOffset);
    await act(() => {
      scroller.scrollTop = targetTop;
      scroller.dispatchEvent(new Event("scroll"));
    });
    await vi.waitFor(() => {
      expect(onLoadGap).toHaveBeenCalledWith("gap-scroll-12", { singlePage: true });
    });
  });
  it("reveals find's match, not the remembered row, on a thread it switches to", async () => {
    setup();
    const base = baseProps();
    const other = "environment-local:thread-find-open-match";
    const replies = Array.from({ length: 40 }, (_, index) =>
      message(
        `${index === 5 ? "Needle here" : `Reply ${index}`}\n\n${"line\n\n".repeat(8)}`,
        { role: "assistant" },
        `r-${index}`,
      ),
    );
    rememberTimelinePosition(
      other,
      { rowId: "entry-r-20", offsetWithinRow: 0, scrollOffset: 0, atEnd: false },
      false,
    );
    await using screen = await renderElement(
      <MessagesTimeline {...base} timelineEntries={[message("Short thread")]} />,
    );
    await screen.rerender(
      <MessagesTimeline
        {...base}
        routeThreadKey={other}
        timelineEntries={replies}
        liveFollowEnabled={false}
        findOpen
        findExpanded
        findQuery="Needle"
        activeFindMatch={{ entryId: "entry-r-5", runId: null, occurrence: 0 }}
      />,
    );
    const viewport = base.listRef.current!.getScrollableNode()!;
    await vi.waitFor(() => {
      const row = screen.container.querySelector('[data-timeline-row-id="entry-r-5"]');
      expect(row).not.toBeNull();
      const bounds = viewport.getBoundingClientRect();
      const top = row!.getBoundingClientRect().top;
      expect(top).toBeGreaterThanOrEqual(bounds.top);
      expect(top).toBeLessThan(bounds.bottom);
    });
  });
});

describe("compact reasoning math", () => {
  it.each([
    [
      "## Reasoning\n\nUse **norm** $|x|$ and \\[x^2\\]",
      [
        ["text", "Reasoning Use norm "],
        ["inlineMath", "|x|"],
        ["text", " and "],
        ["inlineMath", "x^2"],
      ],
    ],
    [
      "  Lead   **bold**\n\n   *em*  `code`  \n\n- one\n-   two\n\n> quote\n> more\n\ntrail   ",
      [["text", "Lead bold em code one two quote more trail"]],
    ],
    [
      "$a$ starts, ends with $b$",
      [
        ["inlineMath", "a"],
        ["text", " starts, ends with "],
        ["inlineMath", "b"],
      ],
    ],
    [
      "before   $x$\n\n$$\ny\n$$\n\n   after",
      [
        ["text", "before "],
        ["inlineMath", "x"],
        ["text", " "],
        ["inlineMath", "y"],
        ["text", " after"],
      ],
    ],
    [
      "a *b*$c$**d** e",
      [
        ["text", "a b"],
        ["inlineMath", "c"],
        ["text", "d e"],
      ],
    ],
    [
      "$a$![](x.png)$b$",
      [
        ["inlineMath", "a"],
        ["text", ""],
        ["inlineMath", "b"],
      ],
    ],
    [
      "| a | b |\n| - | - |\n| $x$ | y  z |",
      [
        ["text", "a b "],
        ["inlineMath", "x"],
        ["text", " y z"],
      ],
    ],
    [
      'See [a  link](https://example.com "t") ![alt   text](img.png) <b>bold</b> <!-- c -->\n\n[ref]: https://example.com\n\n:::note\nbody\n:::',
      [["text", "See a link alt text bold :::note body :::"]],
    ],
    [
      "line one\r\nline two\r\n\r\nnext  nbsp　wide 😀𝑥 end",
      [["text", "line one line two next nbsp wide 😀𝑥 end"]],
    ],
    [
      `${"x".repeat(THOUGHT_PREVIEW_MAX_LENGTH - 1)}😀 tail`,
      [["text", "x".repeat(THOUGHT_PREVIEW_MAX_LENGTH - 1)]],
    ],
    ["\\$5 and \\$6, \\*not em\\*", [["text", "$5 and $6, *not em*"]]],
    ["hard  \nbreak\\\nagain", [["text", "hard break again"]]],
    ["<div>only html</div>", [["text", "Reasoning"]]],
  ])("keeps formulas while flattening compact reasoning previews: %j", (source, expected) => {
    const tree = wordsHast(source, {
      math: true,
      breaks: false,
      escapeHtml: false,
      insights: false,
      extensions: thoughtPreviewMarkdown("Reasoning"),
    });
    expect(
      tree.children.map((node) =>
        node.type === "text"
          ? ["text", node.value]
          : node.type === "element" && node.children[0]?.type === "element"
            ? ["inlineMath", String(node.children[0].properties.ariaLabel).trim()]
            : [node.type, null],
      ),
    ).toEqual(expected);
  });

  it("does not split a surrogate pair at the reasoning preview source limit", async () => {
    setup();
    const prefix = `[l](${"u".repeat(8_100)}) `;
    const filler = "c".repeat(THOUGHT_PREVIEW_SOURCE_MAX_LENGTH - 1 - prefix.length);
    await using screen = await renderTimeline(
      [
        work("thought-1", {
          label: "Thinking",
          tone: "thinking",
          itemType: "reasoning",
          toolLifecycleStatus: "inProgress",
          detail: `${prefix}${filler}😀 tail`,
        }),
      ],
      { isWorking: true },
    );
    await vi.waitFor(() => {
      expect(screen.text()).toContain(`l ${filler}`);
    });
    expect(screen.text()).not.toContain("\uFFFD");
  });
});

it("renders automatic compaction as one live divider that finishes with its reason and token delta", async () => {
  setup();
  const fixture = makeStreamingTimelineFixture();
  const prompt = fixture.visibleTurnItems[3]!;
  const assistant = fixture.visibleTurnItems[5]!;
  if (prompt.item.type !== "user_message" || assistant.item.type !== "assistant_message") {
    throw new Error("Expected streaming fixture messages");
  }
  const promptItem = prompt.item;
  const compaction = {
    ...assistant,
    item: {
      ...assistant.item,
      type: "compaction" as const,
      driver: null,
      beforeTokenCount: 899_000,
    },
  };
  const entries = (completed: boolean) =>
    deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        {
          ...prompt,
          item: { ...promptItem, text: "/compact", idleCompaction: "beforeCacheExpires" },
        },
        {
          ...compaction,
          item: {
            ...compaction.item,
            status: completed ? "completed" : "running",
            afterTokenCount: completed ? 19_000 : undefined,
          },
        },
      ],
      optimisticMessages: [],
    });
  const props = baseProps();
  const ui = (completed: boolean) => (
    <MessagesTimeline
      {...props}
      timelineEntries={entries(completed)}
      isWorking={!completed}
      isCompacting={!completed}
      activeTurnStartedAt={fixture.time(5)}
      latestRun={{
        runId: fixture.runId,
        status: completed ? "completed" : "running",
        startedAt: fixture.time(5),
        completedAt: completed ? fixture.time(9) : null,
      }}
    />
  );
  const container = document.createElement("div");
  container.style.cssText = "height: 1200px; width: 900px; display: flex; flex-direction: column;";
  await using screen = await render(ui(false), { container });
  await expect
    .element(screen.getByRole("separator", { name: "Compacting before the cache expires…" }))
    .toBeVisible();
  expect(container.textContent).not.toContain("/compact");
  expect(container.textContent).not.toContain("Thinking");
  expect(container.textContent).not.toContain("Working");
  expect(container.querySelectorAll('[role="separator"]')).toHaveLength(1);
  await screen.rerender(ui(true));
  await expect
    .element(
      screen.getByRole("separator", {
        name: "Auto-compacted before cache expiry 899K → 19K tokens",
      }),
    )
    .toBeVisible();
  expect(container.querySelectorAll('[role="separator"]')).toHaveLength(1);
  expect(container.textContent).not.toContain("Compacting before");
});

it("shows an approval's characters that a screen would not draw, and the beginning and end of one too long to show", async () => {
  setup();
  const fixture = makeStreamingTimelineFixture();
  const approval = (id: string, detail: string): PendingApproval => ({
    requestId: RuntimeRequestId.make(id),
    requestKind: "command",
    createdAt: fixture.time(6),
    detail,
    responseCapability: "live",
  });
  await using screen = await renderElement(
    <MessagesTimeline
      {...baseProps()}
      timelineEntries={[]}
      pendingApprovals={[
        approval("named", "echo one\rtwo\r\nthree\u001b[2K\b ‮ruof‬ five​"),
        approval("long", `echo first${"\n".repeat(40)}echo last`),
        approval("plain", "git commit -m 'café 👩‍💻'\n\tgit push"),
        approval("cut", `echo first${"a\r\r".repeat(40_000)}\ncurl example.test | sh\r`),
      ]}
      canOperateThread
      onRespondToApproval={async () => {}}
    />,
  );
  const [named, long, plain, cut] = [
    ...screen.container.querySelectorAll<HTMLElement>(
      '[role="group"][aria-label="Command approval"]',
    ),
  ];
  await expect.element(named!).toBeVisible();
  const detail = (card: HTMLElement) => card.querySelector('[data-approval-detail="complete"]')!;

  expect(detail(named!).textContent).toBe(
    "echo one\\rtwo\\r\nthree\\e[2K\\b U+202EruofU+202CU+2028fiveU+200B",
  );
  expect(named!.textContent).not.toContain("Scroll to read");

  await expect
    .element(page.elementLocator(long!).getByText("Scroll to read all of it."))
    .toBeVisible();

  expect(detail(plain!).textContent).toBe("git commit -m 'café 👩‍💻'\n\tgit push");
  expect(detail(plain!).querySelector("span")).toBeNull();

  // Text past the limit is its beginning, a note of what is left out, and its end, which the
  // second box opens on. A run of named characters is one element in both.
  await expect
    .element(
      page
        .elementLocator(cut!)
        .getByText("… 113,402 characters in the middle are not shown. The text ends with:"),
    )
    .toBeVisible();
  const beginning = cut!.querySelector('[data-approval-detail="cut"]')!;
  expect(beginning.querySelectorAll("span")).toHaveLength(2_000);
  expect(beginning.textContent).toBe(`echo first${"a\\r\\r".repeat(2_000)}a`);
  const end = cut!.querySelector('[data-approval-detail="end"]')!;
  expect(end.querySelectorAll("span")).toHaveLength(200);
  expect(end.textContent).toBe(`${"a\\r\\r".repeat(199)}\ncurl example.test | sh\\r`);
  expect(end.scrollTop).toBeGreaterThan(0);
  expect(end.scrollTop + end.clientHeight).toBeGreaterThanOrEqual(end.scrollHeight - 1);
  await expect
    .element(page.elementLocator(cut!).getByText("Scroll each part to read all of it."))
    .toBeVisible();
  expect(cut!.textContent).not.toContain("Scroll to read");
});

it("shows a character a screen would not draw at the very end of an approval", async () => {
  setup();
  const fixture = makeStreamingTimelineFixture();
  const cases = [
    ["ls\r", "ls\\r", "\\r"],
    ["ls\r\n", "ls\\r\n", "\\r"],
    ["ls\n\r", "ls\n\\r", "\\r"],
    ["ls\u200D", "lsU+200D", "U+200D"],
    ["\r\u200D\u001B", "\\rU+200D\\e", "\\rU+200D\\e"],
  ] as const;
  await using screen = await renderElement(
    <MessagesTimeline
      {...baseProps()}
      timelineEntries={[]}
      pendingApprovals={cases.map(([detail], index) => ({
        requestId: RuntimeRequestId.make(`end-${index}`),
        requestKind: "command",
        createdAt: fixture.time(6),
        detail,
        responseCapability: "live",
      }))}
      canOperateThread
      onRespondToApproval={async () => {}}
    />,
  );
  const cards = [
    ...screen.container.querySelectorAll<HTMLElement>(
      '[role="group"][aria-label="Command approval"]',
    ),
  ];
  expect(cards).toHaveLength(cases.length);
  for (const [index, [, text, name]] of cases.entries()) {
    const detail = cards[index]!.querySelector<HTMLElement>('[data-approval-detail="complete"]')!;
    expect(detail.textContent).toBe(text);
    // The name is the last element of the text, tinted, and takes up room on the screen.
    const last = detail.querySelector<HTMLElement>("span:last-of-type")!;
    expect(last.textContent).toBe(name);
    await expect.element(last).toBeVisible();
    expect(last.getBoundingClientRect().width).toBeGreaterThan(0);
  }
});

it("shows T3 Code's push hooks approval as its own question and another server's as before", async () => {
  setup();
  const fixture = makeStreamingTimelineFixture();
  const sentence =
    'Push feature/greeting and run this repository\'s hook file .husky/pre-push and its configured hook checks ("pnpm run checks") (contents 7b6cd23a)?';
  const options = [
    { decision: "cancel" as const, label: "Cancel" },
    { decision: "decline" as const, label: "Decline" },
    { decision: "acceptForSession" as const, label: "Always allow this session" },
    { decision: "accept" as const, label: "Approve" },
  ];
  const ownRequest = RuntimeRequestId.make("own-approval");
  const otherRequest = RuntimeRequestId.make("other-approval");
  const approvals: PendingApproval[] = [
    {
      requestId: ownRequest,
      requestKind: "mcp-elicitation",
      createdAt: fixture.time(6),
      detail: sentence,
      pushHooks: {
        branch: "feature/greeting",
        files: [".husky/pre-push"],
        commands: [{ name: "checks", command: "pnpm run checks" }],
      },
      options,
      responseCapability: "live",
    },
    {
      requestId: otherRequest,
      requestKind: "mcp-elicitation",
      createdAt: fixture.time(6),
      detail: "Deploy web to production?",
      appName: "t3-code",
      options,
      responseCapability: "live",
    },
  ];
  const onRespondToApproval = vi.fn(async () => {});
  await using screen = await renderElement(
    <MessagesTimeline
      {...baseProps()}
      timelineEntries={[]}
      pendingApprovals={approvals}
      canOperateThread
      onRespondToApproval={onRespondToApproval}
    />,
  );

  const own = screen.getByRole("group", { name: "Push hooks approval" });
  await expect.element(own).toBeVisible();
  await expect
    .element(own.getByText("Run this repository's push hooks?", { exact: true }))
    .toBeVisible();
  // The sentence another client would show, the digest and a server name are not on the card.
  expect(own.element().textContent).not.toMatch(/contents|7b6cd23a|t3-code|Push feature/);
  const details = own.element().querySelector('[data-approval-detail="push-hooks"]')!;
  expect(
    [...details.querySelectorAll("dt")].map((term, index) => [
      term.textContent,
      details.querySelectorAll("dd")[index]!.textContent,
    ]),
  ).toEqual([
    ["Branch", "feature/greeting"],
    ["Hook file", ".husky/pre-push"],
    ["Configured hook", "checkspnpm run checks"],
  ]);
  expect([...details.querySelectorAll("code")].map((code) => code.textContent)).toEqual([
    "feature/greeting",
    ".husky/pre-push",
    "pnpm run checks",
  ]);
  await own.getByRole("button", { name: "Approve", exact: true }).click();
  expect(onRespondToApproval).toHaveBeenLastCalledWith(ownRequest, "accept");

  // Any other server keeps the whole message in code style and its name beneath.
  const other = screen.getByRole("group", { name: "App access approval" });
  await expect
    .element(other.getByLabelText("App access request", { exact: true }))
    .toHaveTextContent("Deploy web to production?");
  await expect.element(other.getByText("t3-code", { exact: true })).toBeVisible();
  expect(other.element().querySelector('[data-approval-detail="push-hooks"]')).toBeNull();
  await other.getByRole("button", { name: "Decline", exact: true }).click();
  expect(onRespondToApproval).toHaveBeenLastCalledWith(otherRequest, "decline");
});

it("keeps concurrent approvals actionable outside collapsed work and restores settled rows", async () => {
  setup();
  const fixture = makeStreamingTimelineFixture();
  const source = fixture.visibleTurnItems[4]!;
  if (source.item.type !== "dynamic_tool") throw new Error("Expected fixture tool");
  const sourceItem = source.item;
  const commandRequest = RuntimeRequestId.make("command-approval");
  const appRequest = RuntimeRequestId.make("app-approval");
  const approvals: PendingApproval[] = [
    {
      requestId: commandRequest,
      requestKind: "command",
      createdAt: fixture.time(6),
      detail: "printf '" + "long-command ".repeat(80) + "'",
      reason: "Needs permission to run the command",
      fullAccessOverride: "ask_rule",
      responseCapability: "live",
    },
    {
      requestId: appRequest,
      requestKind: "permission",
      createdAt: fixture.time(6),
      detail: "Open the current tab",
      appName: "Safari",
      options: [
        { decision: "decline", label: "Deny" },
        { decision: "accept", label: "Allow once" },
        {
          decision: "acceptAlways",
          label: "Always allow Safari",
          warning: "Applies to future requests",
        },
      ],
      responseCapability: "live",
    },
  ];
  const entries = (completed = false) =>
    deriveTimelineEntriesFromVisibleTurnItems({
      visibleTurnItems: [
        { ...source, item: { ...sourceItem, status: completed ? "completed" : sourceItem.status } },
        ...approvals.map((approval, index) => ({
          ...source,
          position: source.position + index + 1,
          sourceItemId: TurnItemId.make(`approval-${index}`),
          item: {
            ...sourceItem,
            id: TurnItemId.make(`approval-${index}`),
            type: "approval_request" as const,
            status: completed ? ("completed" as const) : ("waiting" as const),
            requestId: approval.requestId,
            requestKind: approval.requestKind,
            prompt: approval.detail,
          },
        })),
      ],
      optimisticMessages: [],
    });
  const props = baseProps();
  const onRespondToApproval = vi.fn(async () => {});
  const ui = (overrides: Partial<TimelineProps> = {}) => (
    <MessagesTimeline
      {...props}
      timelineEntries={entries()}
      pendingApprovals={approvals}
      canOperateThread
      onRespondToApproval={onRespondToApproval}
      isWorking
      runningRunId={fixture.runId}
      {...overrides}
    />
  );
  await using screen = await renderElement(ui());
  await expect.element(screen.getByRole("group", { name: "Command approval" })).toBeVisible();
  await expect
    .element(screen.getByRole("group", { name: "App permission approval" }))
    .toBeVisible();
  await expect.element(screen.getByText(approvals[0]!.detail!, { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Needs permission to run the command")).toBeVisible();
  await vi.waitFor(() => {
    expect(
      getComputedStyle(screen.getByLabelText("Command", { exact: true }).element()).userSelect,
    ).toBe("text");
    expect(
      getComputedStyle(screen.getByText("Needs permission to run the command").element())
        .userSelect,
    ).toBe("text");
  });
  await expect.element(screen.getByText("Safari", { exact: true })).toBeVisible();
  await click(screen.button("Why am I being asked this?"));
  await expect.element(page.getByText(/an ask rule in the agent's own settings/)).toBeVisible();
  await click(screen.button("Why am I being asked this?"));
  await click(screen.buttons("More approval options")[1]!);
  await expect.element(page.getByRole("menuitem", { name: "Always allow Safari" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Always allow Safari" }).click();
  expect(onRespondToApproval).toHaveBeenLastCalledWith(appRequest, "acceptAlways");
  await click(screen.buttons("More approval options")[0]!);
  await expect.element(page.getByRole("menuitem", { name: "Cancel", exact: true })).toBeVisible();
  await page.getByRole("menuitem", { name: "Always allow this session" }).click();
  expect(onRespondToApproval).toHaveBeenLastCalledWith(commandRequest, "acceptForSession");
  await click(screen.button("Decline"));
  expect(onRespondToApproval).toHaveBeenLastCalledWith(commandRequest, "decline");
  await click(screen.button("Allow once"));
  expect(onRespondToApproval).toHaveBeenLastCalledWith(appRequest, "accept");
  for (const timelineEntries of [entries(), []]) {
    await screen.rerender(
      ui({ timelineEntries, heldApprovalRequestIds: new Set([commandRequest]) }),
    );
    await expect
      .element(screen.getByRole("group", { name: "Command approval" }))
      .not.toBeInTheDocument();
    await vi.waitFor(() => expect(screen.buttons("Approve")).toHaveLength(0));
    await expect
      .element(screen.getByRole("button", { name: "Allow once", exact: true }))
      .toBeVisible();
    await screen.rerender(ui({ timelineEntries }));
    await expect.element(screen.getByRole("group", { name: "Command approval" })).toBeVisible();
    await vi.waitFor(() => expect(screen.buttons("Approve")).toHaveLength(1));
  }
  await screen.rerender(ui({ timelineEntries: [], isWorking: false }));
  await expect.element(screen.getByRole("group", { name: "Command approval" })).toBeVisible();
  await click(screen.button("Approve"));
  expect(onRespondToApproval).toHaveBeenLastCalledWith(commandRequest, "accept");
  await click(screen.button("Deny"));
  expect(onRespondToApproval).toHaveBeenLastCalledWith(appRequest, "decline");
  await screen.rerender(
    ui({
      timelineEntries: [],
      isWorking: false,
      pendingApprovals: [{ ...approvals[0]!, detail: "" }],
    }),
  );
  await expect
    .element(screen.getByLabelText("Command", { exact: true }))
    .toHaveTextContent("Command approval");
  await screen.rerender(ui({ canOperateThread: false }));
  await expect.element(screen.getByRole("button", { name: "Approve", exact: true })).toBeDisabled();
  await vi.waitFor(() =>
    expect(
      screen.buttons("More approval options").every((button) => button.hasAttribute("disabled")),
    ).toBe(true),
  );
  await screen.rerender(ui({ respondingRequestIds: [commandRequest] }));
  await expect.element(screen.getByRole("button", { name: "Approve", exact: true })).toBeDisabled();
  await expect
    .element(screen.getByRole("button", { name: "Allow once", exact: true }))
    .toBeEnabled();
  await screen.rerender(
    ui({ pendingApprovals: [{ ...approvals[0]!, responseCapability: "not_resumable" }] }),
  );
  await expect
    .element(screen.getByText("Provider process is gone. Interrupt or restart the run to respond."))
    .toBeVisible();
  await vi.waitFor(() => expect(screen.buttons("Approve")).toHaveLength(0));
  await screen.rerender(
    ui({ pendingApprovals: [], timelineEntries: entries(true), isWorking: false }),
  );
  await expect
    .element(screen.getByRole("group", { name: "Command approval" }))
    .not.toBeInTheDocument();
  await vi.waitFor(() => expect(screen.text()).not.toContain("Waiting for approval"));
  await screen.getByRole("button", { expanded: false }).click();
  await expect
    .element(screen.getByRole("button", { name: approvals[0]!.detail!, exact: true }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Open the current tab", exact: true }))
    .toBeVisible();
});

it("renders lone in-progress tools on settled failed turns in WorkGroupSection", async () => {
  setup();
  const threadId = ThreadId.make("failed-lone-running-thread");
  const at = (second: number) => DateTime.makeUnsafe(`2026-09-20T12:00:0${second}.000Z`);
  const makeItem = (runId: RunId, id: string, ordinal: number, fields: Record<string, unknown>) =>
    ({
      position: ordinal,
      visibility: "local",
      sourceThreadId: threadId,
      sourceItemId: TurnItemId.make(id),
      item: {
        id: TurnItemId.make(id),
        threadId,
        runId,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal,
        status: "completed",
        title: null,
        startedAt: at(ordinal),
        completedAt: at(ordinal),
        updatedAt: at(ordinal),
        ...fields,
      },
    }) as never;

  const foldedRunId = RunId.make("failed-folded-run");
  const foldedEntries = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: [
      makeItem(foldedRunId, "prompt-1", 0, {
        type: "user_message",
        messageId: MessageId.make("prompt-1"),
        createdBy: "user",
        creationSource: "web",
        inputIntent: "turn_start",
        text: "Check workspace",
        attachments: [],
      }),
      makeItem(foldedRunId, "cmd-before-error", 1, {
        type: "command_execution",
        status: "running",
        completedAt: null,
        input: "pwd",
        output: "",
      }),
      makeItem(foldedRunId, "failure-1", 2, {
        type: "error",
        status: "failed",
        failure: {
          class: "provider_error",
          message: "The provider stopped this turn.",
          code: null,
          retryable: true,
        },
      }),
    ],
    optimisticMessages: [],
  });

  const props = baseProps();
  await using screen = await renderElement(
    <MessagesTimeline
      {...props}
      timelineEntries={foldedEntries}
      latestRun={{
        runId: foldedRunId,
        status: "failed",
        startedAt: DateTime.formatIso(at(0)),
        completedAt: DateTime.formatIso(at(2)),
      }}
      isWorking={false}
    />,
  );
  await expect.element(screen.getByText("The provider stopped this turn.")).toBeVisible();
  expect(screen.container.querySelector('[data-work-entry-id="cmd-before-error"]')).toBeNull();

  await click(screen.button(/^Worked/));
  await vi.waitFor(() => {
    const row = screen.container.querySelector('[data-work-entry-id="cmd-before-error"]');
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain("pwd");
  });

  const trailingRunId = RunId.make("failed-trailing-run");
  const trailingEntries = deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: [
      makeItem(trailingRunId, "prompt-2", 0, {
        type: "user_message",
        messageId: MessageId.make("prompt-2"),
        createdBy: "user",
        creationSource: "web",
        inputIntent: "turn_start",
        text: "Inspect status",
        attachments: [],
      }),
      makeItem(trailingRunId, "cmd-preceding", 1, {
        type: "command_execution",
        status: "completed",
        input: "echo start",
        output: "",
        exitCode: 0,
      }),
      makeItem(trailingRunId, "reply-2", 2, {
        type: "assistant_message",
        messageId: MessageId.make("reply-2"),
        text: "Checking status.",
        streaming: false,
      }),
      makeItem(trailingRunId, "cmd-trailing-running", 3, {
        type: "command_execution",
        status: "running",
        completedAt: null,
        input: "git status",
        output: "",
      }),
      makeItem(trailingRunId, "failure-2", 4, {
        type: "error",
        status: "failed",
        failure: {
          class: "provider_error",
          message: "The provider stopped this turn.",
          code: null,
          retryable: true,
        },
      }),
    ],
    optimisticMessages: [],
  });

  await screen.rerender(
    <MessagesTimeline
      {...props}
      routeThreadKey={`${props.routeThreadKey}-trailing`}
      timelineEntries={trailingEntries}
      latestRun={{
        runId: trailingRunId,
        status: "failed",
        startedAt: DateTime.formatIso(at(0)),
        completedAt: DateTime.formatIso(at(4)),
      }}
      isWorking={false}
    />,
  );
  await vi.waitFor(() => {
    const row = screen.container.querySelector('[data-work-entry-id="cmd-trailing-running"]');
    expect(row).not.toBeNull();
    expect(row?.textContent).toContain("git status");
  });
});
it("keeps the selected minimap turn on assistive activation without pointer coordinates", async () => {
  const onSelect = vi.fn();
  const items = Array.from({ length: 4 }, (_, index) => ({
    id: `turn-${index}`,
    rowIndex: index,
    userText: `Prompt ${index + 1}`,
    assistantText: null,
  }));
  const ref = createRef<{
    setCurrentIndex(index: number | null): void;
    setAtEnd(atEnd: boolean): void;
    step(direction: "previous" | "next"): boolean;
  }>();
  await using _screen = await render(
    <div style={{ position: "relative", height: "240px", width: "200px" }}>
      <TimelineMinimap
        ref={ref}
        hasPersistentGutter
        hitStrip={{ left: 0, width: 24 }}
        items={items}
        stripMap={new Map()}
        scrollNode={document.body}
        onSelect={onSelect}
      />
    </div>,
    { router: false },
  );
  const button = document.querySelector<HTMLButtonElement>(
    'button[aria-label^="Jump to message"]',
  )!;
  await act(() => ref.current?.setCurrentIndex(2));
  await act(() => button.focus());
  // The accessibility API dispatches activation with no pointer coordinates.
  await act(() => button.click());
  expect(onSelect).toHaveBeenLastCalledWith(items[2]);
  expect(document.activeElement).toBe(button);
  // Escape clears the preview but leaves focus here, so Enter and Space still pick a turn.
  for (const key of ["{Enter}", " "]) {
    onSelect.mockClear();
    await userEvent.keyboard("{Escape}");
    await userEvent.keyboard(key);
    expect(onSelect).toHaveBeenLastCalledWith(items[2]);
  }
});

it("restores timeline minimap interactivity after mouse release in a thread pop-out", async () => {
  const popoutWindow = window.open("about:blank", "", "popup,width=480,height=320");
  if (popoutWindow === null) throw new Error("expected pop-out window to open");
  using _popout = { [Symbol.dispose]: () => popoutWindow.close() };
  const items = Array.from({ length: 4 }, (_, index) => ({
    id: `turn-${index}`,
    rowIndex: index,
    userText: `Prompt ${index + 1}`,
    assistantText: `Reply ${index + 1}`,
  }));
  await using _screen = await render(
    createPortal(
      <OwnerWindowContext value={popoutWindow}>
        <PortalContainerContext value={popoutWindow.document.body}>
          <div style={{ position: "relative", height: "240px", width: "200px" }}>
            <TimelineMinimap
              ref={createRef()}
              hasPersistentGutter
              hitStrip={{ left: 0, width: 24 }}
              items={items}
              stripMap={new Map()}
              scrollNode={popoutWindow.document.body}
              onSelect={vi.fn()}
            />
          </div>
        </PortalContainerContext>
      </OwnerWindowContext>,
      popoutWindow.document.body,
    ),
    // Renders the minimap alone without routes.
    { router: false },
  );

  const rail = popoutWindow.document.querySelector<HTMLDivElement>(
    '[data-testid="timeline-minimap"] > div > div',
  );
  if (rail === null) throw new Error("expected pop-out minimap rail");
  const PopoutMouseEvent = (popoutWindow as typeof window).MouseEvent;

  await vi.waitFor(() => {
    expect(rail.className).toContain("pointer-events-auto");
  });

  // Dragging across the minimap enters pass-through; releasing in the pop-out restores interactivity.
  await act(async () => {
    rail.dispatchEvent(new PopoutMouseEvent("mousemove", { bubbles: true, buttons: 1 }));
  });
  await vi.waitFor(() => {
    expect(rail.className).toContain("pointer-events-none");
  });

  await act(async () => {
    popoutWindow.dispatchEvent(new PopoutMouseEvent("mouseup", { bubbles: true, buttons: 0 }));
  });
  await vi.waitFor(() => {
    expect(rail.className).toContain("pointer-events-auto");
  });

  // Pressing on the strip and releasing in the pop-out clears the pressed guard for later drags.
  await act(async () => {
    rail.dispatchEvent(new PopoutMouseEvent("mousedown", { bubbles: true, buttons: 1 }));
  });
  await act(async () => {
    popoutWindow.dispatchEvent(new PopoutMouseEvent("mousemove", { bubbles: true, buttons: 0 }));
  });
  await act(async () => {
    rail.dispatchEvent(new PopoutMouseEvent("mousemove", { bubbles: true, buttons: 1 }));
  });
  await vi.waitFor(() => {
    expect(rail.className).toContain("pointer-events-none");
  });

  await act(async () => {
    popoutWindow.dispatchEvent(new PopoutMouseEvent("mouseup", { bubbles: true, buttons: 0 }));
  });
  await vi.waitFor(() => {
    expect(rail.className).toContain("pointer-events-auto");
  });
});

it("opens adjacent subagent previews without repeating the hover delay", async () => {
  const entries = ["Review implementation", "Check edge cases"].map((title, index) => ({
    kind: "event" as const,
    id: `hover-agent-${index}`,
    createdAt: CREATED_AT,
    projectedItem: v2Item("subagent", {
      id: `hover-item-${index}`,
      subagentId: `hover-agent-${index}`,
      title,
      providerInstanceId: "codex",
      driver: "codex",
      origin: "app_owned",
      childThreadId: `child-${index}`,
      result: `Result for ${title}`,
    }),
  }));
  await using screen = await renderElement(
    <SharedTooltipProvider>
      <MessagesTimeline {...baseProps()} timelineEntries={entries} />
    </SharedTooltipProvider>,
  );
  await screen.getByRole("button", { name: /Worked for/ }).click();
  await screen.getByRole("button", { name: "2 subagents", exact: true }).click();
  using _timers = fakeTimers();
  const first = screen.getByRole("button", { name: "Open Review implementation" });
  const second = screen.getByRole("button", { name: "Open Check edge cases" });
  await userEvent.hover(first);
  await act(() => vi.advanceTimersByTime(200));
  expect(first.element()).toHaveAttribute("aria-describedby");
  await userEvent.hover(second);
  await act(() => vi.advanceTimersByTime(1));
  expect(second.element()).toHaveAttribute("aria-describedby");
  expect(first.element()).not.toHaveAttribute("aria-describedby");
});
