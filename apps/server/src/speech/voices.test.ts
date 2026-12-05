import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import catalog from "./voiceCatalog.json" with { type: "json" };
import {
  getVoiceModel,
  lexiconsFor,
  RECOMMENDED_VOICE_MODEL,
  resolveVoice,
  resolveVoiceModel,
  VOICE_MODELS,
  VoiceCatalog,
} from "./voices.ts";
import { encodeWav, wavInfo } from "./wav.ts";

const decodeCatalog = Schema.decodeUnknownSync(VoiceCatalog);

describe("voice catalog", () => {
  it("pins every archive by URL, size and SHA-256 and recommends one model", () => {
    expect(VOICE_MODELS.length).toBeGreaterThan(0);
    expect(VOICE_MODELS.filter((model) => model.recommended)).toHaveLength(1);
    for (const model of VOICE_MODELS) {
      expect(model.url).toMatch(
        /^https:\/\/github\.com\/k2-fsa\/sherpa-onnx\/releases\/download\/tts-models\/.+\.tar\.bz2$/,
      );
      expect(model.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(model.size).toBeGreaterThan(1_000_000);
      expect(model.voices.map((voice) => voice.id)).toContain(model.defaultVoice);
      // Every voice must have a lexicon for its language, or sherpa-onnx 2 says nothing.
      for (const voice of model.voices) expect(model.lexicons[voice.language]).toBeDefined();
    }
  });

  it("rejects a catalog entry without a pinned hash", () => {
    const [first] = catalog.models;
    expect(() => decodeCatalog({ ...catalog, models: [{ ...first, sha256: "x" }] })).toThrow();
  });

  it("resolves empty settings to the recommended model and its default voice", () => {
    expect(resolveVoiceModel("")).toBe(RECOMMENDED_VOICE_MODEL);
    expect(resolveVoiceModel("missing")).toBeUndefined();
    const model = getVoiceModel("kokoro-int8-multi-lang-v1_0")!;
    expect(resolveVoice(model, "").id).toBe("af_heart");
    expect(resolveVoice(model, "bm_george").sid).toBe(26);
    expect(resolveVoice(model, "unknown").id).toBe("af_heart");
  });

  it("loads a voice's own lexicon first and keeps Chinese for mixed text", () => {
    const model = RECOMMENDED_VOICE_MODEL;
    expect(lexiconsFor(model, resolveVoice(model, "af_heart"))).toEqual([
      "lexicon-us-en.txt",
      "lexicon-zh.txt",
    ]);
    expect(lexiconsFor(model, resolveVoice(model, "bf_emma"))).toEqual([
      "lexicon-gb-en.txt",
      "lexicon-zh.txt",
    ]);
    expect(lexiconsFor(model, resolveVoice(model, "zf_xiaoxiao"))).toEqual([
      "lexicon-zh.txt",
      "lexicon-us-en.txt",
    ]);
  });
});

describe("encodeWav", () => {
  it("writes 16-bit mono PCM that reads back with its rate and length", () => {
    const wav = encodeWav(new Float32Array([0, 0.5, -1, 2]), 24_000);
    expect(wavInfo(wav)).toEqual({ sampleRate: 24_000, seconds: 4 / 24_000 });
    const view = new DataView(wav.buffer);
    expect(view.getInt16(46, true)).toBe(16384);
    expect(view.getInt16(48, true)).toBe(-32767);
    // Out-of-range samples are clipped, not wrapped.
    expect(view.getInt16(50, true)).toBe(32767);
    expect(wavInfo(new Uint8Array(10))).toBeNull();
  });
});
