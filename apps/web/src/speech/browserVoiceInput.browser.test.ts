import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import { VoiceInputController } from "@t3tools/client-runtime/voice-input";
import {
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  EnvironmentId,
  type EnvironmentSpeechStatus,
} from "@t3tools/contracts";
import { decodeSpeechPcmRequest } from "@t3tools/shared/speech";
import { expect, it, vi } from "vite-plus/test";

import { stubGlobal } from "../../test/render";
import { resolveAppleSpeechLocale } from "./appleSpeech";
import { createBrowserPcmCapture } from "./browserPcmCapture";
import {
  createAppleSpeechVoiceInputPlatform,
  createBrowserVoiceInputPlatform,
} from "./browserVoiceInput";

vi.mock("../connection/runtime", async () => {
  const [{ Atom }, { layerRemoteHttpClient }] = await Promise.all([
    import("effect/reactivity"),
    import("@t3tools/client-runtime/rpc"),
  ]);
  return {
    connectionAtomRuntime: Atom.runtime(
      layerRemoteHttpClient((input, init) => globalThis.fetch(input, init)),
    ),
  };
});

function capture() {
  let receive: ((event: { data: Float32Array | "stopped" }) => void) | undefined;
  const stopTrack = vi.fn();
  const resources = new DisposableStack();
  resources.use(
    stubGlobal(
      "AudioContext",
      class extends EventTarget {
        audioWorklet = { addModule: async () => {} };
        createMediaStreamSource() {
          return { connect() {} };
        }
        resume = async () => {};
        close = async () => {};
      },
    ),
  );
  resources.use(
    stubGlobal(
      "AudioWorkletNode",
      class {
        port = {
          set onmessage(handler: typeof receive) {
            receive = handler;
          },
          postMessage(message: string) {
            if (message === "stop") receive?.({ data: "stopped" });
          },
          close() {},
        };
        connect() {}
        disconnect() {}
      },
    ),
  );
  const media = {
    getTracks: () => [{ stop: stopTrack, addEventListener() {} }],
  } as unknown as MediaStream;
  const getUserMedia = resources.use(
    vi.spyOn(navigator.mediaDevices, "getUserMedia").mockResolvedValue(media),
  );
  return {
    feed: (data: Float32Array) => receive?.({ data }),
    stopTrack,
    media,
    getUserMedia,
    [Symbol.dispose]: () => resources.dispose(),
  };
}

const target = new BearerConnectionTarget({
  environmentId: EnvironmentId.make("remote-transcription"),
  label: "Remote transcription",
  connectionId: "remote",
});
const prepared = {
  environmentId: target.environmentId,
  label: target.label,
  target,
  httpBaseUrl: "https://transcription.example.test",
  socketUrl: "wss://transcription.example.test/ws",
  httpAuthorization: { _tag: "Bearer" as const, token: "audio-grant" },
};
const status = {
  supported: true,
  state: "ready",
  modelId: "native-streaming",
  model: "Native streaming",
  size: 1,
  supportsStreaming: true,
  supportsBufferedStreaming: true,
  supportsTranslation: true,
  languages: ["en", "fr"],
  supportsLanguageDetection: false,
  acceleration: "cpu",
  modelUnloadTimeout: "never",
  gpuDevices: [],
  benchmarkTier: "cpu",
} satisfies EnvironmentSpeechStatus;

it("retains all PCM until stop, retries batch audio, and captures preferences before status resolves", async () => {
  using microphone = capture();
  let streaming = false;
  let options = { ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, speechLanguage: "fr" };
  const requests: Array<{ pcm: Uint8Array; options: typeof options }> = [];
  let resolveStatus!: (response: Response) => void;
  const pendingStatus = new Promise<Response>((resolve) => {
    resolveStatus = resolve;
  });
  const fetch = globalThis.fetch;
  using _network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (request.url === `${prepared.httpBaseUrl}/api/voice/status`)
      return (await pendingStatus).clone();
    if (request.url === `${prepared.httpBaseUrl}/api/voice/transcribe`) {
      expect(request.headers.get("authorization")).toBe("Bearer audio-grant");
      requests.push(decodeSpeechPcmRequest(new Uint8Array(await request.arrayBuffer())));
      return requests.length === 1
        ? new Response(null, { status: 503 })
        : Response.json({ text: "bonjour" });
    }
    return fetch(input, init);
  });
  const onError = vi.fn();
  const platform = createBrowserVoiceInputPlatform({
    prepared,
    hasAudioConsent: () => true,
    getStreamingEnabled: () => streaming,
    getTranscriptionOptions: () => options,
    getMicrophoneId: () => "",
    onLevel() {},
    onText() {},
    onError,
  });
  const commitDraft = vi.fn();
  const controller = new VoiceInputController({
    recorder: platform.recorder,
    retryFailedRecording: true,
    getTranscriber: () => platform.transcriber,
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => platform.cancelRecording(),
    deleteRecording: platform.deleteRecording,
    readDraft: () => ({
      ownerKey: "draft",
      text: "",
      selection: { start: 0, end: 0 },
      revision: 0,
    }),
    commitDraft,
    onStateChange() {},
  });
  using _controller = { [Symbol.dispose]: () => controller.dispose() };
  const start = controller.start();
  await vi.waitFor(() => expect(_network).toHaveBeenCalled());
  streaming = true;
  options = { ...options, speechLanguage: "en" };
  await start;
  expect(controller.currentState.phase).toBe("recording");
  microphone.feed(new Float32Array([0.125, -0.25]));
  microphone.feed(new Float32Array([0.5]));
  expect(requests).toHaveLength(0);
  const stop = controller.stop();
  await vi.waitFor(() => expect(microphone.stopTrack).toHaveBeenCalledOnce());
  resolveStatus(Response.json(status));
  await stop;
  expect(controller.currentState.phase).toBe("error");
  expect(platform.recorder.uri).not.toBeNull();
  await controller.start();
  expect(controller.currentState.phase).toBe("idle");
  expect(commitDraft).toHaveBeenCalledWith("bonjour", { start: 7, end: 7 });
  expect(requests).toHaveLength(2);
  for (const request of requests) {
    expect([...new Float32Array(request.pcm.slice().buffer)]).toEqual([0.125, -0.25, 0.5]);
    expect(request.options.speechLanguage).toBe("fr");
  }
  expect(platform.recorder.uri).toBeNull();
  expect(microphone.stopTrack).toHaveBeenCalledOnce();
  expect(onError).not.toHaveBeenCalled();
  streaming = false;
  await controller.start();
  microphone.feed(new Float32Array([0.4]));
  controller.cancel();
  await vi.waitFor(() => expect(microphone.stopTrack).toHaveBeenCalledTimes(2));
  expect(requests).toHaveLength(2);
  expect(platform.recorder.uri).toBeNull();
});

it.each([
  ["fr", ["en-US"], "fr"],
  ["auto", ["nl-NL", "en-US"], "en-US"],
] as const)(
  "resolves Apple Speech language %s with Mac preferences %j",
  (preference, system, expected) => {
    expect(resolveAppleSpeechLocale(["en-US", "fr-FR"], preference, system)).toBe(expected);
  },
);

it.each(["prepare", "transcribe"] as const)(
  "cancels Apple Speech while native %s is pending",
  async (stage) => {
    const entered = Promise.withResolvers<void>();
    const pending = Promise.withResolvers<{ ok: true; value: string }>();
    using _bridge = stubGlobal("desktopBridge", {
      appleSpeech: {
        prepare: async () => {
          if (stage !== "prepare") return { ok: true, value: "en-US" };
          entered.resolve();
          return pending.promise;
        },
        transcribe: async () => {
          entered.resolve();
          return pending.promise;
        },
      },
    });
    const platform = createAppleSpeechVoiceInputPlatform({
      hasAudioConsent: () => true,
      getTranscriptionOptions: () => DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
      getMicrophoneId: () => "",
      onLevel() {},
      onError() {},
    });
    const abort = new AbortController();
    using _cleanup = {
      [Symbol.dispose]: () => {
        abort.abort();
        pending.resolve({ ok: true, value: "late" });
        platform.cancelRecording();
      },
    };
    const options = { signal: abort.signal };
    const transcription = await platform.transcriber.prepare(options);
    const uri = URL.createObjectURL(new Blob([new Float32Array([0.5])]));
    using _blob = { [Symbol.dispose]: () => URL.revokeObjectURL(uri) };
    const result = transcription.transcribe(uri, options);
    await entered.promise;
    abort.abort();
    await expect(result).rejects.toThrow();
  },
);

it("streams the opening audio in order when the destination becomes ready during capture", async () => {
  using microphone = capture();
  const feed = vi.fn();
  const finish = vi.fn(async () => "hello");
  const ready = Promise.withResolvers<void>();
  const platform = createBrowserPcmCapture(
    {
      getMicrophoneId: () => "",
      onLevel() {},
      onError() {},
    },
    async () => {
      await ready.promise;
      return { locale: "en", streaming: { feed, finish }, transcribe: async () => "" };
    },
  );
  const abort = new AbortController();
  using _abort = {
    [Symbol.dispose]: () => {
      abort.abort();
      platform.cancelRecording();
    },
  };
  const transcription = await platform.transcriber.prepare({ signal: abort.signal });
  await platform.recorder.prepareToRecordAsync(abort.signal);
  platform.recorder.record();
  const opening = new Float32Array([0.125]);
  const continuing = new Float32Array([0.25]);
  microphone.feed(opening);
  expect(feed).not.toHaveBeenCalled();
  ready.resolve();
  await vi.waitFor(() => expect(feed).toHaveBeenCalledExactlyOnceWith(opening));
  microphone.feed(continuing);
  await platform.recorder.stop();
  expect(feed.mock.calls).toEqual([[opening], [continuing]]);
  await expect(transcription.streaming?.finish({ signal: abort.signal })).resolves.toBe("hello");
});

it.each([
  ["while recording", true],
  ["before it opens", false],
])("keeps the whole recording when live transcription fails %s", async (_name, opened) => {
  using microphone = capture();
  const sockets: EventTarget[] = [];
  using _socket = stubGlobal(
    "WebSocket",
    class extends EventTarget {
      constructor() {
        super();
        sockets.push(this);
      }
      send() {}
      close() {}
    },
  );
  const recordings: number[][] = [];
  const fetch = globalThis.fetch;
  using network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (request.url.endsWith("/api/voice/status")) return Response.json(status);
    if (request.url.includes("/api/auth/websocket-ticket/"))
      return opened
        ? Response.json({ ticket: "stream-ticket", expiresAt: "2030-01-01T00:00:00.000Z" })
        : new Response(null, { status: 503 });
    if (request.url.endsWith("/api/voice/transcribe")) {
      const { pcm } = decodeSpeechPcmRequest(new Uint8Array(await request.arrayBuffer()));
      recordings.push([...new Float32Array(pcm.slice().buffer)]);
      return recordings.length === 1
        ? new Response(null, { status: 503 })
        : Response.json({ text: "all of it" });
    }
    return fetch(input, init);
  });
  const onError = vi.fn();
  const onText = vi.fn();
  const platform = createBrowserVoiceInputPlatform({
    prepared,
    hasAudioConsent: () => true,
    getStreamingEnabled: () => true,
    getTranscriptionOptions: () => DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
    getMicrophoneId: () => "",
    onLevel() {},
    onText,
    onError,
  });
  const commitDraft = vi.fn();
  const controller = new VoiceInputController({
    recorder: platform.recorder,
    retryFailedRecording: true,
    getTranscriber: () => platform.transcriber,
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => platform.cancelRecording(),
    deleteRecording: platform.deleteRecording,
    readDraft: () => ({ ownerKey: "draft", text: "", selection: { start: 0, end: 0 } }),
    commitDraft,
    onStateChange() {},
  });
  using _controller = { [Symbol.dispose]: () => controller.dispose() };
  await controller.start();
  microphone.feed(new Float32Array([0.25]));
  if (opened) {
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    sockets[0]!.dispatchEvent(new Event("close"));
    expect(onText).toHaveBeenLastCalledWith(null);
  } else {
    await vi.waitFor(() =>
      expect(
        network.mock.calls.some(([input]) =>
          String(input instanceof Request ? input.url : input).includes("websocket-ticket"),
        ),
      ).toBe(true),
    );
  }
  microphone.feed(new Float32Array([0.5]));
  expect(controller.currentState.phase).toBe("recording");
  await controller.stop();
  expect(controller.currentState).toMatchObject({ phase: "error", errorAction: "retry" });
  await controller.start();
  expect(commitDraft).toHaveBeenCalledExactlyOnceWith("all of it", { start: 9, end: 9 });
  expect(recordings).toEqual([
    [0.25, 0.5],
    [0.25, 0.5],
  ]);
  expect(platform.recorder.uri).toBeNull();
  expect(onError).not.toHaveBeenCalled();
});

it.each([
  ["keeps a recording whose connection drops as it starts", 503, "recording"],
  ["stops at once when the environment cannot transcribe", 200, "error"],
] as const)("%s", async (_name, firstStatus, phase) => {
  using microphone = capture();
  const answers = [Promise.withResolvers<Response>()];
  const pcm: number[][] = [];
  const fetch = globalThis.fetch;
  using _network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (request.url.endsWith("/api/voice/status")) {
      const answer = answers.shift();
      return answer ? answer.promise : Response.json(status);
    }
    if (request.url.endsWith("/api/voice/transcribe")) {
      const body = decodeSpeechPcmRequest(new Uint8Array(await request.arrayBuffer()));
      pcm.push([...new Float32Array(body.pcm.slice().buffer)]);
      return Response.json({ text: "all of it" });
    }
    return fetch(input, init);
  });
  const [answer] = answers;
  const controllerRef: { current: VoiceInputController | null } = { current: null };
  const platform = createBrowserVoiceInputPlatform({
    prepared,
    hasAudioConsent: () => true,
    getStreamingEnabled: () => true,
    getTranscriptionOptions: () => DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
    getMicrophoneId: () => "",
    onLevel() {},
    onText() {},
    onError: (message) => void controllerRef.current?.interruptRecording(message),
  });
  const commitDraft = vi.fn();
  const controller = new VoiceInputController({
    recorder: platform.recorder,
    retryFailedRecording: true,
    getTranscriber: () => platform.transcriber,
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => platform.cancelRecording(),
    deleteRecording: platform.deleteRecording,
    readDraft: () => ({ ownerKey: "draft", text: "", selection: { start: 0, end: 0 } }),
    commitDraft,
    onStateChange() {},
  });
  controllerRef.current = controller;
  using _controller = { [Symbol.dispose]: () => controller.dispose() };
  await controller.start();
  microphone.feed(new Float32Array([0.25]));
  const settled = vi.spyOn(controller, "interruptRecording");
  answer!.resolve(
    firstStatus === 200
      ? Response.json({ supported: false, reason: "No local transcription here" })
      : new Response(null, { status: firstStatus }),
  );
  if (phase === "error") {
    await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce());
    expect(controller.currentState).toMatchObject({ phase, error: "No local transcription here" });
    return;
  }
  microphone.feed(new Float32Array([0.5]));
  await controller.stop();
  expect(settled).not.toHaveBeenCalled();
  expect(commitDraft).toHaveBeenCalledExactlyOnceWith("all of it", { start: 9, end: 9 });
  expect(pcm).toEqual([[0.25, 0.5]]);
});

it.each([
  { native: true, enabled: true, buffered: true, live: true },
  { native: true, enabled: false, buffered: true, live: false },
  { native: false, enabled: false, buffered: true, live: true },
  { native: false, enabled: true, buffered: true, live: true },
  { native: false, enabled: false, buffered: false, live: false },
])(
  "selects the destination model's processing path and streams only once audio flows: %j",
  async ({ native, enabled, buffered, live }) => {
    using microphone = capture();
    const prompt = Promise.withResolvers<MediaStream>();
    microphone.getUserMedia.mockReturnValueOnce(prompt.promise);
    const onStatus = vi.fn();
    const sockets: string[] = [];
    using _socket = stubGlobal(
      "WebSocket",
      class extends EventTarget {
        constructor(url: string) {
          super();
          sockets.push(url);
        }
        close() {}
      },
    );
    using _network = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/api/voice/status"))
        return Response.json({
          ...status,
          supportsStreaming: native,
          supportsBufferedStreaming: buffered,
        });
      if (request.url.includes("/api/auth/websocket-ticket/"))
        return Response.json({ ticket: "stream-ticket", expiresAt: "2030-01-01T00:00:00.000Z" });
      throw new Error(`Unexpected request: ${request.url}`);
    });
    const abort = new AbortController();
    const platform = createBrowserVoiceInputPlatform({
      prepared,
      hasAudioConsent: () => true,
      getStatusListener: () => onStatus,
      getStreamingEnabled: () => enabled,
      getTranscriptionOptions: () => ({
        ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        speechTranslateToEnglish: true,
        speechLanguage: "fr",
      }),
      getMicrophoneId: () => "",
      onLevel() {},
      onText() {},
      onError() {},
    });
    using _abort = {
      [Symbol.dispose]: () => {
        abort.abort();
        platform.cancelRecording();
      },
    };
    const transcription = await platform.transcriber.prepare({ signal: abort.signal });
    const preparing = platform.recorder.prepareToRecordAsync(abort.signal);
    await vi.waitFor(() => expect(onStatus).toHaveBeenCalledOnce());
    // An unanswered microphone prompt can outlast the environment's 15 second idle timeout.
    expect(sockets).toEqual([]);
    prompt.resolve(microphone.media);
    await preparing;
    platform.recorder.record();
    await vi.waitFor(() => expect(transcription.locale).toBe(native && enabled ? "fr" : "en"));
    expect(Boolean(transcription.streaming)).toBe(live);
    expect(sockets).toEqual(
      live ? ["wss://transcription.example.test/ws/voice?wsTicket=stream-ticket"] : [],
    );
  },
);

it("hands Apple Speech the recording as Float32 samples", async () => {
  const transcribe = vi.fn(async (_input: { locale: string; pcm: Uint8Array }) => ({
    ok: true,
    value: "hello",
  }));
  using microphone = capture();
  using _bridge = stubGlobal("desktopBridge", {
    appleSpeech: { prepare: async () => ({ ok: true, value: "en-US" }), transcribe },
  });
  const platform = createAppleSpeechVoiceInputPlatform({
    hasAudioConsent: () => true,
    getTranscriptionOptions: () => DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
    getMicrophoneId: () => "",
    onLevel() {},
    onError() {},
  });
  const abort = new AbortController();
  using _cleanup = { [Symbol.dispose]: () => platform.cancelRecording() };
  const transcription = await platform.transcriber.prepare({ signal: abort.signal });
  await platform.recorder.prepareToRecordAsync(abort.signal);
  platform.recorder.record();
  microphone.feed(new Float32Array([0.5, -1]));
  await platform.recorder.stop();
  const uri = platform.recorder.uri!;
  await expect(transcription.transcribe(uri, { signal: abort.signal })).resolves.toBe("hello");
  platform.deleteRecording(uri);
  const [{ pcm }] = transcribe.mock.calls[0]!;
  expect([...new Float32Array(pcm.slice().buffer)]).toEqual([0.5, -1]);
});

it.each([
  ["moves a long recording out of the page's memory", true],
  ["keeps a long recording for a destination that is still preparing", false],
])("%s without losing any of it", async (_name, prepared) => {
  using microphone = capture();
  const ready = Promise.withResolvers<void>();
  if (prepared) ready.resolve();
  const live: number[] = [];
  const platform = createBrowserPcmCapture(
    { getMicrophoneId: () => "", onLevel() {}, onError() {} },
    async () => {
      await ready.promise;
      return {
        locale: "en",
        streaming: { feed: (pcm) => live.push(pcm[0]!), finish: async () => "" },
        transcribe: async () => "",
      };
    },
  );
  const abort = new AbortController();
  using _cleanup = { [Symbol.dispose]: () => platform.cancelRecording() };
  await platform.transcriber.prepare({ signal: abort.signal });
  await platform.recorder.prepareToRecordAsync(abort.signal);
  platform.recorder.record();
  using blob = vi.spyOn(globalThis, "Blob");
  const levels = Array.from({ length: 5 }, (_, index) => (index + 1) / 16);
  for (const level of levels) microphone.feed(new Float32Array(400_000).fill(level));
  // Each chunk is 25 seconds, so two of them fill a part.
  expect(blob).toHaveBeenCalledTimes(prepared ? 2 : 0);
  ready.resolve();
  await vi.waitFor(() => expect(live).toEqual(levels));
  await platform.recorder.stop();
  const uri = platform.recorder.uri!;
  const response = await fetch(uri);
  const recorded = new Int16Array(await response.arrayBuffer());
  platform.deleteRecording(uri);
  expect(recorded).toHaveLength(2_000_000);
  expect(levels.map((_, index) => recorded[index * 400_000]! / 32768)).toEqual(levels);
  expect(recorded.at(-1)! / 32768).toBe(levels.at(-1));
});
