import {
  ownerState,
  voiceStore,
  type VoiceInputState,
  type VoiceOwnerState,
  type VoiceStoreSnapshot,
} from "@t3tools/client-runtime/voice-input";
import { useSyncExternalStore } from "react";

const IDLE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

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
      ? IDLE_STATE
      : { phase, error, errorAction, ...(errorCode ? { errorCode } : {}) };
  return { ...voice, state };
}

// The app records through one session, so the store holds at most one recording.
function recordingOwner(snapshot: VoiceStoreSnapshot): string | null {
  for (const ownerKey of snapshot.recordings.keys()) return ownerKey;
  return null;
}

/** The draft the app's recording, or its unanswered error, belongs to. */
export function useVoiceRecordingOwner(): string | null {
  return useSyncExternalStore(voiceStore.subscribe, () => recordingOwner(voiceStore.getSnapshot()));
}
