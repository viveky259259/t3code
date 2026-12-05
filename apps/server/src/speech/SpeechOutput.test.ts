import { it } from "@effect/vitest";
import type { ServerSettings as ServerSettingsShape } from "@t3tools/contracts";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { expect, vi } from "vite-plus/test";

import * as ServerSettings from "../serverSettings.ts";
import * as SpeechOutput from "./SpeechOutput.ts";
import * as VoiceModelStore from "./VoiceModelStore.ts";
import { encodeWav } from "./wav.ts";

type Overrides = Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0];

const WAV = encodeWav(new Float32Array([0, 0.25, -0.25]), 24_000);

const open = (overrides: Overrides, upstream: typeof fetch) =>
  SpeechOutput.SpeechOutput.pipe(
    Effect.provide(
      SpeechOutput.layer.pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provide(ServerSettings.ServerSettingsService.layerTest(overrides)),
        Layer.provide(
          Layer.mock(VoiceModelStore.VoiceModelStore)({
            isInstalled: () => Effect.succeed(false),
            files: () => Effect.undefined,
          }),
        ),
        Layer.provide(
          Layer.mock(SecretResolver.SecretResolver)({
            read: () => Effect.succeed([undefined]),
            label: () => Effect.succeed("test"),
            invalidate: () => Effect.void,
          }),
        ),
      ),
    ),
    Effect.provideService(FetchHttpClient.Fetch, upstream),
  );

const cloud = (output: Partial<ServerSettingsShape["speechOutput"]>): Overrides => ({
  speechOutput: { source: "cloud", ...output },
});

it.effect("speaks nothing while speech output is off", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async () => new Response(WAV));
    const service = yield* open({ speechOutput: { source: "off" } }, upstream);
    const error = yield* Effect.flip(
      service.speak("hello").pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
    );
    expect(error).toMatchObject({ _tag: "SpeechOutputError", reason: "off" });
    expect(upstream).not.toHaveBeenCalled();
  }),
);

it.effect("asks OpenAI for WAV with the saved OpenAI key, never following redirects", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async () => new Response(WAV));
    const missing = yield* open(cloud({ cloudVoice: "coral", speed: 1.25 }), upstream);
    expect(
      yield* Effect.flip(
        missing.speak("Tests pass.").pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
      ),
    ).toMatchObject({ reason: "missing-key" });
    expect(upstream).not.toHaveBeenCalled();

    const service = yield* open(
      {
        ...cloud({ cloudVoice: "coral", speed: 1.25 }),
        cloudSpeechCredentials: { openai: "sk-test" },
      },
      upstream,
    );
    const audio = yield* service
      .speak("Tests pass.")
      .pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    expect([...audio]).toEqual([...WAV]);
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe("https://api.openai.com/v1/audio/speech");
    expect(init?.redirect).toBe("error");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer sk-test");
    expect(JSON.parse(new TextDecoder().decode(init?.body as Uint8Array))).toEqual({
      model: "gpt-4o-mini-tts",
      voice: "coral",
      input: "Tests pass.",
      response_format: "wav",
      speed: 1.25,
    });
  }),
);

it.effect("sends a custom service no key unless one is saved", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async () => new Response(WAV));
    const service = yield* open(
      cloud({ cloudProvider: "custom", customBaseUrl: "http://127.0.0.1:8880/v1/" }),
      upstream,
    );
    yield* service.speak("hi").pipe(Effect.provideService(FetchHttpClient.Fetch, upstream));
    const [url, init] = upstream.mock.calls[0]!;
    expect(String(url)).toBe("http://127.0.0.1:8880/v1/audio/speech");
    expect(new Headers(init?.headers).get("authorization")).toBeNull();
    expect(yield* service.keys).toEqual({ openai: false, custom: false });
    yield* service.setCustomKey(Redacted.make("local-key"));
    expect(yield* service.keys).toEqual({ openai: false, custom: true });
  }),
);

it.effect.each([
  [401, "rejected-key"],
  [429, "rate-limit"],
  [500, "unavailable"],
] as const)("maps a %i response to %s", ([status, reason]) =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async () => new Response("upstream detail", { status }));
    const service = yield* open(
      cloud({ cloudProvider: "custom", customBaseUrl: "http://voices.test/v1" }),
      upstream,
    );
    expect(
      yield* Effect.flip(
        service.speak("hi").pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
      ),
    ).toMatchObject({ reason });
  }),
);

it.effect("refuses audio that isn't WAV", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>(async () => new Response(new Uint8Array(64)));
    const service = yield* open(
      cloud({ cloudProvider: "custom", customBaseUrl: "http://voices.test/v1" }),
      upstream,
    );
    expect(
      yield* Effect.flip(
        service.speak("hi").pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
      ),
    ).toMatchObject({ reason: "unavailable" });
  }),
);

it.effect("reports a local voice that isn't downloaded and lists the catalog", () =>
  Effect.gen(function* () {
    const upstream = vi.fn<typeof fetch>();
    const service = yield* open({}, upstream);
    expect(
      yield* Effect.flip(
        service.speak("hi").pipe(Effect.provideService(FetchHttpClient.Fetch, upstream)),
      ),
    ).toMatchObject({ reason: "missing-voice" });
    const catalog = yield* service.models;
    expect(catalog.ready).toBe(false);
    expect(catalog.models.find((model) => model.active)?.recommended).toBe(true);
    expect(new Set(catalog.models.map((model) => model.state))).toEqual(new Set(["available"]));
    expect(yield* Effect.flip(service.download("missing"))).toMatchObject({
      _tag: "SpeechOutputModelNotFoundError",
    });
    expect(upstream).not.toHaveBeenCalled();
  }),
);
