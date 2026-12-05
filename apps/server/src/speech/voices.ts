import * as Schema from "effect/Schema";

import catalog from "./voiceCatalog.json" with { type: "json" };

const CatalogVoice = Schema.Struct({
  id: Schema.String,
  sid: Schema.Int,
  name: Schema.String,
  language: Schema.String,
});

const VoiceModelEntry = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  description: Schema.String,
  url: Schema.String.check(Schema.isPattern(/^https:\/\//)),
  size: Schema.Int,
  sha256: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  /** The folder the archive unpacks to. */
  directory: Schema.String,
  /** The ONNX file inside it; another `.onnx` file is used when this one is missing. */
  model: Schema.String,
  recommended: Schema.Boolean,
  engine: Schema.Literal("kokoro"),
  languages: Schema.Array(Schema.String),
  license: Schema.String,
  defaultVoice: Schema.String,
  /** Lexicon file per voice language. sherpa-onnx 2 speaks only words its lexicons hold. */
  lexicons: Schema.Record(Schema.String, Schema.String),
  voices: Schema.NonEmptyArray(CatalogVoice),
});
export type VoiceModel = typeof VoiceModelEntry.Type;
export type CatalogVoice = typeof CatalogVoice.Type;

export const VoiceCatalog = Schema.Struct({
  source: Schema.String,
  engine: Schema.String,
  models: Schema.NonEmptyArray(VoiceModelEntry),
});

export const VOICE_MODELS: readonly VoiceModel[] =
  Schema.decodeUnknownSync(VoiceCatalog)(catalog).models;

export const RECOMMENDED_VOICE_MODEL: VoiceModel =
  VOICE_MODELS.find((model) => model.recommended) ?? VOICE_MODELS[0]!;

export const getVoiceModel = (modelId: string): VoiceModel | undefined =>
  VOICE_MODELS.find((model) => model.id === modelId);

/** The model the settings name, or the recommended one when they name none. */
export const resolveVoiceModel = (modelId: string): VoiceModel | undefined =>
  modelId === "" ? RECOMMENDED_VOICE_MODEL : getVoiceModel(modelId);

/** The voice the settings name, or the model's default voice. */
export function resolveVoice(model: VoiceModel, voiceId: string): CatalogVoice {
  return (
    model.voices.find((voice) => voice.id === voiceId) ??
    model.voices.find((voice) => voice.id === model.defaultVoice) ??
    model.voices[0]
  );
}

/**
 * The lexicons for a voice: its own language first, then the others the model ships, so mixed
 * English and Chinese text keeps both. British voices use the British English lexicon only.
 */
export function lexiconsFor(model: VoiceModel, voice: CatalogVoice): readonly string[] {
  const own = model.lexicons[voice.language];
  const others = Object.entries(model.lexicons)
    .filter(([language]) => !language.startsWith("en") && language !== voice.language)
    .map(([, file]) => file);
  return [...(own ? [own] : []), ...(voice.language.startsWith("en") ? others : [])].concat(
    voice.language.startsWith("en") || !model.lexicons["en-US"] ? [] : [model.lexicons["en-US"]],
  );
}
