import {
  getEnvironmentVoiceModels,
  speakEnvironmentText,
} from "@t3tools/client-runtime/voice-input";
import {
  type EnvironmentId,
  type EnvironmentVoiceModels,
  type ServerSettings,
  SpeechOutputError,
  type SpeechOutputErrorReason,
  type SpeechOutputRoute as SpeechOutputRouteSetting,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useEffect, useState } from "react";

import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import { useClientSettings } from "../hooks/useSettings";
import { useStableCallback } from "../hooks/useStableCallback";
import { readEnvironment, useEnvironment } from "../state/environments";
import { readPreparedConnection, usePreparedConnection } from "../state/session";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import {
  readSpeechOutputGrant,
  type SpeechOutputGrant,
  useSpeechOutputGrant,
} from "./voiceConsent";

export type SpeechOutputRoute = SpeechOutputRouteSetting;

/** Why speech can't be made. The server's reasons, plus what this device decides. */
export type SpeechOutputFailureReason =
  | SpeechOutputErrorReason
  /** The environment isn't connected. */
  | "no-connection"
  /** Speech output is set to a cloud voice this device hasn't allowed to receive answer text. */
  | "consent";

export class SpeechOutputFailure extends Schema.TaggedError<SpeechOutputFailure>()(
  "SpeechOutputFailure",
  { reason: Schema.String, message: Schema.String },
) {
  get failureReason(): SpeechOutputFailureReason {
    return this.reason as SpeechOutputFailureReason;
  }
}

const isSpeechOutputError = Schema.is(SpeechOutputError);

const settingsOf = (environmentId: EnvironmentId) =>
  readEnvironment(environmentId)?.serverConfig?.settings.speechOutput;

function grantCovers(
  grant: SpeechOutputGrant | null,
  environmentId: EnvironmentId,
  output: ServerSettings["speechOutput"],
) {
  return (
    grant !== null &&
    grant.environmentId === environmentId &&
    grant.provider === output.cloudProvider &&
    (output.cloudProvider !== "custom" || grant.baseUrl === output.customBaseUrl)
  );
}

/**
 * WAV audio of `text`, spoken by the environment's voice. Rejects with `SpeechOutputFailure`, or
 * with the signal's reason once it aborts.
 */
export async function synthesizeSpeech(input: {
  environmentId: EnvironmentId;
  text: string;
  signal: AbortSignal;
}): Promise<{ audio: ArrayBuffer; mimeType: string }> {
  input.signal.throwIfAborted();
  const prepared = readPreparedConnection(input.environmentId);
  if (!prepared)
    throw new SpeechOutputFailure({
      reason: "no-connection",
      message: "The environment isn't connected.",
    });
  const output = settingsOf(input.environmentId);
  // A cloud voice receives your agents' answers, so it needs this device's own consent.
  if (
    output?.source === "cloud" &&
    !grantCovers(readSpeechOutputGrant(), input.environmentId, output)
  )
    throw new SpeechOutputFailure({
      reason: "consent",
      message: "Allow answers to be sent to this voice in Settings → Voice.",
    });
  try {
    const bytes = await runEnvironmentSpeech(
      speakEnvironmentText(prepared, input.text, () => !input.signal.aborted),
      { signal: input.signal },
    );
    const audio = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(audio).set(bytes);
    return { audio, mimeType: "audio/wav" };
  } catch (error) {
    if (input.signal.aborted) throw input.signal.reason;
    if (isSpeechOutputError(error))
      throw new SpeechOutputFailure({ reason: error.reason, message: error.message });
    throw new SpeechOutputFailure({
      reason: "unavailable",
      message: new SpeechOutputError({ reason: "unavailable" }).message,
    });
  }
}

// Settings changes on this device ask every open hook to read the environment's voices again.
const listeners = new Set<() => void>();
export function notifySpeechOutputChanged() {
  for (const listener of listeners) listener();
}

/**
 * Whether the environment can speak, where this device plays it, and which voice speaks.
 * @public Read by the hands-free loop (revision 6).
 */
export function useSpeechOutputSettings(environmentId: EnvironmentId | null): {
  enabled: boolean;
  ready: boolean;
  route: SpeechOutputRoute;
  voiceLabel: string | null;
} {
  const route = useClientSettings().speechOutputRoute;
  const environment = useEnvironment(environmentId);
  const prepared = usePreparedConnection(environmentId);
  const grant = useSpeechOutputGrant();
  const output = environment?.serverConfig?.settings.speechOutput;
  const [voices, setVoices] = useState<{
    environmentId: EnvironmentId;
    catalog: EnvironmentVoiceModels;
  } | null>(null);
  const connection = Option.getOrNull(prepared);
  const outputKey = output ? JSON.stringify(output) : null;
  const load = useStableCallback(
    (target: EnvironmentId | null, prepared: PreparedConnection | null, signal?: AbortSignal) => {
      if (!target || !prepared) return;
      runEnvironmentSpeech(getEnvironmentVoiceModels(prepared), signal ? { signal } : undefined)
        .then((catalog) => setVoices({ environmentId: target, catalog }))
        .catch(() => undefined);
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the voice catalog again when this device changes speech settings
  useEffect(() => {
    const listener = () => load(environmentId, connection);
    listeners.add(listener);
    return () => void listeners.delete(listener);
  }, [load, environmentId, connection]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fetches the voice catalog for the current environment and settings
  useEffect(() => {
    if (outputKey === null) return;
    const controller = new AbortController();
    load(environmentId, connection, controller.signal);
    return () => controller.abort();
  }, [load, environmentId, connection, outputKey]);

  const catalog = voices?.environmentId === environmentId ? voices.catalog : null;
  const enabled = output !== undefined && output.source !== "off";
  const ready =
    enabled &&
    catalog?.ready === true &&
    (output.source !== "cloud" || grantCovers(grant, environmentId!, output));
  return { enabled, ready, route, voiceLabel: enabled ? voiceLabel(output, catalog) : null };
}

function voiceLabel(
  output: ServerSettings["speechOutput"],
  catalog: EnvironmentVoiceModels | null,
) {
  if (output.source === "cloud")
    return `${output.cloudProvider === "openai" ? "OpenAI" : output.customBaseUrl} · ${output.cloudVoice}`;
  const model = catalog?.models.find((entry) => entry.active);
  if (!model) return null;
  const voice =
    model.voices.find((entry) => entry.id === output.localVoice) ??
    model.voices.find((entry) => entry.id === model.defaultVoice) ??
    model.voices[0];
  return voice ? `${model.name} · ${voice.name}` : model.name;
}

/**
 * Opens Settings › Voice at speech output, for the "download a voice" offer.
 * @public Used by the hands-free pill (revision 6).
 */
export function useOpenSpeechOutputSettings() {
  const navigate = useNavigate();
  return () => navigate({ to: "/settings/voice", hash: "voice-speech-output" });
}
