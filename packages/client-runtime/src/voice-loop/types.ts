import { mFallback } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { RefusalHint } from "./prompts.ts";

/** T3's `ProviderApprovalDecision` (packages/contracts/src/providerPolicy.ts:58). */
export type Decision = "accept" | "acceptForSession" | "acceptAlways" | "decline" | "cancel";
export type GrantDecision = "accept" | "acceptForSession" | "acceptAlways";

const GRANT_DECISIONS: readonly Decision[] = ["accept", "acceptForSession", "acceptAlways"];

export function isGrant(decision: Decision): decision is GrantDecision {
  return GRANT_DECISIONS.includes(decision);
}

/** One labelled button on an approval prompt. */
export type ApprovalChoice = { label: string; decision: Decision };

/** One option of an agent question. `value` is what T3's select callback takes. */
export type QuestionOption = { label: string; value: string };

/**
 * An open request as `usePendingThreadRequests` shows it, in screen order.
 * Section 3.1 keeps only `kind` and `pendingGrant` per request; the matcher
 * also needs the offered decisions and the options, so the snapshot carries them.
 */
export type RequestInfo =
  | {
      id: string;
      kind: "approval";
      choices: ApprovalChoice[];
      /** The decisive fact, said first: "Run npm test". */
      summary?: string;
      /** Read on "details": the full command, file or reason. */
      detail?: string;
      /** A destructive command or a permission change: grants need a check code (T31). */
      risk?: "high";
    }
  | {
      id: string;
      kind: "question";
      options: QuestionOption[];
      multiSelect: boolean;
      summary?: string;
    };

export type OpenRequest = RequestInfo & {
  pendingGrant: GrantDecision | null;
  /** T31: the two-digit code a high-risk grant needs with "confirm". */
  checkCode: string | null;
  /** T29: refusals in a row on this request. */
  misses: number;
};

export type ProviderAdapter =
  | "openai-compatible"
  | "elevenlabs"
  | "google"
  | "deepgram"
  | "realtime-openai"
  | "realtime-gemini"
  | "local";

/** Opaque reference to a secret stored on the T3 server. Never the key itself. */
export type SecretReference = { secretRef: string };

export type VoiceProviderConfig = {
  id: string;
  label: string;
  adapter: ProviderAdapter;
  baseUrl?: string;
  model?: string;
  key?: SecretReference;
  roles: ("stt" | "tts")[];
};

export type ProviderCapabilities = {
  stt?: {
    mode: "batch" | "streaming";
    endpointing: "client" | "server";
    languages: string[] | "any";
  };
  tts?: { mode: "batch" | "streaming"; voices: string[]; formats: ("wav" | "pcm16" | "mp3")[] };
  location: "local" | "environment" | "cloud";
};

export type VoiceProfile = {
  id: string;
  stt: { providerId: string; model?: string; language?: string };
  /** null = don't speak. */
  tts: { providerId: string; model?: string; voice?: string } | null;
};

export type LoopMode =
  | "off"
  | "paused"
  | "arming"
  | "listening"
  | "hearing"
  | "finishing"
  | "settling"
  | "sending"
  | "playing"
  | "echo-tail";

export type SpeakPriority = "request" | "status" | "summary";
export type SpeakItem = { text: string; priority: SpeakPriority; requestId?: string };

export type After = "listen" | "send" | "play" | "pause" | "off";

/** Revision 5: command-only and sleep (T26–T28). */
export type ListenMode = "normal" | "command" | "asleep";

/** Revision 5: short tones (section 3.3). */
export type EarconKind =
  | "listening"
  | "heard"
  | "holding"
  | "countdown"
  | "sent"
  | "refused"
  | "needs-you"
  | "sleep"
  | "wake";

/**
 * The mic as the loop knows it, so I3 (start only after release) is checkable:
 * active after a start, releasing after stop or cancel until `released`.
 */
export type RecorderState = "idle" | "active" | "releasing";

export type LoopState = {
  mode: LoopMode;
  ownerKey: string | null;
  /** `parts` holds the length of each part, for "scratch that last bit". */
  held: { start: number; text: string; deadline: number | null; parts: number[] } | null;
  requests: Map<string, OpenRequest>;
  speech: { since: number; quietSince: number | null } | null;
  turnRunning: boolean;
  speakQueue: SpeakItem[];
  after: After;
  echoUntil: number | null;
  consecutiveErrors: number;
  lastActivityAt: number;
  profile: VoiceProfile;
  pendingProfile: VoiceProfile | null;
  // Revision 5.
  listenMode: ListenMode;
  /** The last prompt said (or shown), for "say again". */
  lastSpoken: string | null;
  /** The last raw transcript, for "what did you hear?". */
  lastHeard: string | null;
  /** T29: pause once the queued words have been said. */
  pauseAfterSpeech: boolean;
  /** T30: the countdown second that last beeped. */
  countdownBeep: number | null;

  // Bookkeeping the table needs but section 3.1 leaves implicit.
  recorder: RecorderState;
  /** Increments with every recording started; recorder events must carry it. */
  rec: number;
  /** Increments with every awaitReleased; `released` must carry the latest. */
  releaseSeq: number;
  /** An awaitReleased is outstanding; a `released` without one is a duplicate. */
  awaitingRelease: boolean;
  /** Owner and speech-to-text destination of the open recording session. */
  session: { owner: string; destination: string } | null;
  /** Why `after = "send"` was chosen: S2 sends a manual click even with a request open. */
  sendReason: "held" | "manual" | null;
  /** T1 while the mic was still releasing: start once `released` arrives. */
  startOnRelease: boolean;
  /** Profiles whose audio (and, for cloud TTS, text) grants are in place. */
  grantedProfiles: string[];
  /** P6: a chosen profile waiting for consent. */
  awaitingConsent: boolean;
  speakFailedToasted: boolean;
  /** The draft was typed into while this utterance was heard or transcribed (I5). */
  editedDuringUtterance: boolean;
  editorFrozen: boolean;
};

export type RecorderPhase =
  | "idle"
  | "preparing"
  | "recording"
  | "transcribing"
  | "post-processing"
  | "error";

export type RouteAction =
  | { kind: "answer"; requestId: string; decision: "decline" | "cancel" }
  | { kind: "grant-pending"; requestId: string; decision: GrantDecision; label: string }
  /** `code` is the check code said with "confirm", if any (T31). */
  | { kind: "confirm"; requestId: string; code?: string }
  | { kind: "select"; requestId: string; values: string[] }
  | { kind: "advance"; requestId: string }
  | { kind: "refused"; requestId: string; hint: RefusalHint }
  /** Revision 5: "details", "repeat" while a request is open. */
  | { kind: "inspect"; requestId: string }
  /** "What did you hear?" */
  | { kind: "heard" }
  /** "Say again" with no request open. */
  | { kind: "repeat" }
  | { kind: "read-back" }
  | { kind: "scratch-last" }
  | { kind: "sleep" }
  | { kind: "wake" }
  /** Asleep: anything but "wake up". */
  | { kind: "ignored" }
  | { kind: "listen-mode"; mode: "normal" | "command" }
  /** Command-only mode: a message without "tell it". */
  | { kind: "command-only" }
  | { kind: "send" }
  | { kind: "cancel" }
  | { kind: "stop" }
  /** Spoken switching (section 14.3), only to a granted profile. */
  | { kind: "switch"; profile: VoiceProfile };

/** A message may carry replacement text: command mode strips its "tell it". */
export type RouteResult =
  | { kind: "consumed"; action: RouteAction }
  | { kind: "message"; text?: string };

export type TurnOutcome = "completed" | "failed" | "stopped";

/** Recorder events carry the owner and the recording number they were started for. */
export type Tag = { owner: string; rec: number };

export type LoopEvent =
  | { type: "enable"; owner: string; requests: RequestInfo[]; grantedProfiles: string[] }
  | { type: "disable" }
  | { type: "pause" }
  | ({ type: "recorderPhase"; phase: RecorderPhase; errorCode?: string; message?: string } & Tag)
  | { type: "released"; seq: number }
  // Endpointer output (section 4), or the provider's own events (section 14.3).
  | ({ type: "speechStarted"; since: number } & Tag)
  | ({ type: "speechEnded" } & Tag)
  | ({ type: "speechTooShort" } & Tag)
  | ({ type: "capReached" } & Tag)
  /** `heard` is the raw transcript, for "what did you hear?". */
  | ({ type: "routed"; result: RouteResult; heard?: string } & Tag)
  | ({ type: "committed"; start: number; text: string; heard?: string } & Tag)
  | ({ type: "providerError"; code: string } & Tag)
  | { type: "draftEdited" }
  | { type: "manualSend" }
  | { type: "requestsChanged"; list: RequestInfo[] }
  | { type: "turnStarted" }
  | { type: "turnEnded"; outcome: TurnOutcome; answer?: string }
  | { type: "spoken" }
  | { type: "speakFailed" }
  | { type: "submitted" }
  | { type: "tick" }
  | { type: "ownerChanged"; owner: string; requests: RequestInfo[] }
  | { type: "profileChanged"; profile: VoiceProfile }
  | { type: "grantsChanged"; grantedProfiles: string[] }
  /** The consent dialog for a waiting profile was closed without a grant. */
  | { type: "consentDismissed" };

export type Effect =
  | { type: "startSession"; owner: string; rec: number; profile: VoiceProfile }
  | { type: "startRecording"; owner: string; rec: number; profile: VoiceProfile }
  | { type: "stopRecording" }
  | { type: "cancelRecording" }
  | { type: "awaitReleased"; seq: number }
  | { type: "submitDraft" }
  | { type: "removeDraftSpan"; start: number; text: string }
  | { type: "respondApproval"; requestId: string; decision: Decision }
  | { type: "selectOption"; questionId: string; value: string }
  | { type: "advanceQuestion"; questionId: string }
  | { type: "speak"; text: string; tts: NonNullable<VoiceProfile["tts"]> }
  | { type: "stopSpeaking" }
  | { type: "toast"; message: string }
  | { type: "setEditorFrozen"; frozen: boolean }
  | { type: "unlockAudio" }
  | { type: "earcon"; kind: EarconKind }
  | { type: "requestConsent"; profile: VoiceProfile };

export type LoopConfig = {
  /** `voiceSendDelaySeconds` in ms. 0 sends as soon as the text is in. */
  sendDelayMs: number;
  echoTailMs: number;
  /** T21: pause at the cap if nothing happened for this long. */
  idlePauseMs: number;
  /** T23: errors in a row before turning off. */
  errorLimit: number;
  /** Locked decision 6. */
  speakAnswers: boolean;
  /**
   * Locked decision 7 / P7: the profile marked as fallback, normally Local.
   * Used only when it isn't a cloud profile (I10: a failure never moves audio
   * or text to another cloud provider).
   */
  fallback: { profile: VoiceProfile; location: "local" | "environment" | "cloud" } | null;
  /** Section 4's longest utterance, enforced here too so provider endpointing can't exceed it. */
  maxUtteranceMs: number;
  /** Resolves spoken and on-screen wording in the active language. */
  resolve: MFunctionType;
  /** Revision 5: short tones for listening, holding, sent and the like. */
  earcons: boolean;
};

export const DEFAULT_CONFIG: LoopConfig = {
  sendDelayMs: 5000,
  echoTailMs: 400,
  idlePauseMs: 5 * 60 * 1000,
  errorLimit: 2,
  speakAnswers: true,
  fallback: null,
  maxUtteranceMs: 60_000,
  resolve: mFallback,
  earcons: true,
};

export const LOCAL_PROFILE: VoiceProfile = {
  id: "Local",
  stt: { providerId: "local" },
  tts: { providerId: "kokoro-local" },
};
