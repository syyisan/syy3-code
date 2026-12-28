import { Atom } from "effect/reactivity";
import {
  EnvironmentId,
  type WorkflowQuestion,
  type WorkflowRun,
  type WorkflowRunReference,
  type WorkflowRunsSnapshot,
  WorkflowRequestError,
  type WorkflowStep,
} from "@t3tools/contracts";
import { useState } from "react";
import { getTranslationsSnapshot, GTProvider } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page as browserPage } from "vite-plus/test/browser";

import "~/index.css";
import { initializeI18n } from "~/i18n/initializeI18n";
import { render } from "../../../test/render";
import type { WorkflowPaneTab } from "./workflowPane.logic";
import { WorkflowRunsAbout } from "./WorkflowRunsAbout";
import { WorkflowInbox } from "./WorkflowInbox";

const environmentId = EnvironmentId.make("laptop");
const at = (minute: number) => new Date(Date.UTC(2026, 10, 1, 0, minute)).toISOString();
const run = (fields: Partial<WorkflowRun> & Pick<WorkflowRun, "runId" | "title">): WorkflowRun => ({
  workflow: "release",
  version: 1,
  status: "running",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: at(0),
  updatedAt: at(5),
  endedAt: null,
  ...fields,
});
const step = (
  fields: Partial<WorkflowStep> & Pick<WorkflowStep, "name" | "kind">,
): WorkflowStep => ({
  status: "completed",
  attempts: 1,
  detail: null,
  threadId: null,
  environmentId: null,
  result: null,
  said: null,
  startedAt: at(0),
  endedAt: at(0),
  ...fields,
});

const state = vi.hoisted(() => ({
  live: { query: "live" },
  about: { query: "about" },
  aboutError: null as string | null,
  aboutPending: false,
  snapshot: { workflows: [], runs: [], questions: [] } as {
    workflows: ReadonlyArray<unknown>;
    runs: ReadonlyArray<unknown>;
    questions: ReadonlyArray<unknown>;
  },
  steps: {} as Record<string, ReadonlyArray<unknown>>,
  references: {} as Record<string, ReadonlyArray<unknown>>,
  commands: [] as Array<readonly [label: string | undefined, input: unknown]>,
  permitted: true,
  detailError: null as string | null,
  /** Runs the list leaves out or sends cut short, as the server reads one on its own. */
  unlisted: {} as Record<string, unknown>,
  detailPending: false,
  linked: [] as ReadonlyArray<string>,
}));
const canOperate = Atom.make(true);
const cannotOperate = Atom.make(false);

function setup(
  given: Omit<WorkflowRunsSnapshot, "workflows"> & Partial<Pick<WorkflowRunsSnapshot, "workflows">>,
  steps: Record<string, ReadonlyArray<WorkflowStep>> = {},
  references: Record<string, ReadonlyArray<WorkflowRunReference>> = {},
) {
  state.snapshot = { workflows: [], ...given };
  state.steps = steps;
  state.references = references;
  state.commands = [];
  state.permitted = true;
  state.detailError = null;
  state.unlisted = {};
  state.detailPending = false;
  state.linked = [];
}

vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();
  const permissionAtom = () => (state.permitted ? canOperate : cannotOperate);
  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      workflowsLive: (() => state.live) as never,
      workflowRunsAbout: (() => state.about) as never,
      workflowRun: ((target: { readonly input: { readonly runId: string } }) =>
        target.input) as never,
      answerWorkflowQuestion: {
        ...actual.serverEnvironment.answerWorkflowQuestion,
        permissionAtom,
      },
      resumeWorkflowRun: { ...actual.serverEnvironment.resumeWorkflowRun, permissionAtom },
      cancelWorkflowRun: { ...actual.serverEnvironment.cancelWorkflowRun, permissionAtom },
    },
  };
});
// Stands in for the live list and for one run's detail, which the mocked atoms above name.
vi.mock(import("../../state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: ((request: { readonly runId?: string } | null) => {
    const answered = (data: unknown) => ({ data, error: null, isPending: false, refresh: vi.fn() });
    if (request === null) return answered(null);
    if (request === state.live) return answered(state.snapshot);
    if (request === state.about) {
      return {
        ...answered(
          state.aboutError === null && !state.aboutPending ? { runs: [], questions: [] } : null,
        ),
        error: state.aboutError,
        isPending: state.aboutPending,
      };
    }
    const runId = request.runId ?? "";
    const listed = state.snapshot.runs.find(
      (candidate) => (candidate as { readonly runId: string }).runId === runId,
    );
    if (state.detailPending) return answered(null);
    const known = listed ?? state.unlisted[runId];
    if (state.detailError !== null || known === undefined) {
      const message = state.detailError ?? `Workflow run ${runId} was not found.`;
      return {
        ...answered(null),
        error: message,
        failure: new WorkflowRequestError({ message }),
      };
    }
    return answered({
      run: state.unlisted[runId] ?? known,
      steps: state.steps[runId] ?? [],
      references: state.references[runId] ?? [],
      children: Object.values(state.unlisted).filter(
        (candidate) => (candidate as { readonly parentRunId: string | null }).parentRunId === runId,
      ),
    });
  }) as never,
}));
vi.mock("./useWorkflowEnvironmentIds", () => ({
  useWorkflowEnvironmentIds: () => [environmentId],
}));
vi.mock(import("../../state/use-atom-command"), async (original) => ({
  ...(await original()),
  useAtomCommand: ((_command: unknown, options: { readonly label: string }) =>
    (value: { readonly input: unknown }) => {
      state.commands.push([options.label, value.input]);
      return Promise.resolve({ _tag: "Success", value: undefined });
    }) as never,
}));
vi.mock(import("../../state/peerLinks"), async (original) => ({
  ...(await original()),
  useLinkedEnvironments: ((id: EnvironmentId | null) =>
    new Map(
      id === environmentId
        ? state.linked.map((link) => [EnvironmentId.make(link), "Build box"])
        : [],
    )) as never,
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironmentLabel: ((id: EnvironmentId | null) =>
    id === environmentId ? "Laptop" : null) as never,
}));
// The chat's renderer loads its highlighter; a question's body only has to reach the page.
vi.mock("../ChatMarkdown", () => ({
  default: ({ text }: { readonly text: string }) => <div>{text}</div>,
}));

const question: WorkflowQuestion = {
  runId: "ship",
  name: "approve",
  request: {
    title: "Ship release 1.2?",
    choices: ["Ship", "Hold"],
    data: { body: "The diff touches the installer." },
  },
  askedAt: at(4),
  thread: { threadId: "thread-9", environmentId: null },
};

const issue101: WorkflowRunReference = {
  kind: "issue",
  key: "i101",
  address: { projectId: "p1", tracker: "github", scope: "me/app", key: "101" },
  title: "Wrong minutes",
  url: "https://github.com/me/app/issues/101",
  state: "open",
  steps: ["triage"],
  origin: "trigger",
};

/** Wide enough for the list and the run side by side; put back when the test ends. */
async function desktop(columns = 1280) {
  const width = window.innerWidth;
  const height = window.innerHeight;
  await browserPage.viewport(columns, 800);
  return { [Symbol.asyncDispose]: () => browserPage.viewport(width, height) };
}

const page = (
  selectedRunId: string | null = null,
  on: {
    readonly select?: (runId: string | null) => void;
    readonly thread?: () => void;
    readonly reference?: (runId: string, reference: unknown) => void;
  } = {},
  shownTab: WorkflowPaneTab | null = null,
) => (
  <div className="flex h-[760px] flex-col">
    <WorkflowInbox
      environmentId={environmentId}
      scope="all"
      selectedRunId={selectedRunId}
      selectedBy={null}
      onPickRun={vi.fn()}
      runOpen
      onOpenRunDetail={vi.fn()}
      onCloseRunDetail={vi.fn()}
      onOpenRun={on.select ?? vi.fn()}
      pane={shownTab === null ? {} : { pane: [shownTab] }}
      onPaneChange={vi.fn()}
      onOpenReference={(runId, reference) => on.reference?.(runId, reference)}
      onCloseLinked={vi.fn()}
      onOpenThread={on.thread ?? vi.fn()}
      onOpenDefinitions={vi.fn()}
    />
  </div>
);

describe("WorkflowRunFeed", () => {
  it("shows the whole result of a run whose result the list sends cut short", async () => {
    const ended = {
      runId: "sync",
      title: "Sync labels",
      status: "completed",
      endedAt: at(5),
    } as const;
    setup({ runs: [run({ ...ended, result: { summary: "Added 3 labels" } })], questions: [] });
    state.unlisted = {
      sync: run({ ...ended, result: { summary: "Added 3 labels", log: "Renamed bug to defect" } }),
    };
    await using _desktop = await desktop();
    await using screen = await render(page("sync"));

    await expect.element(screen.getByText("Renamed bug to defect")).toBeVisible();
  });

  it("says why a run paused at the step that failed, and resumes it", async () => {
    setup(
      {
        runs: [
          run({
            runId: "sync",
            title: "Sync labels",
            status: "paused",
            detail: "apply: 503",
            pauses: 1,
          }),
        ],
        questions: [],
      },
      {
        sync: [
          // A failure the workflow caught and went on from is not where it paused.
          step({ name: "lint", kind: "step", status: "failed", endedAt: at(1), detail: "lint" }),
          step({ name: "fetch", kind: "step", startedAt: at(1), endedAt: at(1) }),
          step({
            name: "apply",
            kind: "agent",
            status: "failed",
            attempts: 3,
            detail: "503",
            threadId: "thread-apply",
            startedAt: at(2),
            endedAt: at(3),
          }),
        ],
      },
    );
    await using _desktop = await desktop();
    await using screen = await render(page());

    const why = screen.getByRole("region", { name: "Why it paused" });
    await expect.element(why).toMatchTextContent(/Paused at apply.*3rd try.*waits for you/);
    await expect.element(why).toMatchTextContent("503");
    // The failed agent's transcript is there to read before choosing.
    await expect.element(screen.getByRole("button", { name: "Transcript" })).toBeVisible();
    await expect.element(screen.getByText("Paused at lint")).not.toBeInTheDocument();
    await why.getByRole("button", { name: "Resume" }).click();

    await vi.waitFor(() =>
      expect(state.commands).toEqual([["workflow resume", { runId: "sync" }]]),
    );
  });

  it.each([{ columns: 2200 }, { columns: 1280 }, { columns: 390 }])(
    "gives a run the whole pane in a window $columns wide",
    async ({ columns }) => {
      setup(
        {
          runs: [
            run({ runId: "fix", title: "Wrong minutes", status: "completed", endedAt: at(12) }),
          ],
          questions: [],
        },
        { fix: [step({ name: "triage", kind: "agent", endedAt: at(3), said: "Reproduced." })] },
      );
      await using _desktop = await desktop(columns);
      await using screen = await render(page("fix"));

      const story = screen.getByRole("article", { name: "Wrong minutes" });
      const steps = screen.getByRole("navigation", { name: "Steps so far" });
      const panel = screen.getByRole("region", { name: "What happened" });
      await expect.element(panel).toBeVisible();
      const pane = story.element().parentElement!;
      expect(story.element().clientWidth).toBe(pane.clientWidth);
      expect(pane.scrollWidth).toBe(pane.clientWidth);
      const list = steps.element().getBoundingClientRect();
      const beside = panel.element().getBoundingClientRect();
      if (columns === 2200) expect(list.width).toBeGreaterThan(384);
      if (columns === 390) expect(beside.top).toBeGreaterThanOrEqual(list.bottom);
      else expect(beside.left).toBeGreaterThanOrEqual(list.right);
    },
  );

  it("draws a finished run as a flow, and shows the step that is picked", async () => {
    setup(
      {
        runs: [
          run({
            runId: "fix",
            title: "#101 Wrong minutes",
            status: "completed",
            result: "merged as ba6ac7",
            endedAt: at(12),
          }),
        ],
        questions: [],
      },
      {
        fix: [
          step({ name: "load", kind: "step" }),
          step({ name: "existing-prs", kind: "step" }),
          step({
            name: "triage",
            kind: "agent",
            endedAt: at(3),
            threadId: "thread-1",
            said: "Reproduced on main.",
            result: { kind: "bug", reproduced: true },
          }),
          step({
            name: "implement",
            kind: "agent",
            startedAt: at(3),
            endedAt: at(10),
            threadId: "thread-2",
            environmentId: "build-box",
          }),
          step({
            name: "approve",
            kind: "ask",
            startedAt: at(10),
            endedAt: at(11),
            result: { choice: "Fix it", reason: "It hits everyone on Windows" },
          }),
        ],
      },
      { fix: [issue101] },
    );
    const thread = vi.fn();
    const reference = vi.fn();
    await using screen = await render(page("fix", { thread, reference }));

    // A finished run opens on how it ended; the flow has a node for each step that mattered.
    const happened = screen.getByRole("region", { name: "What happened" });
    await expect.element(happened).toMatchTextContent(/Finished.*merged as ba6ac7/);
    const flow = screen.getByRole("navigation", { name: "Steps so far" });
    await expect
      .element(flow)
      .toMatchTextContent(/load · existing-prs.*triage.*Reproduced on main\..*implement.*approve/);

    await flow.getByRole("button", { name: /triage/ }).click();
    const triage = screen.getByRole("region", { name: "triage" });
    await expect.element(triage).toMatchTextContent(/3m 0s.*Reproduced on main\..*kind.*bug/);
    const transcript = triage.getByRole("button", { name: "Transcript" });
    await transcript.click();
    expect(thread).toHaveBeenCalledWith("fix", { threadId: "thread-1", environmentId: null });
    // What the run touched is under its title, by number alone when the title already says it.
    // It opens beside the run.
    const touched = screen.getByRole("list", { name: "What the run touched" });
    const onRun = touched.getByRole("button", { name: "#101 Wrong minutes" });
    await expect.element(onRun).toMatchTextContent(/^#101$/);
    await onRun.click();
    expect(reference).toHaveBeenCalledWith("fix", issue101);
    // This client is not connected to the linked environment, so there is nothing to open.
    await flow.getByRole("button", { name: /implement/ }).click();
    await expect
      .element(screen.getByRole("region", { name: "implement" }))
      .toMatchTextContent("Thread on build-box");
    await flow.getByRole("button", { name: /approve/ }).click();
    await expect
      .element(screen.getByRole("region", { name: "approve" }))
      .toMatchTextContent("You said Fix it: It hits everyone on Windows");
    await flow.getByRole("button", { name: /load · existing-prs/ }).click();
    await expect
      .element(screen.getByRole("region", { name: "Quick steps" }))
      .toMatchTextContent("loadexisting-prs");
    await expect
      .element(screen.getByRole("button", { name: "Cancel run" }))
      .not.toBeInTheDocument();
  });

  it("opens an agent's thread on an environment this server links to", async () => {
    setup(
      {
        runs: [run({ runId: "fix", title: "Fix", status: "completed", endedAt: at(12) })],
        questions: [],
      },
      {
        fix: [
          step({
            name: "implement",
            kind: "agent",
            threadId: "thread-2",
            environmentId: "build-box",
          }),
        ],
      },
    );
    state.linked = ["build-box"];
    const thread = vi.fn();
    await using screen = await render(page("fix", { thread }));

    await screen
      .getByRole("navigation", { name: "Steps so far" })
      .getByRole("button", { name: /implement/ })
      .click();
    const implement = screen.getByRole("region", { name: "implement" });
    await expect.element(implement).toMatchTextContent(/on Build box/);
    await expect.element(implement).not.toMatchTextContent(/Thread on build-box/);
    await implement.getByRole("button", { name: "Transcript" }).click();
    expect(thread).toHaveBeenCalledWith("fix", {
      threadId: "thread-2",
      environmentId: "build-box",
    });
  });

  it("opens an invoked run from its parent's story", async () => {
    setup(
      {
        runs: [
          run({ runId: "rel", title: "Release 1.3", status: "waiting", detail: "check" }),
          run({ runId: "chk", title: "Check web", parentRunId: "rel", parentStep: "check" }),
        ],
        questions: [],
      },
      {
        rel: [
          step({ name: "check/start", kind: "step" }),
          step({ name: "check", kind: "wait", status: "running", endedAt: null }),
        ],
      },
    );
    const select = vi.fn();
    await using screen = await render(page("rel", { select }));

    const invoked = screen.getByRole("region", { name: "Check web" });
    await invoked.getByRole("button", { name: "Open run" }).click();
    expect(select).toHaveBeenCalledWith("chk");
  });

  it("opens an invoked run that the list no longer holds", async () => {
    setup(
      { runs: [run({ runId: "rel", title: "Release 1.3" })], questions: [] },
      {
        rel: [step({ name: "check/start", kind: "step" }), step({ name: "check", kind: "wait" })],
        chk: [step({ name: "lint", kind: "step" })],
      },
    );
    state.unlisted = {
      chk: run({ runId: "chk", title: "Check web", parentRunId: "rel", parentStep: "check" }),
    };
    function Opened() {
      const [runId, select] = useState<string | null>("rel");
      return page(runId, { select });
    }
    await using screen = await render(<Opened />);

    const invoked = screen.getByRole("region", { name: "Check web" });
    await invoked.getByRole("button", { name: "Open run" }).click();
    await expect.element(screen.getByRole("heading", { name: "Check web" })).toBeVisible();
    await expect.element(screen.getByText("This run is not here")).not.toBeInTheDocument();
  });

  it("shows the quick steps that led up to a question when no other step did", async () => {
    setup(
      {
        runs: [run({ runId: "ship", title: "Release 1.2", status: "waiting", detail: "approve" })],
        questions: [question],
      },
      {
        ship: [
          step({ name: "lint", kind: "step", startedAt: at(1), endedAt: at(1) }),
          step({ name: "build", kind: "step", startedAt: at(2), endedAt: at(2) }),
          step({
            name: "approve",
            kind: "ask",
            status: "running",
            startedAt: at(3),
            endedAt: null,
          }),
        ],
      },
    );
    await using _desktop = await desktop();
    await using screen = await render(page("ship"));

    await expect.element(screen.getByText("The diff touches the installer.")).toBeVisible();
    await expect
      .element(screen.getByRole("region", { name: "What happened" }))
      .toMatchTextContent(/lint.*build/);
  });

  it("says how long a finished run and its steps took in the UI language", async () => {
    // GTProvider leaves its locale in a cookie; this sets it back to English.
    initializeI18n(() => {});
    setup(
      {
        runs: [run({ runId: "fix", title: "Fix", status: "completed", endedAt: at(2) })],
        questions: [],
      },
      { fix: [step({ name: "build", kind: "step", endedAt: at(2) })] },
    );
    const translations = await getTranslationsSnapshot("ja");
    await using screen = await render(
      <GTProvider locale="ja" translations={translations}>
        {page("fix")}
      </GTProvider>,
    );

    await expect.element(screen.getByText("所要時間 2分0秒")).toBeVisible();
    await expect.element(screen.getByText("2分0秒", { exact: true })).toBeVisible();
    initializeI18n(() => {});
  });
});

it.each(["error", "pending", "empty"] as const)(
  "shows the related workflows panel for %s only on failure",
  async (mode) => {
    state.aboutError = mode === "error" ? "Search failed" : null;
    state.aboutPending = mode === "pending";
    await using screen = await render(
      <WorkflowRunsAbout
        environmentId={environmentId}
        item={{ subject: "https://example.test/issue/1" }}
      />,
    );
    const alert = screen.getByRole("alert");
    if (mode === "error") {
      await expect.element(alert).toHaveTextContent("Could not load related workflow runs.");
    } else {
      await expect.element(alert).not.toBeInTheDocument();
      await expect.element(screen.getByText("Workflow runs")).not.toBeInTheDocument();
    }
  },
);
