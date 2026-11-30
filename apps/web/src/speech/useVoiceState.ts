import {
  ownerState,
  voiceStore,
  type VoiceInputState,
  type VoiceOwnerState,
} from "@t3tools/client-runtime/voice-input";
import { useSyncExternalStore } from "react";

import { IDLE_VOICE_STATE } from "./voiceInputSession";

/** Every reader's answer to "what is recording, and does this draft own it?". */
export function useVoiceState(
  ownerKey: string | null,
): VoiceOwnerState & { readonly state: VoiceInputState } {
  const voice = ownerState(
    useSyncExternalStore(voiceStore.subscribe, voiceStore.getSnapshot),
    ownerKey,
  );
  const { phase, error, errorAction, errorCode } = voice;
  const state: VoiceInputState =
    phase === "idle"
      ? IDLE_VOICE_STATE
      : { phase, error, errorAction, ...(errorCode ? { errorCode } : {}) };
  return { ...voice, state };
}
