import "../index.css";

import { Profiler, useLayoutEffect } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import {
  getEnvironmentSpeechModels,
  VoiceTranscriptionError,
} from "@t3tools/client-runtime/voice-input";
import {
  DEFAULT_CLIENT_SETTINGS,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type EnvironmentSpeechModel,
  type ProjectId,
  type SpeechCustomWords,
  type SpeechPostProcessingOptions,
  type SpeechTranscriptionOptions,
} from "@t3tools/contracts";

import { act, fakeTimers, render, stubGlobal } from "../../test/render";
import { AppAtomRegistryProvider, appAtomRegistry } from "../rpc/atomRegistry";
import { toastManager } from "../components/ui/toast";
import { AppRouteModal } from "../components/AppRouteModal";
import { GlobalVoiceInputIndicator } from "../components/chat/GlobalVoiceInputIndicator";
import { VoiceInputSetup } from "../components/chat/VoiceInputSetup";
import type { createBrowserVoiceInputPlatform } from "./browserVoiceInput";
import { useEnvironmentSpeechInput } from "./useEnvironmentSpeechInput";
import {
  chooseAudioDestination,
  chooseTranscriptCleanup,
  bindAudioGrant,
  pendingCloudAudioChoice,
} from "./voiceConsent";
import { writeBrowserClientSettings } from "../clientPersistenceStorage";

const mocks = vi.hoisted(() => ({
  voice: undefined as unknown as ReturnType<typeof useEnvironmentSpeechInput>,
  settings: {} as Record<string, unknown>,
  connected: new Set<string>(),
  offline: new Set<string>(),
  voiceCapable: new Set<string>(),
  cloudVoiceCapable: new Set<string>(),
  canDictate: new Set<string>(),
  scopeDenied: new Set<string>(),
  unreachable: null as Atom.Writable<boolean> | null,
  longRecordings: true,
  prepared: new Map<string, unknown>(),
  primaryEnvironmentId: "primary-env",
  statusRequests: [] as string[],
  prewarms: [] as string[],
  statusUnavailable: false,
  statusTier: "accelerated" as "cpu" | "accelerated",
  modelState: "ready" as "ready" | "missing-model",
  statusModelId: "test-model",
  models: [] as EnvironmentSpeechModel[],
  catalogOffline: false,
  download: vi.fn<(modelId: string) => Promise<boolean | void>>(),
  selected: [] as string[],
  selectionFails: false,
  platforms: [] as string[],
  microphoneRequests: [] as string[],
  transcribeCalls: [] as string[],
  cleanupCalls: [] as string[],
  cleanupDraft: vi.fn(),
  cleanupOptions: [] as SpeechPostProcessingOptions[],
  recordingOptions: [] as SpeechTranscriptionOptions[],
  projectWords: {} as Record<string, SpeechCustomWords>,
  pinnedPresentation: null as Atom.Writable<unknown> | null,
  transcripts: [] as Array<string | Error>,
  committed: vi.fn(),
  draft: "",
  appleSpeech: false,
  storedDraft: "" as string | null,
  renders: 0,
  platformInput: null as Pick<
    Parameters<typeof createBrowserVoiceInputPlatform>[0],
    "onLevel" | "onText"
  > | null,
}));

vi.mock("../components/sidebar/mainAppLocation", () => ({
  useCloseAppModal: () => () => Promise.resolve(),
}));
vi.mock("../state/session", () => ({
  useEnvironmentScope: (id: string) => mocks.canDictate.has(id),
  useEnvironmentScopeDenied: (id: string) => mocks.scopeDenied.has(id),
  usePreparedConnection: (environmentId: string | null) => {
    if (!environmentId || !mocks.connected.has(environmentId)) return Option.none();
    let prepared = mocks.prepared.get(environmentId);
    if (!prepared) {
      prepared = { environmentId, label: environmentId };
      mocks.prepared.set(environmentId, prepared);
    }
    return Option.some(prepared);
  },
}));
vi.mock("../state/environments", () => ({
  usePrimaryEnvironmentId: () => mocks.primaryEnvironmentId,
  useEnvironmentLabel: (environmentId: string | null) =>
    environmentId && mocks.connected.has(environmentId) ? environmentId : null,
}));
vi.mock("../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentUnreachableAtom: () => mocks.unreachable!,
    environmentPresentations: {
      presentationAtom: (environmentId: string) =>
        (environmentId === THREAD_ENV ? mocks.pinnedPresentation : null) ??
        Atom.make(
          mocks.connected.has(environmentId)
            ? {
                entry: { target: { label: environmentId } },
                connection: { phase: "connected" },
                serverConfig: {
                  environment: {
                    capabilities: {
                      voiceTranscription: mocks.voiceCapable.has(environmentId),
                      cloudVoiceTranscription: mocks.cloudVoiceCapable.has(environmentId),
                      ...(mocks.longRecordings ? { longVoiceRecordings: true } : {}),
                    },
                  },
                },
              }
            : mocks.offline.has(environmentId)
              ? {
                  entry: { target: { label: environmentId } },
                  connection: { phase: "offline" },
                  serverConfig: null,
                }
              : null,
        ),
    },
  };
});
vi.mock("../hooks/useSettings", () => ({
  updateClientSettings: vi.fn(),
  getClientSettings: () => ({ ...DEFAULT_CLIENT_SETTINGS, ...mocks.settings }),
  isClientSettingsHydrated: () => true,
  useClientSettingsHydrated: () => true,
  useClientSettings: (selector?: (settings: Record<string, unknown>) => unknown) => {
    const settings = { ...DEFAULT_CLIENT_SETTINGS, ...mocks.settings };
    return selector ? selector(settings) : settings;
  },
  readEnvironmentSettings: (environmentId: string) => ({
    ...DEFAULT_CLIENT_SETTINGS,
    ...mocks.settings,
    ...DEFAULT_SERVER_SETTINGS,
    projectSettingsOverrides: Object.fromEntries(
      Object.entries(environmentId === THREAD_ENV ? mocks.projectWords : {}).map(
        ([projectId, words]) => [projectId, { speechProjectCustomWords: words }],
      ),
    ),
  }),
}));
vi.mock("./runEnvironmentSpeech", () => ({ runEnvironmentSpeech: Effect.runPromise }));
vi.mock("../components/ui/toast", () => ({ toastManager: { add: vi.fn() } }));
vi.mock("@t3tools/client-runtime/voice-input", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@t3tools/client-runtime/voice-input")>()),
  prewarmEnvironmentSpeech: (prepared: PreparedConnection) => {
    mocks.prewarms.push(prepared.environmentId);
  },
  getEnvironmentSpeechStatus: (prepared: PreparedConnection) =>
    Effect.sync(() => {
      mocks.statusRequests.push(prepared.environmentId);
      if (mocks.statusUnavailable) throw new Error("Temporarily offline");
      return {
        supported: true,
        state: mocks.modelState,
        modelId: mocks.statusModelId,
        model: "Test",
        size: 1,
        supportsStreaming: false,
        supportsTranslation: false,
        acceleration: "auto",
        benchmarkTier: mocks.statusTier,
        modelUnloadTimeout: "min_15",
        gpuDevices: [],
      };
    }),
  downloadEnvironmentSpeechModel: (_prepared: PreparedConnection, modelId: string) =>
    Effect.promise(async () => {
      const cancelled = await mocks.download(modelId);
      return { models: mocks.models, cancelled: cancelled ?? false };
    }),
  selectEnvironmentSpeechModel: (_prepared: PreparedConnection, modelId: string) =>
    Effect.sync(() => {
      mocks.selected.push(modelId);
      if (mocks.selectionFails) throw new Error("selection failed");
      mocks.statusModelId = modelId;
      return { models: mocks.models };
    }),
  getEnvironmentSpeechModels: vi.fn((_prepared: PreparedConnection, includeBenchmarks = false) =>
    Effect.sync(() => {
      if (mocks.catalogOffline) throw new Error("Catalog offline");
      return {
        models: mocks.models.map(({ benchmark, ...model }) =>
          includeBenchmarks ? { ...model, ...(benchmark ? { benchmark } : {}) } : model,
        ),
      };
    }),
  ),
  postProcessEnvironmentTranscript: (
    prepared: PreparedConnection,
    transcript: string,
    draft: unknown,
    options: SpeechPostProcessingOptions,
  ) =>
    Effect.sync(() => {
      mocks.cleanupCalls.push(prepared.environmentId);
      mocks.cleanupDraft(draft);
      mocks.cleanupOptions.push(options);
      return { text: `Cleaned ${transcript}` };
    }),
}));
vi.mock("./appleSpeech", () => ({
  useAppleSpeechLocales: () => (mocks.appleSpeech ? ["en-US"] : []),
}));
vi.mock("./browserVoiceInput", () => ({
  createAppleSpeechVoiceInputPlatform: (
    input: Omit<Parameters<typeof createBrowserVoiceInputPlatform>[0], "prepared">,
  ) => mockPlatform(() => "apple-speech", input),
  createBrowserVoiceInputPlatform: (input: Parameters<typeof createBrowserVoiceInputPlatform>[0]) =>
    mockPlatform(() => {
      if (!input.prepared) throw new Error("The environment is not connected.");
      return input.prepared.environmentId;
    }, input),
}));

function mockPlatform(
  readEnvironmentId: () => string,
  input: Omit<Parameters<typeof createBrowserVoiceInputPlatform>[0], "prepared">,
) {
  mocks.platformInput = input;
  return {
    recorder: {
      uri: "blob:recording",
      prepareToRecordAsync: async () => {
        mocks.microphoneRequests.push(readEnvironmentId());
      },
      record() {},
      stop: async () => {},
    },
    transcriber: {
      prepare: async () => {
        mocks.platforms.push(readEnvironmentId());
        mocks.recordingOptions.push(input.getTranscriptionOptions());
        return {
          locale: "en",
          transcribe: async () => {
            const environmentId = readEnvironmentId();
            mocks.transcribeCalls.push(
              input.cloudProvider
                ? `${[input.cloudProvider, (input as { cloudModel?: string }).cloudModel].filter(Boolean).join(":")} via ${environmentId}`
                : environmentId,
            );
            const next = mocks.transcripts.shift() ?? "dictated";
            if (next instanceof Error) throw next;
            return next;
          },
        };
      },
    },
    cancelRecording() {},
    deleteRecording() {},
  };
}

const THREAD_ENV = "thread-env";

function setup(options: { readonly destination?: string | null } = {}) {
  mocks.settings = {};
  setDestination(options.destination ?? null);
  if (!options.destination) localStorage.removeItem("t3code:voice-audio-grant:v1");
  chooseTranscriptCleanup(false);
  mocks.primaryEnvironmentId = "primary-env";
  mocks.connected = new Set(["primary-env", THREAD_ENV, "env-a", "env-b"]);
  mocks.voiceCapable = new Set(["primary-env", THREAD_ENV, "env-a", "env-b"]);
  mocks.offline.clear();
  mocks.cloudVoiceCapable.clear();
  mocks.longRecordings = true;
  mocks.scopeDenied.clear();
  mocks.unreachable = Atom.make(false).pipe(Atom.keepAlive);
  mocks.canDictate = new Set(mocks.voiceCapable);
  mocks.prepared.clear();
  mocks.statusRequests = [];
  mocks.prewarms = [];
  mocks.statusUnavailable = false;
  mocks.modelState = "ready";
  mocks.statusTier = "accelerated";
  mocks.statusModelId = "test-model";
  mocks.models = [];
  mocks.catalogOffline = false;
  mocks.download.mockReset();
  mocks.selected = [];
  mocks.selectionFails = false;
  mocks.platforms = [];
  mocks.microphoneRequests = [];
  mocks.transcribeCalls = [];
  mocks.cleanupCalls = [];
  mocks.cleanupDraft.mockClear();
  mocks.cleanupOptions = [];
  mocks.recordingOptions = [];
  mocks.projectWords = {};
  mocks.pinnedPresentation = null;
  mocks.transcripts = [];
  mocks.committed.mockClear();
  mocks.draft = "";
  mocks.appleSpeech = false;
  mocks.storedDraft = "";
  vi.mocked(toastManager.add).mockClear();
}

function setDestination(environmentId: string | null) {
  chooseAudioDestination(
    environmentId ? { kind: "environment", environmentId: environmentId as EnvironmentId } : null,
  );
}

function Probe(props: {
  readonly projectId?: string;
  readonly projectName?: string;
  readonly cleanup?: boolean;
  readonly showWizard?: boolean;
  readonly ownerKey?: string;
  readonly persistent?: boolean;
  readonly label?: string;
  readonly allowDraftEdits?: boolean;
  readonly disabled?: boolean;
  readonly startDisabled?: boolean;
}) {
  const value = useEnvironmentSpeechInput({
    environmentId: THREAD_ENV as EnvironmentId,
    projectId: props.projectId as ProjectId | undefined,
    projectName: props.projectName,
    cleanup: props.cleanup,
    ownerKey: props.ownerKey ?? "draft",
    label: props.label,
    allowDraftEdits: props.allowDraftEdits,
    disabled: props.disabled,
    startDisabled: props.startDisabled,
    persistentDraft: props.persistent
      ? {
          readStoredText: () => mocks.storedDraft,
          commitStoredText: (text) => {
            mocks.storedDraft = text;
            return true;
          },
          open: () => {},
        }
      : undefined,
    readDraft: () => ({
      text: mocks.draft,
      selection: { start: mocks.draft.length, end: mocks.draft.length },
    }),
    commitDraft: mocks.committed,
  });
  useLayoutEffect(() => {
    mocks.voice = value;
    mocks.renders++;
  });
  return props.showWizard ? (
    <VoiceInputSetup
      {...value.setup}
      environmentId={value.transcriptionEnvironmentId}
      status={value.status}
      onOpenChange={value.setup.setOpen}
      onRetryCatalog={value.setup.retryCatalog}
      onDownload={value.setup.download}
      onCancelDownload={value.setup.cancelDownload}
      onStartRecording={value.setup.startRecording}
    />
  ) : null;
}

function expectNoAudioSent() {
  expect(mocks.platforms).toEqual([]);
  expect(mocks.microphoneRequests).toEqual([]);
  expect(mocks.transcribeCalls).toEqual([]);
  expect(mocks.statusRequests).toEqual([]);
}

it.each([
  ["nothing is configured", {}],
  // A transcription host picked by an earlier PoC build is not consent.
  ["a legacy transcription host is configured", { voiceTranscriptionEnvironmentId: "env-a" }],
])("opens destination setup without sending audio when %s", async (_, legacy) => {
  setup();
  mocks.settings = { ...legacy, speechSilenceFiltering: true };
  await using screen = await render(<Probe />);
  // The composer mic and the dictation shortcut both gate on this.
  expect(mocks.voice.available).toBe(true);
  await act(() => mocks.voice.start());
  expect(screen.router?.state.location).toMatchObject({
    pathname: "/settings/voice",
    hash: "voice-transcription-destination",
  });
  expectNoAudioSent();
  expect(mocks.committed).not.toHaveBeenCalled();
  expect(mocks.voice.state.phase).toBe("idle");
  expect(mocks.voice.transcriptionEnvironmentId).toBeNull();
  expect(localStorage.getItem("t3code:voice-audio-grant:v1")).toBeNull();
});

it.each([true, false])(
  "sends audio with silence filtering %s only to the chosen environment",
  async (speechSilenceFiltering) => {
    setup({ destination: "env-a" });
    mocks.settings = { speechSilenceFiltering };
    await using _screen = await render(<Probe />);
    expect(mocks.voice.transcriptionEnvironmentId).toBe("env-a");
    await act(() => mocks.voice.start());
    expect(mocks.voice.state.phase).toBe("recording");
    await act(() => mocks.voice.stop());
    expect(
      new Set([...mocks.platforms, ...mocks.microphoneRequests, ...mocks.transcribeCalls]),
    ).toEqual(new Set(["env-a"]));
    expect(mocks.statusRequests.every((id) => id === "env-a")).toBe(true);
    expect(mocks.recordingOptions[0]?.speechSilenceFiltering).toBe(speechSilenceFiltering);
    // Cleanup is a separate opt-in and stays off by default.
    expect(mocks.cleanupCalls).toEqual([]);
    expect(mocks.committed).toHaveBeenCalledExactlyOnceWith("dictated", expect.anything());
  },
);

it("locks an editable draft only once its send is queued behind dictation", async () => {
  setup({ destination: "env-a" });
  await using screen = await render(<Probe allowDraftEdits />);
  await act(() => mocks.voice.start());
  expect(mocks.voice.state.phase).toBe("recording");
  expect(mocks.voice.blocksSubmission).toBe(true);
  expect(mocks.voice.freezesEditor).toBe(false);
  await screen.rerender(<Probe />);
  expect(mocks.voice.freezesEditor).toBe(true);
  await screen.rerender(<Probe allowDraftEdits />);

  const frozen: boolean[] = [];
  const submit = vi.fn();
  mocks.committed.mockImplementationOnce(() => frozen.push(mocks.voice.freezesEditor));
  await act(async () => {
    mocks.voice.submitAfterDictation(submit);
  });
  await vi.waitFor(() => expect(submit).toHaveBeenCalledOnce());
  expect(frozen).toEqual([true]);
  await vi.waitFor(() => expect(mocks.voice.freezesEditor).toBe(false));
});

it.each([
  [
    "is disconnected",
    () => {
      mocks.connected.delete("env-a");
      mocks.offline.add("env-a");
    },
    ["env-a is not connected."],
  ],
  ["cannot operate", () => mocks.canDictate.delete("env-a"), []],
  ["does not support transcription", () => mocks.voiceCapable.delete("env-a"), []],
])(
  "does not fall back to another environment when the chosen one %s",
  async (_, breakDestination, notices) => {
    setup({ destination: "env-a" });
    breakDestination();
    // A thread on the disconnected machine is offline too, and the press must still explain.
    await using _screen = await render(<Probe startDisabled={notices.length > 0} />);
    await act(() => mocks.voice.start());
    expectNoAudioSent();
    // A mic that vanished with its machine left no way to learn why.
    expect(mocks.voice.available).toBe(notices.length > 0);
    expect(vi.mocked(toastManager.add).mock.calls.map(([toast]) => toast.title)).toEqual(notices);
  },
);

it.each([
  ["revoked", null],
  ["moved to another environment", "env-b"],
  ["renewed for the same environment", "env-a"],
])("abandons an in-progress recording when consent is %s", async (_, next) => {
  setup({ destination: "env-a" });
  await using screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  expect(mocks.voice.state.phase).toBe("recording");
  setDestination(next);
  await screen.rerender(<Probe />);
  if (next === null) expect(mocks.voice.available).toBe(false);
  expect(mocks.voice.state.phase).toBe("idle");
  await act(() => mocks.voice.stop());
  expect(mocks.transcribeCalls).toEqual([]);
  expect(mocks.committed).not.toHaveBeenCalled();
});

it.each([true, false])(
  "transcribes on this Mac with Apple Speech, never an environment, when available is %s",
  async (available) => {
    setup();
    mocks.appleSpeech = available;
    chooseAudioDestination({ kind: "device" });
    await using _screen = await render(<Probe />);
    expect(mocks.voice.transcriptionEnvironmentId).toBeNull();
    expect(mocks.voice.available).toBe(available);
    await act(() => mocks.voice.start());
    if (!available) {
      expectNoAudioSent();
      return;
    }
    await act(() => mocks.voice.stop());
    expect(new Set([...mocks.platforms, ...mocks.transcribeCalls])).toEqual(
      new Set(["apple-speech"]),
    );
    expect(mocks.statusRequests).toEqual([]);
    expect(mocks.committed).toHaveBeenCalledExactlyOnceWith("dictated", expect.anything());
  },
);

it("retries a failed transcription on the same chosen environment", async () => {
  setup({ destination: "env-a" });
  mocks.transcripts = [new Error("inference failed"), "second try"];
  await using _screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  await act(() => mocks.voice.stop());
  expect(mocks.voice.state).toMatchObject({ phase: "error", errorAction: "retry" });
  await act(() => mocks.voice.start());
  if (mocks.voice.state.phase === "recording") await act(() => mocks.voice.stop());
  expect(mocks.transcribeCalls).toEqual(["env-a", "env-a"]);
  expect(mocks.committed).toHaveBeenCalledExactlyOnceWith("second try", expect.anything());
});

it.each([
  ["a stored thread draft keeps recording into it", true, false],
  ["an editor-only draft is abandoned", false, false],
  ["Apple Speech keeps recording into a stored thread draft", true, true],
])("when the editor switches owner mid-recording, %s", async (_name, persistent, onDevice) => {
  setup({ destination: "env-a" });
  if (onDevice) {
    mocks.appleSpeech = true;
    chooseAudioDestination({ kind: "device" });
  }
  mocks.storedDraft = "Earlier text";
  const view = (ownerKey: string) => (
    <>
      <Probe ownerKey={ownerKey} persistent={persistent} />
      <GlobalVoiceInputIndicator />
    </>
  );
  await using screen = await render(view("thread-a"));
  await act(() => mocks.voice.start());
  expect(mocks.voice.state.phase).toBe("recording");
  // The indicator stays away while the recording's own editor is on screen.
  expect(page.getByRole("button", { name: "Finish voice input" }).query()).toBeNull();

  await screen.rerender(view("thread-b"));
  // One microphone: thread-b cannot start its own recording while thread-a's runs.
  expect(mocks.voice.available).toBe(!persistent);
  if (!persistent) {
    await expect
      .element(page.getByRole("button", { name: "Finish voice input" }))
      .not.toBeInTheDocument();
    expect(mocks.transcribeCalls).toEqual([]);
    expect(mocks.storedDraft).toBe("Earlier text");
    return;
  }
  await page.getByRole("button", { name: "Finish voice input" }).click();

  await vi.waitFor(() => expect(mocks.storedDraft).toBe("Earlier text dictated"));
  expect(mocks.transcribeCalls).toEqual([onDevice ? "apple-speech" : "env-a"]);
  expect(mocks.committed).not.toHaveBeenCalled();
});

it.each([
  ["comes back before it ends", false],
  ["is still down when it ends", true],
])("keeps a recording whose environment connection %s", async (_name, stopWhileOffline) => {
  setup({ destination: "env-a" });
  await using screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  mocks.connected.delete("env-a");
  await screen.rerender(<Probe startDisabled />);
  expect(mocks.voice.state.phase).toBe("recording");
  expect(mocks.voice.available).toBe(true);
  if (stopWhileOffline) {
    await act(() => mocks.voice.stop());
    expect(mocks.voice.state).toMatchObject({ phase: "error", errorAction: "retry" });
    await act(() => mocks.voice.start());
    expect(mocks.committed).not.toHaveBeenCalled();
  }
  mocks.connected.add("env-a");
  mocks.prepared.delete("env-a");
  await screen.rerender(<Probe />);
  await act(() => (stopWhileOffline ? mocks.voice.start() : mocks.voice.stop()));
  expect(mocks.committed).toHaveBeenCalledExactlyOnceWith("dictated", expect.anything());
  expect(mocks.transcribeCalls).toEqual(["env-a"]);
  expect(mocks.microphoneRequests).toEqual(["env-a"]);
  expect(toastManager.add).not.toHaveBeenCalled();
});

it.each([
  ["refuses this client", () => mocks.scopeDenied.add("env-a")],
  ["is removed", () => appAtomRegistry.set(mocks.unreachable!, true)],
])("abandons a recording when its environment %s", async (_name, loseAccess) => {
  setup({ destination: "env-a" });
  const view = () => (
    <AppAtomRegistryProvider>
      <Probe />
    </AppAtomRegistryProvider>
  );
  await using screen = await render(view());
  await act(() => mocks.voice.start());
  mocks.connected.delete("env-a");
  await act(async () => void loseAccess());
  await screen.rerender(view());
  expect(mocks.voice.state.phase).toBe("idle");
  expect(mocks.voice.available).toBe(false);
  await act(() => mocks.voice.stop());
  expect(mocks.transcribeCalls).toEqual([]);
});

it("starts nothing while the draft's environment is offline, and stops once it takes no text", async () => {
  setup({ destination: "env-a" });
  await using screen = await render(<Probe startDisabled />);
  await act(() => mocks.voice.start());
  expect(mocks.microphoneRequests).toEqual([]);
  await screen.rerender(<Probe />);
  await act(() => mocks.voice.start());
  await screen.rerender(<Probe disabled />);
  expect(mocks.voice.state.phase).toBe("idle");
  expect(mocks.transcribeCalls).toEqual([]);
});

it("shows a right-to-left thread name in its own direction while recording off screen", async () => {
  setup({ destination: "env-a" });
  const view = (ownerKey: string) => (
    <>
      <Probe ownerKey={ownerKey} persistent label="תיקון ב-T3 (חדש)" />
      <GlobalVoiceInputIndicator />
    </>
  );
  await using screen = await render(view("thread-a"));
  await act(() => mocks.voice.start());
  await screen.rerender(view("thread-b"));
  await expect.element(page.getByText("תיקון ב-T3 (חדש)")).toHaveAttribute("dir", "rtl");
});

it("finishes an off-screen recording with the keyboard while Settings is open", async () => {
  setup({ destination: "env-a" });
  mocks.storedDraft = "Earlier text";
  await using screen = await render(
    <>
      <Probe ownerKey="thread-a" persistent />
      <GlobalVoiceInputIndicator />
    </>,
  );
  await act(() => mocks.voice.start());
  await screen.rerender(
    <>
      <AppRouteModal label="Settings">
        <button type="button">Settings control</button>
      </AppRouteModal>
      <GlobalVoiceInputIndicator hidden />
    </>,
  );
  await expect.element(page.getByRole("dialog", { name: "Settings" })).toHaveFocus();
  await userEvent.keyboard("{Shift>}{Tab}{/Shift}");
  await expect.element(page.getByRole("button", { name: "Finish voice input" })).toHaveFocus();
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(mocks.storedDraft).toBe("Earlier text dictated"));
});

it("reopens setup on a running download without abandoning it", async () => {
  setup({ destination: "env-a" });
  mocks.modelState = "missing-model";
  mocks.settings = { speechLanguage: "en" };
  mocks.statusModelId = "english";
  mocks.models = [catalogModel("english", ["en"], true)];
  let finish = () => {};
  mocks.download.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        finish = () => {
          mocks.models = [{ ...mocks.models[0]!, state: "installed", active: true }];
          mocks.modelState = "ready";
          resolve();
        };
      }),
  );
  await using _screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  const download = mocks.voice.setup.download();
  await vi.waitFor(() => expect(mocks.voice.setup.downloading).toBe(true));
  await act(() => mocks.voice.setup.setOpen(false));
  await act(() => mocks.voice.start());
  expect(mocks.voice.setup.open).toBe(true);
  expect(mocks.voice.setup.downloading).toBe(true);
  expect(mocks.voice.setup.model?.id).toBe("english");
  await act(async () => {
    finish();
    await download;
  });
  await vi.waitFor(() => expect(mocks.voice.setup.step).toBe(1));
  expect(mocks.download).toHaveBeenCalledOnce();
  expect(mocks.voice.setup.downloading).toBe(false);
});

it("reopens setup after reconnecting during a download and ignores its stale completion", async () => {
  setup({ destination: "env-a" });
  mocks.modelState = "missing-model";
  mocks.settings = { speechLanguage: "en" };
  mocks.models = [catalogModel(mocks.statusModelId, ["en"], true)];
  let finishDownload!: () => void;
  mocks.download.mockReturnValue(
    new Promise<void>((resolve) => {
      finishDownload = resolve;
    }),
  );
  await using screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  let done: Promise<void> | undefined;
  await act(() => {
    done = mocks.voice.setup.download();
  });
  expect(mocks.voice.setup.downloading).toBe(true);
  mocks.connected.delete("env-a");
  await screen.rerender(<Probe />);
  expect(mocks.voice.setup.open).toBe(false);
  mocks.connected.add("env-a");
  await screen.rerender(<Probe />);
  await act(() => mocks.voice.start());
  expect(mocks.voice.setup).toMatchObject({ open: true, downloading: false, step: 0 });
  finishDownload();
  await act(async () => {
    await done;
  });
  expect(mocks.voice.setup.error).toBeNull();
});

function catalogModel(
  id: string,
  languages: readonly string[],
  recommended: boolean,
  errorPercent = 4,
): EnvironmentSpeechModel {
  return {
    id,
    name: id,
    description: "",
    size: 1,
    languages,
    accuracy: 0,
    speed: 0,
    recommended,
    benchmark: {
      accuracy: Object.fromEntries(
        languages.map((language) => [language, { grade: "A", errorPercent }]),
      ),
      secondsPer30s: { accelerated: 2, cpu: 3 },
    },
    supportsStreaming: false,
    supportsLanguageDetection: languages.length > 1,
    supportsTranslation: false,
    active: false,
    state: "downloadable",
  };
}

it.each([
  ["the browser prefers German", ["de-DE"], undefined, "auto", "accelerated"],
  ["the remote environment uses CPU", ["de-DE"], undefined, "auto", "cpu"],
  ["the desktop exposes no locale methods", ["de-DE"], {}, "auto", "accelerated"],
  [
    "an older preload exposes only the OS locale",
    ["en-US"],
    { getSystemLocale: () => "de-DE" },
    "auto",
    "accelerated",
  ],
  [
    "the desktop OS prefers German",
    ["en-US"],
    { getPreferredSystemLanguages: () => ["de-DE"] },
    "auto",
    "accelerated",
  ],
  ["German is the chosen Voice language", ["en-US"], undefined, "de", "accelerated"],
])(
  "offers and downloads a German-capable model when %s",
  async (_, languages, bridge, speechLanguage, tier) => {
    setup({ destination: "env-a" });
    mocks.settings = { speechLanguage };
    mocks.statusTier = tier as "cpu" | "accelerated";
    using _languages = vi.spyOn(navigator, "languages", "get").mockReturnValue(languages);
    using _bridge = stubGlobal("desktopBridge", bridge);
    const englishDefault = "handy-computer/parakeet-unified-en-0.6b-gguf";
    const german = "handy-computer/nemotron-3.5-asr-streaming-0.6b-gguf";
    mocks.modelState = "missing-model";
    mocks.statusModelId = englishDefault;
    mocks.models = [
      { ...catalogModel(englishDefault, ["en"], true), active: true },
      catalogModel("handy-computer/canary-180m-flash-gguf", ["en", "de", "es", "fr"], true),
      {
        ...catalogModel(german, ["en", "de", "fr"], false, 2),
        benchmark: {
          accuracy: { de: { grade: "A", errorPercent: 2 } },
          secondsPer30s: { cpu: 20, accelerated: 2 },
        },
      },
    ];
    mocks.download.mockResolvedValue(undefined);
    await using _screen = await render(<Probe />);
    await act(() => mocks.voice.start());
    expect(mocks.voice.setup.open).toBe(true);
    await act(() => mocks.voice.setup.download());
    const expected = tier === "cpu" ? "handy-computer/canary-180m-flash-gguf" : german;
    expect(mocks.download).toHaveBeenCalledExactlyOnceWith(expected);
    expect(mocks.voice.setup.model?.id).toBe(expected);
    expect(mocks.voice.setup.model?.recommended).toBe(true);
  },
);

it.each(["cancel", "failed restart"] as const)(
  "closes pending catalog setup on %s",
  async (action) => {
    setup({ destination: "env-a" });
    mocks.modelState = "missing-model";
    mocks.settings = { speechLanguage: "en" };
    mocks.models = [catalogModel("current", ["en"], true)];
    const response = Deferred.makeUnsafe<{ models: EnvironmentSpeechModel[] }>();
    vi.mocked(getEnvironmentSpeechModels).mockReturnValueOnce(Deferred.await(response));
    await using _screen = await render(<Probe showWizard />);
    let firstStart!: Promise<void>;
    await act(() => {
      firstStart = mocks.voice.start();
    });
    await expect.element(page.getByText("Loading transcription models…")).toBeVisible();
    if (action === "cancel") {
      await act(() => mocks.voice.cancel());
    } else {
      mocks.statusUnavailable = true;
      await act(() => mocks.voice.start());
      mocks.statusUnavailable = false;
    }
    expect(mocks.voice.setup.open).toBe(false);

    await act(() => mocks.voice.start());
    Deferred.doneUnsafe(
      response,
      Effect.succeed({ models: [catalogModel("stale", ["en"], true)] }),
    );
    await act(() => firstStart);
    await expect.element(page.getByRole("heading", { name: "current" })).toBeVisible();
    expect(mocks.microphoneRequests).toEqual([]);
  },
);

it.each([true, false])(
  "never downloads the English default when no German recommendation is available (catalog offline: %s)",
  async (offline) => {
    setup({ destination: "env-a" });
    mocks.settings = { speechLanguage: "de" };
    mocks.modelState = "missing-model";
    mocks.statusModelId = "english";
    mocks.models = [catalogModel("english", ["en"], true)];
    mocks.catalogOffline = offline;
    await using _screen = await render(<Probe showWizard />);
    await act(() => mocks.voice.start());
    const wizard = page.getByRole("dialog", { name: "Set up voice input" });
    const retry = wizard.getByRole("button", { name: "Retry loading models" });
    const download = wizard.getByRole("button", { name: "Download model" });
    await expect.element(wizard.getByRole("alert")).toBeVisible();
    await expect.element(download).not.toBeInTheDocument();
    if (offline) {
      mocks.catalogOffline = false;
      mocks.models.push(catalogModel("german", ["de"], true));
      // Another client can finish setup while the catalog is offline.
      mocks.modelState = "ready";
      mocks.statusTier = "accelerated";
      await userEvent.click(retry);
      await expect.element(wizard.getByRole("heading", { name: "german" })).toBeVisible();
      await expect.element(download).toBeEnabled();
    }
    await expect.element(retry).not.toBeInTheDocument();
    expect(mocks.download).not.toHaveBeenCalled();
    expect(mocks.microphoneRequests).toEqual([]);
  },
);

it.each([
  [
    "selects the offered model once its download installed it",
    "installed",
    ["german"],
    null,
    false,
    "english",
  ],
  [
    "selects the downloaded model after another client changed the selection",
    "installed",
    ["german"],
    null,
    false,
    "german",
  ],
  [
    "does not advance a cancelled download when another model is ready",
    "downloadable",
    [],
    "The model is not ready. Try downloading it again.",
    true,
    "english",
  ],
  [
    "keeps setup open when an external cancellation leaves the weights installed",
    "installed",
    [],
    "The model is not ready. Try downloading it again.",
    true,
    "english",
  ],
  [
    "reports a failed selection apart from the download",
    "installed",
    ["german"],
    "The model downloaded, but this environment could not select it. Try again.",
    false,
    "english",
  ],
] as const)("%s", async (_, landedState, selected, error, cancelled, initialModelId) => {
  setup({ destination: "env-a" });
  using _languages = vi.spyOn(navigator, "languages", "get").mockReturnValue(["de-DE"]);
  mocks.selectionFails = error !== null && !cancelled;
  mocks.modelState = "missing-model";
  mocks.statusModelId = initialModelId;
  mocks.models = [catalogModel("english", ["en"], true), catalogModel("german", ["de"], true)];
  mocks.download.mockImplementation(async () => {
    mocks.models = [
      { ...mocks.models[0]!, state: "installed", active: true },
      { ...mocks.models[1]!, state: landedState, active: false },
    ];
    mocks.statusModelId = "english";
    mocks.modelState = "ready";
    mocks.statusTier = "accelerated";
    return cancelled;
  });
  await using _screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  expect(mocks.voice.setup.language).toBe("de");
  await act(() => mocks.voice.setup.download());
  expect(mocks.selected).toEqual(selected);
  expect(mocks.voice.setup.error).toBe(error);
  expect(mocks.voice.setup.downloading).toBe(false);
  expect(mocks.voice.setup.step).toBe(landedState === "installed" && !error ? 1 : 0);
});

it("does not resend a failed recording after consent is revoked", async () => {
  setup({ destination: "env-a" });
  mocks.transcripts = [new Error("inference failed")];
  await using screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  await act(() => mocks.voice.stop());
  expect(mocks.voice.state.phase).toBe("error");
  setDestination(null);
  await screen.rerender(<Probe />);
  await act(() => mocks.voice.start());
  expect(mocks.transcribeCalls).toEqual(["env-a"]);
  expect(mocks.microphoneRequests).toEqual(["env-a"]);
  expect(mocks.committed).not.toHaveBeenCalled();
});

it("revokes across windows even before the storage event and survives stale preference writes", async () => {
  setup({ destination: "env-a" });
  await using _screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  expect(mocks.voice.state.phase).toBe("recording");
  const other = document.createElement("iframe");
  document.body.append(other);
  try {
    const storage = other.contentWindow!.localStorage;
    const key = "t3code:voice-audio-grant:v1";
    const grant = JSON.parse(storage.getItem(key)!) as { id: string };
    const canSend = bindAudioGrant(grant.id);
    expect(canSend()).toBe(true);
    const saved = pendingCloudAudioChoice({
      kind: "cloud",
      provider: "openai",
      environmentId: EnvironmentId.make("env-a"),
    });
    expect(canSend()).toBe(true);
    storage.removeItem(key);
    saved();
    expect(storage.getItem(key)).toBeNull();
    expect(canSend()).toBe(false);
    writeBrowserClientSettings({ ...DEFAULT_CLIENT_SETTINGS, wordWrap: false });
    await vi.waitFor(() => expect(mocks.voice.transcriptionEnvironmentId).toBeNull());
    expect(mocks.voice.state.phase).toBe("idle");
    await act(() => mocks.voice.stop());
    expect(mocks.transcribeCalls).toEqual([]);
    setDestination("env-a");
    expect(canSend()).toBe(false);
  } finally {
    other.remove();
  }
});

it.each(["not-json", JSON.stringify("off")])(
  "does not enable a pending provider over %s before the save completes",
  async (previous) => {
    setup();
    mocks.cloudVoiceCapable.add("env-b");
    mocks.modelState = "missing-model";
    window.localStorage.setItem("t3code:voice-audio-grant:v1", previous);
    const save = pendingCloudAudioChoice({
      kind: "cloud",
      environmentId: EnvironmentId.make("env-b"),
      provider: "xai",
    });
    await using _screen = await render(<Probe />);
    expect(mocks.voice.transcriptionEnvironmentId).toBeNull();
    if (previous === JSON.stringify("off")) expect(mocks.voice.available).toBe(false);
    await act(() => mocks.voice.start());
    expectNoAudioSent();
    await act(save);
    await act(() => mocks.voice.start());
    await act(() => mocks.voice.stop());
    expect(mocks.transcribeCalls).toEqual(["xai via env-b"]);
    expect(mocks.statusRequests).toEqual([]);
  },
);

it("sends audio to OpenRouter only under a device grant naming the exact model", async () => {
  setup();
  mocks.cloudVoiceCapable.add("env-b");
  const key = "t3code:voice-audio-grant:v1";
  const destination = { kind: "cloud", environmentId: "env-b", provider: "openrouter" };
  window.localStorage.setItem(key, JSON.stringify({ id: "no-model", destination }));
  {
    await using _screen = await render(<Probe />);
    await act(() => mocks.voice.start());
    expectNoAudioSent();
  }
  const model = "acme/transcribe-1";
  window.localStorage.setItem(
    key,
    JSON.stringify({ id: "model", destination: { ...destination, model } }),
  );
  await using _screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  await act(() => mocks.voice.stop());
  expect(mocks.transcribeCalls).toEqual([`openrouter:${model} via env-b`]);
  expect(mocks.statusRequests).toEqual([]);
});

it("uses neither destination when the cloud save marker cannot be read", async () => {
  setup({ destination: "env-a" });
  const key = "t3code:voice-audio-grant:v1";
  const previous = JSON.parse(window.localStorage.getItem(key)!) as { id: string };
  const canSendToPrevious = bindAudioGrant(previous.id);
  const save = pendingCloudAudioChoice({
    kind: "cloud",
    environmentId: EnvironmentId.make("env-b"),
    provider: "openai",
  });
  save();
  const getItem = Storage.prototype.getItem;
  using _blocked = vi.spyOn(Storage.prototype, "getItem").mockImplementation(function (
    this: Storage,
    k,
  ) {
    if (k.startsWith(`${key}:saved:`))
      throw new DOMException("Storage is blocked", "SecurityError");
    return getItem.call(this, k);
  });
  await using _screen = await render(<Probe />);
  expect(mocks.voice.transcriptionEnvironmentId).toBeNull();
  expect(canSendToPrevious()).toBe(false);
  expect(mocks.voice.available).toBe(false);
  await act(() => mocks.voice.start());
  expectNoAudioSent();
});

it("cleans text on a cloud-only draft environment only while cleanup is separately enabled", async () => {
  setup({ destination: "env-a" });
  mocks.voiceCapable.delete(THREAD_ENV);
  mocks.cloudVoiceCapable.add(THREAD_ENV);
  chooseTranscriptCleanup(true);
  const nearby = "x".repeat(1_024);
  mocks.draft = "unrelated private paragraph " + nearby;
  await using screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  await act(() => mocks.voice.stop());
  expect(mocks.transcribeCalls).toEqual(["env-a"]);
  expect(mocks.cleanupCalls).toEqual([THREAD_ENV]);
  expect(mocks.cleanupDraft).toHaveBeenCalledExactlyOnceWith({
    text: nearby,
    selection: { start: nearby.length, end: nearby.length },
  });
  expect(mocks.committed).toHaveBeenCalledExactlyOnceWith(
    mocks.draft + " Cleaned dictated",
    expect.anything(),
  );

  await act(() => mocks.voice.start());
  chooseTranscriptCleanup(false);
  await screen.rerender(<Probe />);
  await act(() => mocks.voice.stop());
  expect(mocks.cleanupCalls).toHaveLength(1);
});

// The settings model test must show what the model heard, not what a provider rewrote.
it.each([
  { cleanup: false, authorized: true },
  { cleanup: undefined, authorized: false },
])(
  "keeps a recording without authorized cleanup off the provider: $cleanup / $authorized",
  async ({ cleanup, authorized }) => {
    setup({ destination: "env-a" });
    mocks.cloudVoiceCapable.add(THREAD_ENV);
    chooseTranscriptCleanup(true);
    mocks.settings.speechCorrectionWord = "sorry";
    if (!authorized) mocks.canDictate.delete(THREAD_ENV);
    mocks.projectWords = { "proj-1": [{ term: "Acme", aliases: ["ack me"] }] };
    await using _screen = await render(
      <Probe {...(cleanup === undefined ? {} : { cleanup })} projectId="proj-1" />,
    );
    await act(() => mocks.voice.start());
    await act(() => mocks.voice.stop());
    expect(mocks.cleanupCalls).toEqual([]);
    expect(mocks.recordingOptions.at(-1)?.speechCustomWords).toEqual(mocks.projectWords["proj-1"]);
    expect(mocks.recordingOptions.at(-1)?.speechCorrectionWord).toBeUndefined();
    expect(mocks.transcribeCalls).toEqual(["env-a"]);
    expect(mocks.committed).toHaveBeenCalledExactlyOnceWith("dictated", expect.anything());
  },
);

it("skips renders when only unrelated environment presentation fields change", async () => {
  setup({ destination: "env-a" });
  const { Atom } = await import("effect/reactivity");
  const presentation = (voice: boolean, unrelated: number) => ({
    entry: { target: { label: THREAD_ENV } },
    unrelated,
    serverConfig: {
      environment: { capabilities: { voiceTranscription: voice, cloudVoiceTranscription: false } },
    },
  });
  const pinned = Atom.make<unknown>(presentation(true, 0));
  mocks.pinnedPresentation = pinned as Atom.Writable<unknown>;
  mocks.connected.add(THREAD_ENV);
  let commits = 0;
  await using _screen = await render(
    <AppAtomRegistryProvider>
      <Profiler id="probe" onRender={() => commits++}>
        <Probe />
      </Profiler>
    </AppAtomRegistryProvider>,
  );
  const before = commits;
  await act(async () => {
    appAtomRegistry.set(pinned as Atom.Writable<unknown>, presentation(true, 1));
  });
  await act(async () => {
    appAtomRegistry.set(pinned as Atom.Writable<unknown>, presentation(true, 2));
  });
  expect(commits).toBe(before);
  await act(async () => {
    appAtomRegistry.set(pinned as Atom.Writable<unknown>, presentation(false, 2));
  });
  expect(commits).toBeGreaterThan(before);
});

it("reads vocabulary when recording starts, without re-rendering on settings changes", async () => {
  setup({ destination: "env-a" });
  mocks.projectWords = { "proj-1": [{ term: "old", aliases: [] }] };
  await using _screen = await render(<Probe projectId="proj-1" />);
  // No render happens between this change and the start: only a read at start time sees it.
  mocks.projectWords = { "proj-1": [{ term: "fresh", aliases: ["fresh one"] }] };
  await act(() => mocks.voice.start());
  await act(() => mocks.voice.stop());
  expect(mocks.recordingOptions.at(-1)?.speechCustomWords).toEqual([
    { term: "fresh", aliases: ["fresh one"] },
  ]);
});

it("sends the project's vocabulary and name as hints, and the cue only with cleanup on", async () => {
  setup({ destination: "env-a" });
  mocks.settings.speechCustomWords = [{ term: "Effect", aliases: ["a fact"] }];
  mocks.settings.speechCorrectionWord = "scratch that";
  // Stored on the draft's environment under its project, never read from the audio destination.
  mocks.projectWords = { "proj-1": [{ term: "effect", aliases: ["affect"] }] };
  await using screen = await render(<Probe projectId="proj-1" projectName="Acme App" />);
  await act(() => mocks.voice.start());
  await act(() => mocks.voice.stop());
  expect(mocks.recordingOptions.at(-1)?.speechCustomWords).toEqual([
    { term: "effect", aliases: ["affect"] },
  ]);
  expect(mocks.recordingOptions.at(-1)?.speechHints).toEqual(["Acme App"]);
  expect(mocks.cleanupCalls).toEqual([]);

  chooseTranscriptCleanup(true);
  await screen.rerender(<Probe projectId="proj-1" projectName="Acme App" />);
  await act(() => mocks.voice.start());
  await act(() => mocks.voice.stop());
  expect(mocks.recordingOptions.at(-1)?.speechHints).toEqual(["scratch that", "Acme App"]);
  expect(mocks.cleanupOptions.at(-1)).toMatchObject({
    speechCorrectionWord: "scratch that",
    speechCustomWords: [{ term: "effect", aliases: ["affect"] }],
  });
  expect(mocks.recordingOptions.at(-1)?.speechCorrectionWord).toBe("scratch that");
  chooseTranscriptCleanup(false);
  await act(() => mocks.voice.start());
  await act(() => mocks.voice.stop());
  expect(mocks.recordingOptions.at(-1)?.speechCorrectionWord).toBeUndefined();
  expect(mocks.recordingOptions.at(-1)?.speechHints).not.toContain("scratch that");
});

it("shares one status probe per destination across every mounted editor", async () => {
  setup({ destination: "env-a" });
  await using _screen = await render(
    <>
      <Probe />
      <Probe />
      <Probe />
    </>,
  );
  expect(mocks.voice.available).toBe(true);
  expect(mocks.statusRequests).toEqual(["env-a"]);
});

it("lets the user retry after a status failure without reselecting the destination", async () => {
  setup({ destination: "env-a" });
  mocks.statusUnavailable = true;
  await using _screen = await render(<Probe />);
  expect(mocks.statusRequests).toEqual(["env-a"]);
  expect(mocks.voice.available).toBe(true);
  expect(mocks.microphoneRequests).toEqual([]);
  mocks.statusUnavailable = false;
  await act(() => mocks.voice.start());
  await act(() => mocks.voice.stop());
  expect(mocks.transcribeCalls).toEqual(["env-a"]);
});

it("delivers a queued submission for a persistent draft after switching owners", async () => {
  setup({ destination: "env-a" });
  const staleSubmit = vi.fn();
  const submit = vi.fn();
  await using screen = await render(<Probe ownerKey="thread-a" persistent />);
  await act(() => mocks.voice.start());
  expect(mocks.voice.state.phase).toBe("recording");
  await act(async () => {
    mocks.voice.submitAfterDictation(staleSubmit);
    mocks.voice.submitAfterDictation(submit);
    await screen.rerender(<Probe ownerKey="thread-b" persistent />);
  });
  await vi.waitFor(() => expect(submit).toHaveBeenCalledExactlyOnceWith("dictated"));
  expect(staleSubmit).not.toHaveBeenCalled();
  expect(mocks.storedDraft).toBe("dictated");
});

it.each([true, false])(
  "finishes before an older environment would refuse the recording when cloud is %s",
  async (cloud) => {
    setup({ destination: "env-a" });
    mocks.longRecordings = false;
    if (cloud) {
      mocks.cloudVoiceCapable.add("env-a");
      chooseAudioDestination({
        kind: "cloud",
        provider: "openai",
        environmentId: EnvironmentId.make("env-a"),
      });
    }
    await using _screen = await render(<Probe />);
    using _timers = fakeTimers();
    await act(() => mocks.voice.start());
    await act(() => vi.advanceTimersByTimeAsync(4 * 60_000));
    expect(mocks.voice.state.phase).toBe("recording");
    await act(() => vi.advanceTimersByTimeAsync(59_000));
    expect(mocks.transcribeCalls).toHaveLength(1);
    expect(mocks.committed).toHaveBeenCalledOnce();
  },
);

it.each([
  ["a cloud provider", true, true, "0:00 / 13:00"],
  ["an older environment", false, false, "0:00 / 4:55"],
  ["this environment", false, true, "0:00"],
])("shows when a recording for %s ends by itself", async (_name, cloud, longRecordings, time) => {
  setup({ destination: "env-a" });
  mocks.longRecordings = longRecordings;
  if (cloud) {
    mocks.cloudVoiceCapable.add("env-a");
    chooseAudioDestination({
      kind: "cloud",
      provider: "openai",
      environmentId: EnvironmentId.make("env-a"),
    });
  }
  const view = (ownerKey: string) => (
    <>
      <Probe ownerKey={ownerKey} persistent />
      <GlobalVoiceInputIndicator />
    </>
  );
  await using screen = await render(view("thread-a"));
  using _timers = fakeTimers();
  await act(() => mocks.voice.start());
  await screen.rerender(view("thread-b"));
  expect(screen.getByText(time, { exact: true }).query()).not.toBeNull();
});

it.each([
  ["inference failed", () => new Error("inference failed")],
  [
    "the environment explained why",
    () => new VoiceTranscriptionError({ code: "transcription-failed", message: "Rate limited" }),
  ],
])("offers to transcribe the kept recording again when %s", async (_name, failure) => {
  setup({ destination: "env-a" });
  mocks.transcripts = [failure()];
  const view = (ownerKey: string) => (
    <>
      <Probe ownerKey={ownerKey} persistent />
      <GlobalVoiceInputIndicator />
    </>
  );
  await using screen = await render(view("thread-a"));
  await act(() => mocks.voice.start());
  await screen.rerender(view("thread-b"));
  await screen.getByRole("button", { name: "Finish voice input" }).click();
  await screen.getByRole("button", { name: "Retry transcription" }).click();
  await vi.waitFor(() => expect(mocks.storedDraft).toBe("dictated"));
  expect(mocks.microphoneRequests).toEqual(["env-a"]);
});

it("transcribes the kept recording even after the model went missing", async () => {
  setup({ destination: "env-a" });
  mocks.transcripts = [new Error("inference failed")];
  await using screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  await act(() => mocks.voice.stop());
  expect(mocks.voice.state.recordingKept).toBe(true);
  mocks.modelState = "missing-model";
  // A reconnect reads the status again.
  mocks.prepared.delete("env-a");
  await screen.rerender(<Probe />);
  await vi.waitFor(() => expect(mocks.voice.status).toMatchObject({ state: "missing-model" }));
  await act(() => mocks.voice.start());
  expect(mocks.committed).toHaveBeenCalledExactlyOnceWith("dictated", expect.anything());
  expect(mocks.microphoneRequests).toEqual(["env-a"]);
  expect(mocks.voice.setup.open).toBe(false);
});

it("shows a quiet note for silence that clears itself", async () => {
  setup({ destination: "env-a" });
  mocks.transcripts = [""];
  const view = (ownerKey: string) => (
    <>
      <Probe ownerKey={ownerKey} persistent />
      <GlobalVoiceInputIndicator />
    </>
  );
  await using screen = await render(view("thread-a"));
  await act(() => mocks.voice.start());
  await screen.rerender(view("thread-b"));
  using _timers = fakeTimers();
  await act(async () => {
    (screen.getByRole("button", { name: "Finish voice input" }).element() as HTMLElement).click();
    await vi.advanceTimersByTimeAsync(0);
  });
  const note = page.getByText("No speech heard", { exact: true });
  expect(note.query()).not.toBeNull();
  expect(page.getByRole("button", { name: "Record again" }).query()).toBeNull();
  await act(() => vi.advanceTimersByTimeAsync(2_500));
  expect(note.query()).toBeNull();
});

it("reports a refused transcript and drops the send queued behind it", async () => {
  setup({ destination: "env-a" });
  const submit = vi.fn();
  mocks.committed.mockReturnValueOnce(false);
  await using _screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  await act(async () => mocks.voice.submitAfterDictation(submit));
  await vi.waitFor(() =>
    expect(mocks.voice.state).toMatchObject({ phase: "error", errorCode: "draft-changed" }),
  );
  expect(submit).not.toHaveBeenCalled();
});

it("drops a queued submission for a non-persistent draft when switching owners", async () => {
  setup({ destination: "env-a" });
  const submit = vi.fn();
  await using screen = await render(<Probe ownerKey="thread-a" />);
  await act(() => mocks.voice.start());
  expect(mocks.voice.state.phase).toBe("recording");
  await act(async () => {
    mocks.voice.submitAfterDictation(submit);
    await screen.rerender(<Probe ownerKey="thread-b" />);
  });
  await vi.waitFor(() => expect(mocks.voice.state.phase).toBe("idle"));
  expect(submit).not.toHaveBeenCalled();
  expect(toastManager.add).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ type: "warning", title: "Voice input stopped" }),
  );
});

it("stays quiet when the person cancels the recording", async () => {
  setup({ destination: "env-a" });
  await using _screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  await act(() => mocks.voice.cancel());
  expect(mocks.voice.state.phase).toBe("idle");
  expect(toastManager.add).not.toHaveBeenCalled();
});

it("cancels a persistent recording immediately on owner switch when the stored draft is gone", async () => {
  setup({ destination: "env-a" });
  await using screen = await render(<Probe ownerKey="thread-a" persistent />);
  await act(() => mocks.voice.start());
  expect(mocks.voice.state.phase).toBe("recording");
  mocks.storedDraft = null;
  await screen.rerender(<Probe ownerKey="thread-b" persistent />);
  await vi.waitFor(() => expect(mocks.voice.state.phase).toBe("idle"));
  expect(mocks.transcribeCalls).toEqual([]);
});

it.each([
  ["finishes a cloud recording before the provider would refuse its upload", true],
  ["leaves a local recording running", false],
])("%s", async (_name, cloud) => {
  setup({ destination: "env-a" });
  if (cloud) {
    mocks.cloudVoiceCapable.add("env-a");
    chooseAudioDestination({
      kind: "cloud",
      provider: "openai",
      environmentId: EnvironmentId.make("env-a"),
    });
  }
  await using _screen = await render(<Probe />);
  using _timers = fakeTimers();
  await act(() => mocks.voice.start());
  await act(() => vi.advanceTimersByTimeAsync(12 * 60_000));
  expect(mocks.voice.state.phase).toBe("recording");
  await act(() => vi.advanceTimersByTimeAsync(2 * 60_000));
  expect(mocks.transcribeCalls).toEqual(cloud ? ["openai via env-a"] : []);
  expect(mocks.committed).toHaveBeenCalledTimes(cloud ? 1 : 0);
});

it("does not re-render the recording editor for microphone levels", async () => {
  setup({ destination: THREAD_ENV });
  await using _screen = await render(<Probe />);
  await act(() => mocks.voice.start());
  const renders = mocks.renders;
  await act(() => {
    for (let tick = 1; tick <= 5; tick++) mocks.platformInput!.onLevel(tick / 5);
  });
  expect(mocks.voice.levelSource?.getActivity().level).toBe(1);
  expect(mocks.renders).toBe(renders);
  await act(() => mocks.platformInput!.onText({ committed: "live", tentative: "" }));
  expect(mocks.voice.preview).toEqual({ committed: "live", tentative: "" });
});

it("loads the model ahead only where this device agreed to send audio, and not while recording", async () => {
  setup({ destination: null });
  await using screen = await render(<Probe />);
  mocks.voice.prewarm();
  expect(mocks.prewarms).toEqual([]);
  await act(() => setDestination("env-a"));
  await screen.rerender(<Probe />);
  mocks.voice.prewarm();
  expect(mocks.prewarms).toEqual(["env-a"]);
  await act(() => mocks.voice.start());
  mocks.voice.prewarm();
  expect(mocks.prewarms).toEqual(["env-a"]);
});
