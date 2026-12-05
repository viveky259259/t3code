// @effect-diagnostics globalTimers:off abortControllerInEffect:off - the voice worker's lifetime and idle unload run outside any one request fiber.
import {
  CloudSpeechApiKey,
  type EnvironmentVoiceModels,
  isSecretReference,
  type SecretReference,
  type ServerSettings,
  type ServerSettingsError,
  SpeechOutputError,
} from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ServerSettingsService from "../serverSettings.ts";
import { requireSettingsSecret } from "../secrets/settingsSecretValue.ts";
import { loadVoice, type LoadedVoice, type VoiceFiles } from "./voiceNative.ts";
import * as VoiceModelStore from "./VoiceModelStore.ts";
import {
  getVoiceModel,
  resolveVoice,
  resolveVoiceModel,
  VOICE_MODELS,
  type VoiceModel,
} from "./voices.ts";
import { encodeWav } from "./wav.ts";

export class SpeechOutputBusyError extends Schema.TaggedError<SpeechOutputBusyError>()(
  "SpeechOutputBusyError",
  { modelId: Schema.String },
) {}
export class SpeechOutputModelNotFoundError extends Schema.TaggedError<SpeechOutputModelNotFoundError>()(
  "SpeechOutputModelNotFoundError",
  { modelId: Schema.String },
) {}
export class SpeechOutputOperationError extends Schema.TaggedError<SpeechOutputOperationError>()(
  "SpeechOutputOperationError",
  { operation: Schema.String, cause: Schema.Defect() },
) {}
type ManageError =
  | SpeechOutputBusyError
  | SpeechOutputModelNotFoundError
  | SpeechOutputOperationError
  | ServerSettingsError;

/** Platforms sherpa-onnx-node publishes native builds for. */
const LOCAL_PLATFORMS = new Set([
  "darwin-arm64",
  "darwin-x64",
  "linux-x64",
  "linux-arm64",
  "win32-x64",
  "win32-arm64",
]);
const OPENAI_BASE_URL = "https://api.openai.com/v1";
const UNLOAD_AFTER_MS = 15 * 60_000;
const isApiKey = Schema.is(CloudSpeechApiKey);
const isWav = (bytes: Uint8Array) =>
  bytes.byteLength > 44 &&
  String.fromCharCode(...bytes.subarray(0, 4).values()) === "RIFF" &&
  String.fromCharCode(...bytes.subarray(8, 12).values()) === "WAVE";

export class SpeechOutput extends Context.Service<
  SpeechOutput,
  {
    readonly models: Effect.Effect<EnvironmentVoiceModels, ServerSettingsError>;
    readonly download: (modelId: string) => Effect.Effect<EnvironmentVoiceModels, ManageError>;
    readonly cancelDownload: (
      modelId: string,
    ) => Effect.Effect<EnvironmentVoiceModels, ManageError>;
    readonly remove: (modelId: string) => Effect.Effect<EnvironmentVoiceModels, ManageError>;
    readonly keys: Effect.Effect<{ openai: boolean; custom: boolean }, ServerSettingsError>;
    readonly setCustomKey: (
      key: Redacted.Redacted<string> | SecretReference | null,
    ) => Effect.Effect<void, ServerSettingsError>;
    /** 16-bit mono WAV of `text` in the voice the settings name. */
    readonly speak: (text: string) => Effect.Effect<Uint8Array, SpeechOutputError>;
  }
>()("t3/speech/SpeechOutput") {}

const make = Effect.gen(function* () {
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const settingsService = yield* ServerSettingsService.ServerSettingsService;
  const store = yield* VoiceModelStore.VoiceModelStore;
  const resolver = yield* SecretResolver.SecretResolver;
  const http = yield* HttpClient.HttpClient;
  const scope = yield* Effect.scope;
  const localSupported = LOCAL_PLATFORMS.has(`${platform}-${architecture}`);
  const lifetime = new AbortController();
  yield* Effect.addFinalizer(() => Effect.sync(() => lifetime.abort()));

  let downloading:
    | {
        modelId: string;
        downloaded: number;
        fiber: Deferred.Deferred<Fiber.Fiber<void, SpeechOutputOperationError>>;
      }
    | undefined;
  let loaded: { key: string; modelId: string; voice: LoadedVoice } | undefined;
  let loading: { key: string; promise: Promise<LoadedVoice> } | undefined;
  let unloadTimer: ReturnType<typeof setTimeout> | undefined;
  const speaking = yield* Semaphore.make(1);

  const unload = () => {
    clearTimeout(unloadTimer);
    const current = loaded;
    loaded = undefined;
    if (current) void current.voice.dispose();
  };
  lifetime.signal.addEventListener("abort", unload, { once: true });

  const voiceFor = async (modelId: string, files: VoiceFiles): Promise<LoadedVoice> => {
    const key = JSON.stringify(files);
    if (loaded?.key === key) return loaded.voice;
    if (loading?.key === key) return loading.promise;
    unload();
    const promise = loadVoice(files, lifetime.signal);
    loading = { key, promise };
    try {
      const voice = await promise;
      if (loading?.key === key) loaded = { key, modelId, voice };
      else void voice.dispose();
      return voice;
    } finally {
      if (loading?.key === key) loading = undefined;
    }
  };

  const activeModel = (settings: ServerSettings) =>
    resolveVoiceModel(settings.speechOutput.localModelId);

  const isReady = (settings: ServerSettings, installed: (model: VoiceModel) => boolean) => {
    const output = settings.speechOutput;
    if (output.source === "off") return false;
    if (output.source === "cloud")
      return output.cloudProvider === "openai"
        ? Boolean(settings.cloudSpeechCredentials.openai)
        : output.customBaseUrl !== "";
    const model = activeModel(settings);
    return localSupported && model !== undefined && installed(model);
  };

  const models: SpeechOutput["Service"]["models"] = Effect.gen(function* () {
    const settings = yield* settingsService.getSettings;
    const installed = new Set<string>();
    for (const model of VOICE_MODELS) if (yield* store.isInstalled(model)) installed.add(model.id);
    const active = activeModel(settings)?.id;
    return {
      ready: isReady(settings, (model) => installed.has(model.id)),
      localSupported,
      models: VOICE_MODELS.map((model) => {
        const transfer = downloading?.modelId === model.id ? downloading : undefined;
        return {
          id: model.id,
          name: model.name,
          description: model.description,
          size: model.size,
          languages: model.languages,
          voices: model.voices.map(({ id, name, language }) => ({ id, name, language })),
          defaultVoice: model.defaultVoice,
          recommended: model.recommended,
          license: model.license,
          state: installed.has(model.id)
            ? ("installed" as const)
            : transfer
              ? ("downloading" as const)
              : ("available" as const),
          ...(transfer ? { downloaded: transfer.downloaded } : {}),
          active: model.id === active,
        };
      }),
    };
  });

  const findModel = (modelId: string) => {
    const model = getVoiceModel(modelId);
    return model
      ? Effect.succeed(model)
      : Effect.fail(new SpeechOutputModelNotFoundError({ modelId }));
  };

  // Publish the reservation before forking: a finished transfer can complete before forkIn returns.
  const downloadFiber = Effect.fn("SpeechOutput.downloadFiber")(function* (model: VoiceModel) {
    if (downloading && downloading.modelId !== model.id)
      return yield* new SpeechOutputBusyError({ modelId: downloading.modelId });
    if (downloading) return yield* Deferred.await(downloading.fiber);
    const transfer = {
      modelId: model.id,
      downloaded: 0,
      fiber: Deferred.makeUnsafe<Fiber.Fiber<void, SpeechOutputOperationError>>(),
    };
    downloading = transfer;
    const fiber = yield* store
      .download(model, {
        onProgress: (downloaded) => {
          transfer.downloaded = downloaded;
        },
      })
      .pipe(
        Effect.mapError(
          (cause) => new SpeechOutputOperationError({ operation: "download", cause }),
        ),
        Effect.forkIn(scope),
      );
    fiber.addObserver(() => {
      if (downloading === transfer) downloading = undefined;
    });
    yield* Deferred.succeed(transfer.fiber, fiber);
    return fiber;
  }, Effect.uninterruptible);

  const download: SpeechOutput["Service"]["download"] = Effect.fn("SpeechOutput.download")(
    function* (modelId) {
      const model = yield* findModel(modelId);
      if (!localSupported)
        return yield* new SpeechOutputOperationError({
          operation: "download",
          cause: new Error(`local voices are not available on ${platform}-${architecture}`),
        });
      const exit = yield* Fiber.await(yield* downloadFiber(model));
      if (Exit.isFailure(exit) && !Cause.hasInterruptsOnly(exit.cause))
        return yield* Effect.failCause(exit.cause);
      return yield* models;
    },
  );

  const cancelDownload: SpeechOutput["Service"]["cancelDownload"] = Effect.fn(
    "SpeechOutput.cancelDownload",
  )((modelId) =>
    Effect.suspend(() =>
      downloading?.modelId === modelId
        ? Deferred.await(downloading.fiber).pipe(Effect.flatMap(Fiber.interrupt))
        : Effect.void,
    ).pipe(Effect.andThen(models)),
  );

  const remove: SpeechOutput["Service"]["remove"] = Effect.fn("SpeechOutput.remove")(
    function* (modelId) {
      const model = yield* findModel(modelId);
      if (downloading?.modelId === modelId) yield* cancelDownload(modelId);
      if (loaded?.modelId === model.id) unload();
      yield* store
        .remove(model)
        .pipe(
          Effect.mapError(
            (cause) => new SpeechOutputOperationError({ operation: "remove", cause }),
          ),
        );
      return yield* models;
    },
  );

  const speakLocal = Effect.fn("SpeechOutput.speakLocal")(function* (
    settings: ServerSettings,
    text: string,
  ) {
    const model = activeModel(settings);
    if (!localSupported || !model) return yield* new SpeechOutputError({ reason: "missing-voice" });
    const voice = resolveVoice(model, settings.speechOutput.localVoice);
    const files = yield* store.files(model, voice);
    if (!files) return yield* new SpeechOutputError({ reason: "missing-voice" });
    const audio = yield* Effect.tryPromise({
      try: async () => {
        clearTimeout(unloadTimer);
        const loadedVoice = await voiceFor(model.id, files);
        return await loadedVoice.speak(text, voice.sid, settings.speechOutput.speed);
      },
      catch: (cause) => new SpeechOutputOperationError({ operation: "speak", cause }),
    }).pipe(
      Effect.tapError((cause) => Effect.logWarning("Local voice failed to speak", cause)),
      Effect.mapError(() => new SpeechOutputError({ reason: "unavailable" })),
      Effect.ensuring(
        Effect.sync(() => {
          clearTimeout(unloadTimer);
          // @effect-diagnostics-next-line globalTimersInEffect:off - the idle unload outlives this request.
          unloadTimer = setTimeout(unload, UNLOAD_AFTER_MS);
        }),
      ),
    );
    return encodeWav(audio.samples, audio.sampleRate);
  });

  const speakCloud = Effect.fn("SpeechOutput.speakCloud")(function* (
    settings: ServerSettings,
    text: string,
  ) {
    const output = settings.speechOutput;
    const custom = output.cloudProvider === "custom";
    const baseUrl = (custom ? output.customBaseUrl : OPENAI_BASE_URL).replace(/\/+$/, "");
    if (!baseUrl) return yield* new SpeechOutputError({ reason: "unavailable" });
    const source = custom
      ? settings.speechOutputCredentials.custom
      : settings.cloudSpeechCredentials.openai;
    // A custom local service may need no key; OpenAI always does.
    if (!source && !custom) return yield* new SpeechOutputError({ reason: "missing-key" });
    let key: string | undefined;
    if (source) {
      if (isSecretReference(source)) yield* resolver.invalidate([source]);
      const resolved = yield* requireSettingsSecret(resolver, source).pipe(
        Effect.mapError(() => new SpeechOutputError({ reason: "unreadable-key" })),
      );
      if (!isApiKey(resolved)) return yield* new SpeechOutputError({ reason: "unreadable-key" });
      key = resolved;
    }
    const unavailable = () => new SpeechOutputError({ reason: "unavailable" });
    const request = HttpClientRequest.post(`${baseUrl}/audio/speech`).pipe(
      key ? HttpClientRequest.bearerToken(Redacted.make(key)) : (r) => r,
      HttpClientRequest.bodyJsonUnsafe({
        model: output.cloudModel,
        voice: output.cloudVoice,
        input: text,
        response_format: "wav",
        speed: output.speed,
      }),
    );
    const response = yield* http.execute(request).pipe(
      // Text and credentials never follow a redirect to another host.
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.mapError(unavailable),
    );
    if (response.status < 200 || response.status >= 300)
      return yield* new SpeechOutputError({
        reason:
          response.status === 429
            ? "rate-limit"
            : [401, 402, 403].includes(response.status)
              ? "rejected-key"
              : "unavailable",
      });
    const bytes = new Uint8Array(yield* response.arrayBuffer.pipe(Effect.mapError(unavailable)));
    if (!isWav(bytes)) return yield* unavailable();
    return bytes;
  });

  const speak: SpeechOutput["Service"]["speak"] = Effect.fn("SpeechOutput.speak")(
    function* (text) {
      const settings = yield* settingsService.getSettings.pipe(
        Effect.mapError(() => new SpeechOutputError({ reason: "unavailable" })),
      );
      const source = settings.speechOutput.source;
      if (source === "off") return yield* new SpeechOutputError({ reason: "off" });
      // No silent fallback: a cloud failure never moves the text to another provider.
      return yield* speaking.withPermits(1)(
        source === "local" ? speakLocal(settings, text) : speakCloud(settings, text),
      );
    },
    (effect) =>
      effect.pipe(
        Effect.timeoutOrElse({
          duration: "90 seconds",
          orElse: () => Effect.fail(new SpeechOutputError({ reason: "unavailable" })),
        }),
      ),
  );

  return SpeechOutput.of({
    models,
    download,
    cancelDownload,
    remove,
    keys: settingsService.getSettings.pipe(
      Effect.map((settings) => ({
        openai: Boolean(settings.cloudSpeechCredentials.openai),
        custom: Boolean(settings.speechOutputCredentials.custom),
      })),
    ),
    setCustomKey: Effect.fn("SpeechOutput.setCustomKey")(function* (key) {
      yield* settingsService.updateSettings({
        speechOutputCredentials: {
          custom: Redacted.isRedacted(key) ? Redacted.value(key) : (key ?? ""),
        },
      });
    }),
    speak,
  });
});

export const layer = Layer.effect(SpeechOutput, make);
