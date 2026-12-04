import { describe, expect, it } from "@effect/vitest";
import {
  DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
  EnvironmentId,
  type EnvironmentSpeechModel,
} from "@t3tools/contracts";
import { encodeSpeechPcmRequest, speechPcm16ToFloat32 } from "@t3tools/shared/speech";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { TestClock } from "effect/testing";
import { HttpClient, HttpClientResponse } from "effect/http";

import { BearerConnectionTarget, type PreparedConnection } from "../connection/model.ts";
import { errorI18nMessage } from "../errors/translatable.ts";
import * as RpcHttp from "../rpc/http.ts";
import {
  downloadEnvironmentSpeechModel,
  installEnvironmentSpeechModel,
  linkEnvironmentSpeechModels,
  prewarmEnvironmentSpeech,
  selectEnvironmentSpeechModel,
  speechModelDownloadErrorDetail,
  transcribeCloudPcm,
  transcribeEnvironmentPcm,
  unloadEnvironmentSpeechModel,
  updateEnvironmentSpeechAcceleration,
} from "./environment.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const PREPARED: PreparedConnection = {
  environmentId: ENVIRONMENT_ID,
  label: "Remote environment",
  httpBaseUrl: "https://remote.example.test",
  socketUrl: "wss://remote.example.test/ws",
  httpAuthorization: { _tag: "Bearer", token: "token" },
  target: new BearerConnectionTarget({
    environmentId: ENVIRONMENT_ID,
    label: "Remote environment",
    connectionId: "connection-1",
  }),
};

const model = (
  state: EnvironmentSpeechModel["state"],
  active: boolean,
): EnvironmentSpeechModel => ({
  id: "voxtral-mini",
  name: "Voxtral Mini",
  description: "",
  size: 1,
  languages: ["en"],
  accuracy: 1,
  speed: 1,
  recommended: false,
  supportsStreaming: false,
  supportsLanguageDetection: false,
  supportsTranslation: false,
  active,
  state,
});

describe("installEnvironmentSpeechModel", () => {
  it.effect.each([
    {
      name: "keeps the current model after a cancelled download",
      downloaded: model("downloadable", false),
      selects: false,
    },
    {
      name: "selects the model once its download finishes",
      downloaded: model("installed", false),
      selects: true,
    },
    {
      name: "leaves a model already in use alone",
      downloaded: model("installed", true),
      selects: false,
    },
  ])("$name", ({ downloaded, selects }) =>
    Effect.gen(function* () {
      const paths: string[] = [];
      const client = HttpClient.make((request) => {
        const path = new URL(request.url).pathname;
        paths.push(path);
        const answer = path.endsWith("/select") ? model("installed", true) : downloaded;
        return Effect.succeed(
          HttpClientResponse.fromWeb(request, Response.json({ models: [answer] })),
        );
      });

      const { models } = yield* installEnvironmentSpeechModel(PREPARED, downloaded.id).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );

      expect(paths).toEqual([
        "/api/voice/models/download",
        ...(selects ? ["/api/voice/models/select"] : []),
      ]);
      expect(models[0]?.active).toBe(selects || downloaded.active);
    }),
  );

  it.effect("keeps the current model when cancellation leaves the weights installed", () =>
    Effect.gen(function* () {
      const downloaded = model("installed", false);
      const client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json(
              new URL(request.url).pathname.endsWith("/select")
                ? { models: [model("installed", true)] }
                : { models: [downloaded], cancelled: true },
            ),
          ),
        ),
      );
      const { models } = yield* installEnvironmentSpeechModel(PREPARED, downloaded.id).pipe(
        Effect.provideService(HttpClient.HttpClient, client),
      );
      expect(models).toEqual([downloaded]);
    }),
  );
});

describe("transcribeEnvironmentPcm", () => {
  const s16le = new Uint8Array(new Int16Array([16384, -32768]).buffer);
  it.effect.each([
    { name: "uploads 16-bit PCM as recorded to a server that reads it", voicePcm16: true },
    { name: "widens 16-bit PCM to Float32 for an older server", voicePcm16: false },
  ])("$name", ({ voicePcm16 }) =>
    Effect.gen(function* () {
      let body: ArrayBuffer | undefined;
      yield* transcribeEnvironmentPcm(
        {
          ...PREPARED,
          descriptor: {
            environmentId: PREPARED.environmentId,
            label: "Speech",
            platform: { os: "linux", arch: "x64" },
            serverVersion: "1.0.0",
            capabilities: { repositoryIdentity: true, voicePcm16 },
          },
        },
        { s16le },
        DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        () => true,
      ).pipe(
        Effect.provide(
          RpcHttp.layerRemoteHttpClient(async (input, init) => {
            body = await new Request(input, init).arrayBuffer();
            return Response.json({ text: "hello" });
          }),
        ),
      );
      expect(new Uint8Array(body!)).toEqual(
        encodeSpeechPcmRequest(
          voicePcm16 ? { s16le } : speechPcm16ToFloat32(s16le),
          DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        ),
      );
    }),
  );
});

describe("linkEnvironmentSpeechModels", () => {
  it.effect("says when no file at the path matches a supported model", () =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        linkEnvironmentSpeechModels(PREPARED, "/models/other.gguf").pipe(
          Effect.provide(
            RpcHttp.layerRemoteHttpClient(() =>
              Promise.resolve(
                Response.json(
                  {
                    _tag: "EnvironmentRequestInvalidError",
                    code: "invalid_request",
                    reason: "speech_model_unmatched",
                    traceId: "trace-1",
                  },
                  { status: 400 },
                ),
              ),
            ),
          ),
        ),
      );
      expect(errorI18nMessage(error)).toEqual([
        "No file at that path matches a supported model variant that is not installed yet.",
      ]);
    }),
  );
});

describe("prewarmEnvironmentSpeech", () => {
  const status = {
    supported: true,
    state: "ready",
    modelId: "test-model",
    model: "Test model",
    size: 1,
    supportsStreaming: true,
    supportsConcurrentPreparation: true,
    supportsTranslation: false,
    acceleration: "auto",
    benchmarkTier: "cpu",
    modelUnloadTimeout: "min_15",
    gpuDevices: [],
  };
  const environment = (overrides: object = {}) => {
    const requests: string[] = [];
    const http = RpcHttp.layerRemoteHttpClient(async (input, init) => {
      const path = new URL(new Request(input, init).url).pathname;
      requests.push(path);
      if (path.endsWith("/status")) return Response.json({ ...status, ...overrides });
      return path.endsWith("/prepare") ? new Response(null) : Response.json({ models: [] });
    });
    return { requests, http, prepared: { ...PREPARED } };
  };
  const hover = Effect.fn("test.hover")(function* (
    prepared: PreparedConnection,
    canSend: () => boolean = () => true,
  ) {
    let request: Parameters<Parameters<typeof prewarmEnvironmentSpeech>[1]>[0] | undefined;
    const settled = Promise.withResolvers<boolean>();
    prewarmEnvironmentSpeech(
      prepared,
      (effect) => {
        request = effect;
        return settled.promise;
      },
      canSend,
    );
    if (request) settled.resolve(yield* request);
  });

  it.effect("loads the model once for repeated hovers, and again after another is chosen", () => {
    const { requests, prepared, http } = environment();
    return Effect.gen(function* () {
      yield* hover(prepared);
      yield* hover(prepared);
      expect(requests).toEqual(["/api/voice/status", "/api/voice/models/prepare"]);
      yield* selectEnvironmentSpeechModel(prepared, "other");
      yield* hover(prepared);
      expect(requests.filter((path) => path.endsWith("/prepare"))).toHaveLength(2);
    }).pipe(Effect.provide(http));
  });

  it.effect("loads the model again after its hardware is changed", () => {
    const { requests, prepared, http } = environment();
    return Effect.gen(function* () {
      yield* hover(prepared);
      yield* Effect.exit(updateEnvironmentSpeechAcceleration(prepared, "cpu"));
      yield* hover(prepared);
      expect(requests.filter((path) => path.endsWith("/prepare"))).toHaveLength(2);
    }).pipe(Effect.provide(http));
  });

  it.effect("unloads only the chosen environment, and loads it again on the next hover", () => {
    const chosen = environment();
    const other = environment();
    return Effect.gen(function* () {
      yield* hover(chosen.prepared).pipe(Effect.provide(chosen.http));
      yield* hover(other.prepared).pipe(Effect.provide(other.http));
      yield* Effect.exit(unloadEnvironmentSpeechModel(chosen.prepared)).pipe(
        Effect.provide(chosen.http),
      );
      yield* hover(chosen.prepared).pipe(Effect.provide(chosen.http));
      yield* hover(other.prepared).pipe(Effect.provide(other.http));
      expect(chosen.requests).toEqual([
        "/api/voice/status",
        "/api/voice/models/prepare",
        "/api/voice/models/unload",
        "/api/voice/status",
        "/api/voice/models/prepare",
      ]);
      expect(other.requests).toEqual(["/api/voice/status", "/api/voice/models/prepare"]);
    });
  });

  it.effect("asks for nothing once dictation is off, even between the status and the load", () => {
    const { requests, prepared, http } = environment();
    return Effect.gen(function* () {
      yield* hover(prepared, () => false);
      expect(requests).toEqual([]);
      yield* Effect.exit(hover(prepared, () => requests.length === 0));
      expect(requests).toEqual(["/api/voice/status"]);
    }).pipe(Effect.provide(http));
  });

  it.effect.each([
    { name: "an older environment", overrides: { supportsConcurrentPreparation: undefined } },
    { name: "a model that unloads at once", overrides: { modelUnloadTimeout: "immediately" } },
    { name: "a missing model", overrides: { state: "missing-model" } },
  ])("asks $name for nothing but its status", ({ overrides }) => {
    const { requests, prepared, http } = environment(overrides);
    return Effect.gen(function* () {
      yield* hover(prepared);
      expect(requests).toEqual(["/api/voice/status"]);
    }).pipe(Effect.provide(http));
  });
});

describe("speechModelDownloadErrorDetail", () => {
  it.effect("reads the server-supplied detail from an EnvironmentInternalError", () =>
    Effect.gen(function* () {
      const client = HttpClient.make((request) =>
        Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            Response.json(
              {
                _tag: "EnvironmentInternalError",
                code: "internal_error",
                reason: "internal_error",
                detail: "The model download server answered with HTTP 503.",
                traceId: "trace-1",
              },
              { status: 500 },
            ),
          ),
        ),
      );
      const error = yield* Effect.flip(
        downloadEnvironmentSpeechModel(PREPARED, "voxtral-mini").pipe(
          Effect.provideService(HttpClient.HttpClient, client),
        ),
      );
      expect(speechModelDownloadErrorDetail(error)).toBe(
        "The model download server answered with HTTP 503.",
      );
    }),
  );
});

it.effect.each([
  ["a short recording", 1, "Failure"],
  ["a ten-minute recording", 600, "Success"],
] as const)(
  "waits for the cloud transcript of %s in proportion to its length",
  ([, seconds, tag]) =>
    Effect.gen(function* () {
      const sent = yield* Deferred.make<void>();
      const answer = yield* Deferred.make<void>();
      const client = HttpClient.make((request) =>
        Deferred.succeed(sent, undefined).pipe(
          Effect.andThen(Deferred.await(answer)),
          Effect.as(HttpClientResponse.fromWeb(request, Response.json({ text: "all of it" }))),
        ),
      );
      const job = yield* transcribeCloudPcm(
        PREPARED,
        "openai",
        new Uint8Array(seconds * 16_000 * 4),
        DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
        () => true,
      ).pipe(Effect.provideService(HttpClient.HttpClient, client), Effect.forkChild);
      yield* Deferred.await(sent);
      yield* TestClock.adjust("12 minutes");
      yield* Deferred.succeed(answer, undefined);
      expect((yield* Fiber.await(job))._tag).toBe(tag);
    }),
);
