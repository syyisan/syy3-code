import {
  VoiceTranscriptionError,
  type PreparedVoiceTranscription,
  type VoiceRecorder,
  type VoiceStreamingSession,
  type VoiceInputErrorCode,
  type VoiceTranscriptionOptions,
} from "@t3tools/client-runtime/voice-input";
import { encodeSpeechPcm16, speechPcm16ToFloat32 } from "@t3tools/shared/speech";
import * as Schema from "effect/Schema";
import { requestMicrophone } from "./requestMicrophone";
import workletUrl from "./pcmWorklet.ts?worker&url";
import { msg } from "gt-react";
import { m } from "../i18n/messages";

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);
/** A request that failed on the way, unlike a destination that answered it cannot transcribe. */
const isTransientFailure = (cause: unknown) =>
  !isVoiceTranscriptionError(cause) || cause.code === "transcription-failed";

/** About half a minute. Whole parts become Blobs, which the browser can keep out of the page's memory. */
const PART_BYTES = 1024 * 1024;

/** A track can mute for a moment (a device renegotiating) and recover with the take intact. */
const MUTE_GRACE_MS = 1_000;

const preparationError = (code: "preparation-failed" | "transcription-failed", cause: unknown) =>
  new VoiceTranscriptionError({
    code,
    message: isVoiceTranscriptionError(cause)
      ? cause.message
      : m(msg("Could not prepare voice transcription.")),
    cause,
  });

type PreparedBrowserTranscription = PreparedVoiceTranscription & {
  readonly streaming?: VoiceStreamingSession & { readonly feed: (pcm: Float32Array) => void };
};

export function createBrowserPcmCapture(
  input: {
    readonly getMicrophoneId: () => string | Promise<string>;
    readonly onLevel: (level: number) => void;
    readonly onError: (message: string, code?: VoiceInputErrorCode) => void;
  },
  prepare: (
    options: VoiceTranscriptionOptions,
    canStream: () => boolean,
    /** Settles once audio flows, or once it never will; `canStream` tells which. */
    recording: Promise<void>,
  ) => Promise<PreparedBrowserTranscription>,
) {
  let stream: MediaStream | undefined;
  let recordingUri: string | null = null;
  // The recording as 16-bit PCM: finished parts, then the chunks since the last one.
  let parts: Blob[] = [];
  let chunks: Uint8Array<ArrayBuffer>[] = [];
  let chunkBytes = 0;
  // Set while a destination that may stream is still preparing, because it is fed `chunks` first.
  let awaitingDestination: object | undefined;
  let audioContext: AudioContext | undefined;
  let worklet: AudioWorkletNode | undefined;
  let signal: AbortSignal | undefined;
  let stopAcceptingAudio: (() => void) | undefined;
  let feed: ((pcm: Float32Array) => void) | undefined;
  let muteTimeout: ReturnType<typeof setTimeout> | undefined;
  let recordingStarted: (() => void) | undefined;
  let hasRecorded = false;
  let checkingMute = false;
  let onRecord: (() => void) | undefined;
  let stopped:
    | { readonly resolve: () => void; readonly reject: (error: Error) => void }
    | undefined;

  const discardAudio = () => {
    parts = [];
    chunks = [];
    chunkBytes = 0;
  };

  const cleanupCapture = () => {
    clearTimeout(muteTimeout);
    muteTimeout = undefined;
    checkingMute = false;
    onRecord = undefined;
    worklet?.disconnect();
    worklet?.port.close();
    worklet = undefined;
    stream?.getTracks().forEach((track) => track.stop());
    stream = undefined;
    void audioContext?.close();
    audioContext = undefined;
    stopped?.resolve();
    stopped = undefined;
    discardAudio();
    stopAcceptingAudio?.();
    stopAcceptingAudio = undefined;
    feed = undefined;
    recordingStarted?.();
    recordingStarted = undefined;
    input.onLevel(0);
  };

  /** `uri` holds 16 kHz mono PCM16. */
  const recorder: VoiceRecorder = {
    get uri() {
      return recordingUri;
    },
    prepareToRecordAsync: async () => {
      const captureSignal = signal;
      if (!captureSignal) throw new Error(m(msg("Voice transcription is not prepared.")));
      captureSignal.throwIfAborted();
      if (recordingUri) URL.revokeObjectURL(recordingUri);
      recordingUri = null;
      discardAudio();
      const microphoneId = await input.getMicrophoneId();
      captureSignal.throwIfAborted();
      const captured = await new Promise<MediaStream>((resolve, reject) => {
        const onAbort = () => reject(captureSignal.reason);
        const permission = requestMicrophone(microphoneId, captureSignal);
        captureSignal.addEventListener("abort", onAbort, { once: true });
        void permission.then(
          (media) => {
            captureSignal.removeEventListener("abort", onAbort);
            if (captureSignal.aborted) media.getTracks().forEach((track) => track.stop());
            else resolve(media);
          },
          (error: unknown) => {
            captureSignal.removeEventListener("abort", onAbort);
            reject(error);
          },
        );
      });
      if (captureSignal.aborted) {
        captured.getTracks().forEach((track) => track.stop());
        captureSignal.throwIfAborted();
      }
      stream = captured;
      try {
        const onTrackSilenced = () => {
          clearTimeout(muteTimeout);
          muteTimeout = undefined;
          checkingMute = false;
          if (captureSignal.aborted) return;
          input.onError(m(msg("The microphone disconnected.")), "microphone-disconnected");
        };
        let recording = false;
        const onTrackMuted = () => {
          // Until recording starts no samples arrive that could show the flag is wrong.
          if (!recording || muteTimeout !== undefined) return;
          muteTimeout = setTimeout(() => {
            muteTimeout = undefined;
            checkingMute = true;
            // Only the audio thread knows when sound was captured; a busy page gets chunks late.
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
            worklet?.port.postMessage("check-sound");
          }, MUTE_GRACE_MS);
        };
        onRecord = () => {
          recording = true;
          // No event fires for a state the track already had.
          if (captured.getTracks().some((track) => track.muted)) onTrackMuted();
        };
        for (const track of captured.getTracks()) {
          track.addEventListener("ended", onTrackSilenced, { once: true });
          // A muted track stays live and usually delivers only silence, but Windows can flag a
          // microphone that still delivers sound.
          track.addEventListener("mute", onTrackMuted);
          track.addEventListener("unmute", () => {
            clearTimeout(muteTimeout);
            muteTimeout = undefined;
            checkingMute = false;
          });
          if (track.readyState === "ended") onTrackSilenced();
        }
        const context = new AudioContext();
        audioContext = context;
        await context.audioWorklet.addModule(workletUrl);
        captureSignal.throwIfAborted();
        const node = new AudioWorkletNode(context, "t3-pcm-capture", { channelCount: 1 });
        worklet = node;
        node.port.onmessage = ({
          data,
        }: MessageEvent<Float32Array<ArrayBuffer> | number | "stopped" | "sound" | "silence">) => {
          if (captureSignal.aborted) return;
          if (data === "sound" || data === "silence") {
            if (checkingMute && data === "silence") onTrackSilenced();
            checkingMute = false;
            return;
          }
          if (data === "stopped") {
            stopped?.resolve();
            return;
          }
          if (typeof data === "number") {
            input.onLevel(data);
            return;
          }
          // Kept even while streaming, so a stream that breaks does not lose the recording.
          const samples = encodeSpeechPcm16(data);
          chunks.push(samples);
          chunkBytes += samples.byteLength;
          feed?.(data);
          if (!awaitingDestination && chunkBytes >= PART_BYTES) {
            parts.push(new Blob(chunks));
            chunks = [];
            chunkBytes = 0;
          }
        };
        node.onprocessorerror = () => {
          stopped?.reject(new Error(m(msg("Microphone processing failed."))));
          input.onError(m(msg("Microphone processing failed.")), "microphone-failed");
        };
        context.createMediaStreamSource(captured).connect(node);
        // The processor emits silence, keeping the graph active without microphone playback.
        node.connect(context.destination);
        await context.resume();
        captureSignal.throwIfAborted();
        // Registered after resume so only a context that later leaves "running" is reported;
        // the identity check skips the "closed" change from our own cleanup.
        context.addEventListener("statechange", () => {
          if (audioContext !== context || context.state === "running") return;
          const message = m(msg("Microphone processing failed."));
          stopped?.reject(new Error(message));
          input.onError(message, "microphone-failed");
        });
      } catch (error) {
        cleanupCapture();
        throw error;
      }
    },
    record: () => {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      worklet?.port.postMessage("start");
      hasRecorded = true;
      onRecord?.();
      recordingStarted?.();
      recordingStarted = undefined;
    },
    stop: async () => {
      if (!worklet) return;
      if (signal?.aborted) {
        cleanupCapture();
        return;
      }
      const pending = new Promise<void>((resolve, reject) => {
        stopped = { resolve, reject };
      });
      const timeout = setTimeout(
        () => stopped?.reject(new Error(m(msg("Microphone capture did not stop.")))),
        5_000,
      );
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      worklet.port.postMessage("stop");
      try {
        await pending;
        if (parts.length || chunks.length) {
          const blob = new Blob([...parts, ...chunks], { type: "application/octet-stream" });
          recordingUri = URL.createObjectURL(blob);
        }
      } finally {
        clearTimeout(timeout);
        cleanupCapture();
      }
    },
  };

  return {
    recorder,
    cancelRecording: cleanupCapture,
    deleteRecording: (uri: string) => {
      URL.revokeObjectURL(uri);
      if (recordingUri === uri) recordingUri = null;
    },
    transcriber: {
      prepare: async (options: VoiceTranscriptionOptions): Promise<PreparedVoiceTranscription> => {
        signal = options.signal;
        hasRecorded = false;
        let acceptingAudio = true;
        const preparation = {};
        awaitingDestination = preparation;
        stopAcceptingAudio = () => {
          acceptingAudio = false;
        };
        const canStream = () => acceptingAudio && !options.signal.aborted;
        const recording = Promise.withResolvers<void>();
        recordingStarted = recording.resolve;
        options.signal.addEventListener("abort", () => recording.resolve(), { once: true });
        let streaming: VoiceStreamingSession | undefined;
        let destination: PreparedBrowserTranscription | undefined;
        const pending = prepare(options, canStream, recording.promise)
          .then((prepared) => {
            options.signal.throwIfAborted();
            destination = prepared;
            if (canStream() && prepared.streaming) {
              const live = prepared.streaming;
              streaming = {
                finish: async (finishOptions) => {
                  try {
                    return await live.finish(finishOptions);
                  } catch (error) {
                    if (finishOptions.signal.aborted || !recordingUri) throw error;
                    // Cleared first: the controller keeps a failed recording only when not streaming.
                    streaming = undefined;
                    return prepared.transcribe(recordingUri, finishOptions);
                  }
                },
              };
              feed = live.feed;
              for (const chunk of chunks)
                feed(new Float32Array(speechPcm16ToFloat32(chunk).buffer));
            }
            return prepared;
          })
          .catch((cause: unknown) => {
            const kept = hasRecorded && isTransientFailure(cause);
            const error = preparationError(
              kept ? "transcription-failed" : "preparation-failed",
              cause,
            );
            if (canStream() && !kept) input.onError(error.message);
            throw error;
          })
          .finally(() => {
            if (awaitingDestination === preparation) awaitingDestination = undefined;
          });
        void pending.catch(() => {});
        return {
          get locale() {
            return destination?.locale ?? "auto";
          },
          get streaming() {
            return streaming;
          },
          async transcribe(uri, transcriptionOptions) {
            const prepared = await pending.catch(async (error: VoiceTranscriptionError) => {
              if (error.code === "preparation-failed" || transcriptionOptions.signal.aborted)
                throw error;
              // The recording outlived a dropped connection, so ask the destination again.
              return prepare(transcriptionOptions, () => false, Promise.resolve()).catch(
                (cause: unknown) => {
                  throw preparationError(
                    isTransientFailure(cause) ? "transcription-failed" : "preparation-failed",
                    cause,
                  );
                },
              );
            });
            destination = prepared;
            return prepared.transcribe(uri, transcriptionOptions);
          },
        };
      },
    },
  };
}
