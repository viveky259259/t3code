// The hands-free loop reducer (section 3, rows T1–T31, S1–S6; section 14.3,
// rows P1–P7; revision 5 adds T26–T31, earcons and the listen modes; revision 6
// adds T32–T39: barge-in on headphones, ear-first answers and the echo guard). Pure: step(state, event, now) → { state, effects }. No timers
// and no I/O; the web driver turns effects into calls and feeds events back.

import {
  answerLayers,
  codeNeededPrompt,
  commandOnlyPrompt,
  confirmPrompt,
  consentToast,
  detailPrompt,
  drillDownSpeech,
  FATAL_ERROR_CODES,
  heardPrompt,
  listenModePrompt,
  refusalPrompt,
  requestPrompt,
  switchedToast,
  toastText,
  turnEndedSpeech,
  voiceErrorToast,
  wrongCodePrompt,
} from "./prompts.ts";
import type {
  After,
  EarconKind,
  Effect,
  LoopConfig,
  LoopEvent,
  LoopMode,
  LoopState,
  OpenRequest,
  RequestInfo,
  RouteAction,
  SpeakItem,
  SpeakPriority,
  Tag,
  VoiceProfile,
} from "./types.ts";
import { DEFAULT_CONFIG, isGrant, LOCAL_PROFILE } from "./types.ts";

export type StepResult = { state: LoopState; effects: Effect[] };

const PRIORITY_RANK: Record<SpeakPriority, number> = { request: 0, status: 1, summary: 2 };
const ACTIVE_MODES: readonly LoopMode[] = [
  "arming",
  "listening",
  "hearing",
  "finishing",
  "settling",
  "sending",
  "playing",
  "echo-tail",
];
/**
 * The held countdown runs only while listening. Section 3.1 freezes it in
 * hearing, finishing, playing and echo-tail; settling, arming, sending, off and
 * paused are added so a profile switch or a slow release can't let it expire
 * unseen (OPEN-ISSUES.md, item 6).
 */
const RUNNING_MODES: readonly LoopMode[] = ["listening"];
const EDITOR_FROZEN_MODES: readonly LoopMode[] = ["arming", "hearing", "finishing"];
/** T29: the third miss in a row sends you to the screen. */
const MISS_LIMIT = 3;
/** T30: the countdown beeps for its last seconds. */
const COUNTDOWN_BEEP_SECONDS = 3;

/**
 * T31: a two-digit check code, digits 1–9, so "oh" and "zero" never matter.
 * Derived from the request and the time, so the reducer stays pure.
 */
export function checkCodeFor(requestId: string, now: number): string {
  let hash = 2166136261;
  for (const char of `${requestId}:${now}`) {
    hash ^= char.charCodeAt(0);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return `${1 + (hash % 9)}${1 + (Math.floor(hash / 9) % 9)}`;
}

export function initialState(profile: VoiceProfile = LOCAL_PROFILE, now = 0): LoopState {
  return {
    mode: "off",
    ownerKey: null,
    held: null,
    requests: new Map(),
    speech: null,
    turnRunning: false,
    speakQueue: [],
    after: "listen",
    echoUntil: null,
    consecutiveErrors: 0,
    lastActivityAt: now,
    profile,
    pendingProfile: null,
    listenMode: "normal",
    lastSpoken: null,
    lastHeard: null,
    pauseAfterSpeech: false,
    countdownBeep: null,
    output: "speakers",
    bargeIn: false,
    answer: null,
    speaking: null,
    recorder: "idle",
    rec: 0,
    releaseSeq: 0,
    awaitingRelease: false,
    session: null,
    sendReason: null,
    startOnRelease: false,
    grantedProfiles: [],
    awaitingConsent: false,
    speakFailedToasted: false,
    editedDuringUtterance: false,
    editorFrozen: false,
  };
}

function isActive(mode: LoopMode): boolean {
  return ACTIVE_MODES.includes(mode);
}

/** The speech-to-text destination a profile records to: one session each (section 14.1). */
function destinationOf(profile: VoiceProfile): string {
  return `${profile.stt.providerId}|${profile.stt.model ?? ""}|${profile.stt.language ?? ""}`;
}

export function seedRequests(
  list: readonly RequestInfo[],
  previous?: Map<string, OpenRequest>,
): Map<string, OpenRequest> {
  const next = new Map<string, OpenRequest>();
  for (const info of list) {
    const before = previous?.get(info.id);
    next.set(info.id, {
      ...info,
      pendingGrant: before?.pendingGrant ?? null,
      checkCode: before?.checkCode ?? null,
      misses: before?.misses ?? 0,
    } as OpenRequest);
  }
  return next;
}

/** Same speech-to-text destination and the same voice: switching to it changes nothing. */
function sameProfile(a: VoiceProfile, b: VoiceProfile): boolean {
  return (
    a.id === b.id &&
    destinationOf(a) === destinationOf(b) &&
    JSON.stringify(a.tts) === JSON.stringify(b.tts)
  );
}

/** What the voice pill shows (I9, I13). */
export function view(state: LoopState, now: number) {
  const deadline = state.held?.deadline ?? null;
  return {
    mode: state.mode,
    recording: state.recorder === "active",
    profileId: state.profile.id,
    pendingProfileId: state.pendingProfile?.id ?? null,
    awaitingConsent: state.awaitingConsent,
    held: state.held !== null,
    countdownSeconds: deadline === null ? null : Math.max(0, Math.ceil((deadline - now) / 1000)),
    requestsOpen: state.requests.size,
    // I9: the pill says when the loop is asleep or in command mode.
    listenMode: state.listenMode,
  };
}

class Step {
  readonly s: LoopState;
  readonly fx: Effect[] = [];
  readonly now: number;
  readonly c: LoopConfig;

  constructor(state: LoopState, now: number, config: LoopConfig) {
    this.s = { ...state, requests: new Map(state.requests), speakQueue: [...state.speakQueue] };
    this.now = now;
    this.c = config;
  }

  emit(effect: Effect) {
    this.fx.push(effect);
  }

  /** Revision 5: a short tone; never over our own speech (I4), and asleep only sleep/wake. */
  earcon(kind: EarconKind) {
    if (!this.c.earcons) return;
    if (this.s.mode === "playing" || this.s.mode === "echo-tail") return;
    if (this.s.listenMode === "asleep" && kind !== "sleep" && kind !== "wake") return;
    this.emit({ type: "earcon", kind });
  }

  granted(profile: VoiceProfile): boolean {
    return this.s.grantedProfiles.includes(profile.id);
  }

  /** Stop or cancel whatever the recorder is doing; idempotent in the controller. */
  cancelRecording() {
    if (this.s.recorder !== "idle") {
      this.emit({ type: "cancelRecording" });
      this.s.recorder = "releasing";
      // Late events from a cancelled recording must not match the next one.
      this.s.rec += 1;
    }
  }

  stopRecording() {
    this.emit({ type: "stopRecording" });
    this.s.recorder = "releasing";
  }

  stopSpeaking() {
    if (this.s.mode === "playing") {
      this.emit({ type: "stopSpeaking" });
      this.clipEnded();
    }
  }

  /** The clip stopped or ended: the barge meter goes off (I4), and the echo window starts (I16). */
  clipEnded() {
    if (this.s.bargeIn) {
      this.emit({ type: "disarmBargeIn" });
      this.s.bargeIn = false;
    }
    if (this.s.speaking && this.s.speaking.endedAt === null)
      this.s.speaking = { ...this.s.speaking, endedAt: this.now };
  }

  /** T16 / T34 / T35: after a clip, the echo tail; none on headphones by default. */
  echoTail(headphones: boolean) {
    const tail = headphones ? this.c.echoTailHeadphonesMs : this.c.echoTailMs;
    if (tail <= 0) {
      this.s.echoUntil = null;
      this.resumeListening();
      return;
    }
    this.s.mode = "echo-tail";
    this.s.echoUntil = this.now + tail;
  }

  awaitReleased() {
    this.s.releaseSeq += 1;
    this.s.awaitingRelease = true;
    this.emit({ type: "awaitReleased", seq: this.s.releaseSeq });
  }

  /** "Settle to X": set after, go to settling, await the mic's release. */
  settle(after: After) {
    this.s.after = after;
    this.s.mode = "settling";
    this.awaitReleased();
  }

  /** Leave every active mode for off or paused (T18 and the like). */
  stopAll(to: "off" | "paused") {
    this.cancelRecording();
    if (this.s.mode === "playing" || this.s.mode === "echo-tail")
      this.emit({ type: "stopSpeaking" });
    this.clipEnded();
    this.s.speakQueue = [];
    this.s.echoUntil = null;
    this.s.sendReason = null;
    this.s.startOnRelease = false;
    this.s.editedDuringUtterance = false;
    this.s.pauseAfterSpeech = false;
    this.settlePendingProfile();
    if (to === "off") {
      this.s.session = null;
      this.s.listenMode = "normal";
    }
    if (this.s.recorder === "releasing") this.awaitReleased();
    this.s.mode = to;
  }

  /** Stopping: a granted waiting profile becomes the profile (as P1); an ungranted one is dropped. */
  settlePendingProfile() {
    const pending = this.s.pendingProfile;
    if (pending && this.granted(pending)) this.s.profile = pending;
    this.s.pendingProfile = null;
    this.s.awaitingConsent = false;
  }

  /** T1: arm the loop for `ownerKey` with a granted profile. */
  arm() {
    const s = this.s;
    s.mode = "arming";
    s.consecutiveErrors = 0;
    s.speakFailedToasted = false;
    s.lastActivityAt = this.now;
    this.emit({ type: "unlockAudio" });
    if (s.recorder === "idle") this.startRecorder();
    else s.startOnRelease = true;
  }

  enqueue(text: string | null, priority: SpeakPriority, requestId?: string) {
    if (!text) return;
    // I14: asleep, nothing is said.
    if (this.s.listenMode === "asleep") return;
    this.s.lastSpoken = text;
    if (!this.s.profile.tts) {
      // A profile that doesn't speak shows the text instead.
      this.emit({ type: "toast", message: text });
      return;
    }
    const item: SpeakItem =
      requestId === undefined ? { text, priority } : { text, priority, requestId };
    this.s.speakQueue.push(item);
    this.s.speakQueue.sort((a, b) => PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority]);
  }

  /**
   * Apply a waiting profile at a safe point: the recorder is idle (P5, and
   * T17 so P4's "queued text is spoken in the new one" holds). Returns false
   * when the waiting profile has no grant: the loop pauses and asks (P6).
   */
  applyPendingProfile(): boolean {
    const pending = this.s.pendingProfile;
    if (!pending) return true;
    if (!this.granted(pending)) {
      this.s.awaitingConsent = true;
      this.s.mode = "paused";
      this.s.speakQueue = [];
      this.s.sendReason = null;
      this.s.startOnRelease = false;
      this.emit({ type: "toast", message: consentToast(pending.id, this.c.resolve) });
      this.emit({ type: "requestConsent", profile: pending });
      return false;
    }
    this.s.profile = pending;
    this.s.pendingProfile = null;
    this.s.awaitingConsent = false;
    return true;
  }

  /** Start (or restart) recording; the recorder must be idle (I3). `preRoll` only from T33. */
  startRecorder(preRoll = false) {
    const owner = this.s.ownerKey;
    if (owner === null || this.s.recorder !== "idle") return;
    const destination = destinationOf(this.s.profile);
    this.s.rec += 1;
    this.s.editedDuringUtterance = false;
    const sameSession =
      this.s.session?.owner === owner && this.s.session.destination === destination;
    if (sameSession) {
      this.emit({
        type: "startRecording",
        owner,
        rec: this.s.rec,
        profile: this.s.profile,
        ...(preRoll ? { preRoll: true } : {}),
      });
    } else {
      this.s.session = { owner, destination };
      this.emit({ type: "startSession", owner, rec: this.s.rec, profile: this.s.profile });
    }
    this.s.recorder = "active";
  }

  /** S1 / S6 / T17: back to listening, or straight to playing if speech is queued. */
  resumeListening() {
    if (!this.applyPendingProfile()) return;
    if (this.s.speakQueue.length > 0) {
      this.play();
      return;
    }
    // T29: everything is said; the third miss pauses here.
    if (this.s.pauseAfterSpeech) {
      this.stopAll("paused");
      return;
    }
    this.s.mode = "listening";
    this.s.speech = null;
    this.startRecorder();
  }

  /** S4 / T17: speak the next queued item. The recorder is idle (I4). */
  play() {
    const tts = this.s.profile.tts;
    const next = this.s.speakQueue.shift();
    if (!next || !tts) {
      this.s.speakQueue = [];
      this.s.mode = "listening";
      this.startRecorder();
      return;
    }
    this.s.mode = "playing";
    this.emit({ type: "speak", text: next.text, tts });
    this.s.speaking = { text: next.text, endedAt: null };
    // T32: on headphones, a level-only meter listens for you speaking over T3.
    if (this.s.output === "headphones" && this.c.bargeIn) {
      this.emit({ type: "armBargeIn" });
      this.s.bargeIn = true;
    }
  }

  clearPendingGrants(except?: string) {
    for (const [id, request] of this.s.requests) {
      if (id !== except && request.pendingGrant)
        this.s.requests.set(id, { ...request, pendingGrant: null });
    }
  }

  current(tag: Tag): boolean {
    return tag.owner === this.s.ownerKey && tag.rec === this.s.rec;
  }

  finish(): StepResult {
    const s = this.s;
    // T15: something to say while nobody speaks → stop listening and play.
    if (s.mode === "listening" && s.speakQueue.length > 0 && s.recorder === "active") {
      this.cancelRecording();
      this.settle("play");
    }
    // P2 for a switch chosen while arming/settling/sending: apply it before the next utterance.
    if (s.mode === "listening" && s.pendingProfile && s.recorder === "active") {
      this.cancelRecording();
      this.settle("listen");
    }
    if (s.mode !== "hearing" && s.mode !== "finishing") s.speech = null;
    // held.deadline: frozen while a request is open or in the frozen modes;
    // reset to now + delay when it comes back, never resumed part-way.
    if (s.held) {
      // I14: asleep, the countdown is frozen too.
      const frozen =
        s.requests.size > 0 || !RUNNING_MODES.includes(s.mode) || s.listenMode === "asleep";
      if (frozen) s.held = { ...s.held, deadline: null };
      else if (s.held.deadline === null) {
        s.held = { ...s.held, deadline: this.now + this.c.sendDelayMs };
        s.countdownBeep = null;
      }
    }
    const frozenEditor = EDITOR_FROZEN_MODES.includes(s.mode);
    if (frozenEditor !== s.editorFrozen) {
      s.editorFrozen = frozenEditor;
      this.emit({ type: "setEditorFrozen", frozen: frozenEditor });
    }
    return { state: s, effects: this.fx };
  }
}

export function step(
  state: LoopState,
  event: LoopEvent,
  now: number,
  config: LoopConfig = DEFAULT_CONFIG,
): StepResult {
  const t = new Step(state, now, config);
  const s = t.s;

  switch (event.type) {
    case "enable": {
      if (isActive(s.mode)) break;
      s.grantedProfiles = [...event.grantedProfiles];
      if (s.ownerKey !== event.owner) s.held = null;
      s.ownerKey = event.owner;
      s.requests = seedRequests(event.requests);
      // T1 needs the same audio grant as dictation (I8).
      const profile = s.pendingProfile ?? s.profile;
      if (!t.granted(profile)) {
        s.awaitingConsent = true;
        if (profile !== s.profile) s.pendingProfile = profile;
        t.emit({ type: "toast", message: consentToast(profile.id, t.c.resolve) });
        t.emit({ type: "requestConsent", profile });
        break;
      }
      s.profile = profile;
      s.pendingProfile = null;
      s.awaitingConsent = false;
      t.arm();
      break;
    }

    case "disable":
      // T18
      if (s.mode !== "off") t.stopAll("off");
      break;

    case "pause": {
      if (!isActive(s.mode)) break;
      s.sendReason = null;
      s.startOnRelease = false;
      if (s.mode === "settling") {
        s.after = "pause";
        break;
      }
      if (s.recorder !== "idle") {
        t.cancelRecording();
        if (s.mode === "playing" || s.mode === "echo-tail") t.emit({ type: "stopSpeaking" });
        t.clipEnded();
        s.speakQueue = [];
        t.settle("pause");
      } else {
        t.stopAll("paused");
      }
      break;
    }

    case "grantsChanged": {
      s.grantedProfiles = [...event.grantedProfiles];
      const target = s.pendingProfile ?? s.profile;
      const resuming = s.awaitingConsent && t.granted(target);
      if (s.mode !== "off" && !t.granted(s.profile) && !resuming) {
        // T18: consent lost.
        t.stopAll("off");
        break;
      }
      if (!resuming) break;
      s.awaitingConsent = false;
      if (s.mode === "paused") {
        // P6: resumes after the grant.
        if (s.recorder === "idle") t.resumeListening();
        else {
          s.mode = "settling";
          s.after = "listen";
          t.awaitReleased();
        }
      } else if (s.mode === "off" && s.ownerKey !== null) {
        // T1 was waiting for this grant.
        s.profile = target;
        s.pendingProfile = null;
        t.arm();
      }
      break;
    }

    case "consentDismissed": {
      // The waiting profile is dropped; nothing is sent to it (I10).
      if (s.awaitingConsent || s.pendingProfile) {
        s.awaitingConsent = false;
        if (s.pendingProfile && !t.granted(s.pendingProfile)) s.pendingProfile = null;
      }
      break;
    }

    case "recorderPhase": {
      if (!t.current(event)) break;
      if (s.mode === "arming" && event.phase === "recording" && s.recorder === "active") {
        s.mode = "listening"; // T2
        t.earcon("listening");
        break;
      }
      // Ended with nothing routed or committed (empty, or the draft refused it): listen again.
      if (s.mode === "finishing" && event.phase === "idle") {
        t.settle("listen");
        break;
      }
      // T25: something else ended the recording (a question closing, Esc, the indicator, a
      // disposed session). Nothing was heard to send: release and listen again.
      if (
        event.phase === "idle" &&
        s.recorder === "active" &&
        (s.mode === "arming" || s.mode === "listening" || s.mode === "hearing")
      ) {
        t.cancelRecording();
        t.settle("listen");
        break;
      }
      if (event.phase !== "error") break;
      const code = event.errorCode ?? "unknown";
      if (s.mode === "arming") {
        // T3
        t.emit({ type: "toast", message: event.message ?? voiceErrorToast(t.c.resolve) });
        t.stopAll("off");
        break;
      }
      if (s.mode !== "listening" && s.mode !== "hearing" && s.mode !== "finishing") break;
      if (code === "no-speech") {
        // T9
        t.cancelRecording();
        t.settle("listen");
        break;
      }
      if (FATAL_ERROR_CODES.includes(code)) {
        // T23, fatal: off with T3's message.
        t.emit({ type: "toast", message: event.message ?? voiceErrorToast(t.c.resolve) });
        t.stopAll("off");
        break;
      }
      transientError(t);
      break;
    }

    case "providerError": {
      // P7: counts as a transient error; fallback only to a granted fallback profile.
      if (!t.current(event)) break;
      if (
        s.mode !== "arming" &&
        s.mode !== "listening" &&
        s.mode !== "hearing" &&
        s.mode !== "finishing"
      )
        break;
      transientError(t, true);
      break;
    }

    case "released": {
      // Only the release we asked for counts; a duplicate can't mark a live mic idle.
      if (!s.awaitingRelease || event.seq !== s.releaseSeq) break;
      s.awaitingRelease = false;
      if (s.recorder === "releasing") s.recorder = "idle";
      if (s.mode === "arming" && s.startOnRelease) {
        s.startOnRelease = false;
        t.startRecorder();
        break;
      }
      if (s.mode !== "settling") break;
      onSettled(t);
      break;
    }

    case "speechStarted": {
      if (!t.current(event) || s.mode !== "listening") break;
      s.mode = "hearing"; // T4
      s.speech = { since: event.since, quietSince: null };
      s.lastActivityAt = now;
      break;
    }

    case "speechEnded": {
      if (!t.current(event) || s.mode !== "hearing") break;
      s.mode = "finishing"; // T5
      t.stopRecording();
      t.earcon("heard");
      break;
    }

    case "speechTooShort": {
      if (!t.current(event) || s.mode !== "hearing") break;
      s.mode = "listening"; // T6: the deadline is reset by normalization.
      break;
    }

    case "capReached": {
      if (!t.current(event)) break;
      if (s.mode === "listening") {
        // T21: silence is never transcribed.
        t.cancelRecording();
        const idle = !s.turnRunning && now - s.lastActivityAt >= config.idlePauseMs;
        t.settle(idle ? "pause" : "listen");
      } else if (s.mode === "hearing") {
        s.mode = "finishing"; // T22
        t.stopRecording();
        t.earcon("heard");
      }
      break;
    }

    case "routed": {
      if (!t.current(event) || s.mode !== "finishing" || event.result.kind !== "consumed") break;
      s.consecutiveErrors = 0;
      // I14: asleep, routing only yields wake or ignored; re-check, so a forged action can't act.
      const action: RouteAction =
        s.listenMode === "asleep" && !["wake", "ignored", "echo"].includes(event.result.action.kind)
          ? { kind: "ignored" }
          : event.result.action;
      // "What did you hear?" reports the utterance before it; asleep, nothing is kept.
      if (
        event.heard !== undefined &&
        action.kind !== "heard" &&
        action.kind !== "ignored" &&
        action.kind !== "echo"
      )
        s.lastHeard = event.heard;
      const after = doAction(t, action); // T7
      // I5: typed into while this utterance was heard: typing wins, hands-free pauses.
      t.settle(s.editedDuringUtterance ? "pause" : after);
      break;
    }

    case "committed": {
      if (!t.current(event) || s.mode !== "finishing") break;
      // T8
      s.consecutiveErrors = 0;
      if (s.listenMode === "asleep") {
        // I14: routing consumes everything while asleep, so this can't be a message; never hold it.
        t.settle("listen");
        break;
      }
      if (event.heard !== undefined) s.lastHeard = event.heard;
      t.clearPendingGrants();
      if (s.editedDuringUtterance) {
        // I5: the draft was typed into meanwhile; nothing is held or sent.
        s.held = null;
        t.emit({ type: "toast", message: toastText("typing-paused", t.c.resolve) });
        t.settle("pause");
        break;
      }
      const held = s.held;
      if (held && event.start === held.start + held.text.length) {
        s.held = {
          ...held,
          text: held.text + event.text,
          parts: [...held.parts, event.text.length],
        };
      } else {
        s.held = {
          start: event.start,
          text: event.text,
          deadline: null,
          parts: [event.text.length],
        };
      }
      const sendNow = config.sendDelayMs === 0 && s.requests.size === 0;
      if (sendNow) s.sendReason = "held";
      else if (s.requests.size === 0) t.earcon("holding");
      t.settle(sendNow ? "send" : "listen");
      break;
    }

    case "draftEdited": {
      // T12: typing wins (I5). A Send click waiting for release is dropped too (S3).
      s.held = null;
      s.sendReason = null;
      if (s.mode === "hearing" || s.mode === "finishing") s.editedDuringUtterance = true;
      if (s.mode === "listening") {
        t.cancelRecording();
        t.emit({ type: "toast", message: toastText("typing-paused", t.c.resolve) });
        t.settle("pause");
      }
      break;
    }

    case "manualSend": {
      if (s.mode !== "listening") break;
      // T11: a click is your decision, even with a request open.
      t.cancelRecording();
      s.sendReason = "manual";
      t.settle("send");
      break;
    }

    case "requestsChanged": {
      // T13, in any mode.
      const before = s.requests;
      s.requests = seedRequests(event.list, before);
      s.speakQueue = s.speakQueue.filter(
        (item) => item.requestId === undefined || s.requests.has(item.requestId),
      );
      if (isActive(s.mode)) {
        for (const info of event.list) {
          if (before.has(info.id)) continue;
          t.enqueue(requestPrompt(info, t.c.resolve), "request", info.id);
          t.earcon("needs-you");
        }
      }
      break;
    }

    case "turnStarted":
      s.turnRunning = true; // T24
      s.answer = null; // T36: a new turn forgets the old answer
      break;

    case "turnEnded": {
      s.turnRunning = false; // T14
      if (!isActive(s.mode)) break;
      // T36: keep the layers for drill-down; a failed turn keeps only its files and failures.
      const layers = answerLayers(event.answer, event.facts, t.c.resolve);
      s.answer =
        event.outcome === "completed" ? { ...layers, next: 1 } : { ...layers, layers: [], next: 0 };
      if (event.outcome === "completed" && !config.speakAnswers) break;
      t.enqueue(
        turnEndedSpeech(event.outcome, event.answer, t.c.resolve, event.facts),
        event.outcome === "completed" ? "summary" : "status",
      );
      break;
    }

    case "spoken": {
      if (s.mode !== "playing") break;
      s.lastActivityAt = now;
      const headphones = s.bargeIn; // T34 when the meter was armed, else T16
      t.clipEnded();
      t.echoTail(headphones);
      break;
    }

    case "skipSpeech": {
      if (s.mode !== "playing") break;
      // T35: stop the clip; whatever else is queued still plays after the tail.
      const headphones = s.bargeIn;
      t.stopSpeaking();
      t.echoTail(headphones);
      break;
    }

    case "barged": {
      if (s.mode !== "playing" || !s.bargeIn) break;
      // T33: you spoke over T3 on headphones. Stop it, record with the pre-roll,
      // and let the queue wait until this utterance is routed. No echo tail.
      t.stopSpeaking();
      s.mode = "hearing";
      s.speech = { since: now, quietSince: null };
      s.lastActivityAt = now;
      t.startRecorder(true);
      break;
    }

    case "outputChanged": {
      s.output = event.route; // T38
      if (event.route === "speakers" && s.bargeIn) {
        t.emit({ type: "disarmBargeIn" });
        s.bargeIn = false;
      }
      break;
    }

    case "speakFailed": {
      if (s.mode !== "playing") break;
      t.clipEnded();
      if (!s.speakFailedToasted) {
        s.speakFailedToasted = true;
        t.emit({ type: "toast", message: toastText("speak-failed", t.c.resolve) });
      }
      t.settle("listen"); // T16, failed
      break;
    }

    case "submitted": {
      if (s.mode !== "sending") break;
      s.lastActivityAt = now; // S6
      t.resumeListening();
      break;
    }

    case "tick": {
      if (
        s.mode === "listening" &&
        s.held &&
        s.held.deadline !== null &&
        now >= s.held.deadline &&
        s.requests.size === 0
      ) {
        // T10
        t.cancelRecording();
        s.sendReason = "held";
        t.settle("send");
      } else if (
        s.mode === "hearing" &&
        s.speech &&
        now - s.speech.since >= config.maxUtteranceMs
      ) {
        // Section 4's longest utterance, whatever ends speech (OPEN-ISSUES.md, item 9).
        s.mode = "finishing";
        t.stopRecording();
      } else if (s.mode === "echo-tail" && s.echoUntil !== null && now >= s.echoUntil) {
        // T17
        s.echoUntil = null;
        t.resumeListening();
      }
      // T30: the last seconds of a running countdown beep once each.
      const deadline = s.mode === "listening" ? (s.held?.deadline ?? null) : null;
      if (deadline !== null && s.requests.size === 0) {
        const left = Math.ceil((deadline - now) / 1000);
        if (left >= 1 && left <= COUNTDOWN_BEEP_SECONDS && left !== s.countdownBeep) {
          s.countdownBeep = left;
          t.earcon("countdown");
        }
      }
      break;
    }

    case "ownerChanged": {
      if (!isActive(s.mode)) {
        // T19: the mic stays off (I8).
        s.ownerKey = event.owner;
        s.requests = seedRequests(event.requests);
        s.held = null;
        s.speakQueue = [];
        s.sendReason = null;
        s.turnRunning = false;
        break;
      }
      // T20
      t.cancelRecording();
      if (s.mode === "playing" || s.mode === "echo-tail") t.emit({ type: "stopSpeaking" });
      t.clipEnded();
      s.held = null;
      s.speakQueue = [];
      s.echoUntil = null;
      s.sendReason = null;
      s.startOnRelease = false;
      s.turnRunning = false;
      s.editedDuringUtterance = false;
      s.ownerKey = event.owner;
      s.requests = seedRequests(event.requests);
      // A loop already settling to pause or off stays that way.
      const keep =
        s.mode === "settling" && (s.after === "pause" || s.after === "off") ? s.after : "listen";
      t.settle(keep);
      break;
    }

    case "profileChanged": {
      const profile = event.profile;
      if (!isActive(s.mode)) {
        // P1 (an ungranted profile is asked for at enable).
        s.profile = profile;
        s.pendingProfile = null;
        s.awaitingConsent = false;
        break;
      }
      if (sameProfile(profile, s.profile)) {
        s.pendingProfile = null;
        break;
      }
      s.pendingProfile = profile;
      if (s.mode === "listening") {
        // P2 (and P6 for an ungranted profile, applied once settled).
        t.cancelRecording();
        t.settle("listen");
      }
      // P3/P4 and the other modes: applied at the next safe point.
      break;
    }
  }

  return t.finish();
}

function transientError(t: Step, providerError = false) {
  const s = t.s;
  s.consecutiveErrors += 1;
  t.cancelRecording(); // also clears the stored retry recording
  if (s.consecutiveErrors < t.c.errorLimit) {
    t.settle("listen");
    return;
  }
  const fallback = t.c.fallback?.location === "cloud" ? null : (t.c.fallback?.profile ?? null);
  if (providerError && fallback && fallback.id !== s.profile.id && t.granted(fallback)) {
    s.pendingProfile = fallback;
    s.consecutiveErrors = 0;
    t.emit({ type: "toast", message: switchedToast(fallback.id, t.c.resolve) });
    t.settle("listen");
    return;
  }
  t.emit({ type: "toast", message: toastText("too-many-errors", t.c.resolve) });
  t.settle("off");
}

/** T7: do the routed action; returns what settling leads to. */
function doAction(t: Step, action: RouteAction): After {
  const s = t.s;
  const keepGrantFor =
    action.kind === "confirm" || action.kind === "grant-pending" ? action.requestId : undefined;
  // I2: a pending grant is dropped by any other utterance, except an inspection (revision 5).
  // Revision 6: an echo is T3's own voice, not an utterance; it changes nothing (I16).
  const inspection =
    action.kind === "inspect" ||
    action.kind === "echo" ||
    (action.kind === "heard" && s.requests.size > 0);
  if (!inspection) t.clearPendingGrants(keepGrantFor);
  switch (action.kind) {
    case "answer": {
      const request = s.requests.get(action.requestId);
      if (
        request?.kind === "approval" &&
        request.choices.some((c) => c.decision === action.decision)
      ) {
        s.requests.set(request.id, { ...request, pendingGrant: null });
        t.emit({ type: "respondApproval", requestId: request.id, decision: action.decision });
        t.emit({
          type: "toast",
          message:
            action.decision === "cancel"
              ? toastText("cancelled", t.c.resolve)
              : toastText("declined", t.c.resolve),
        });
      }
      return "listen";
    }
    case "grant-pending": {
      const request = s.requests.get(action.requestId);
      if (
        request?.kind === "approval" &&
        request.choices.some((c) => c.decision === action.decision)
      ) {
        // T31: "always", session grants and high-risk requests need a check code.
        const highRisk = action.decision !== "accept" || request.risk === "high";
        const checkCode = highRisk ? checkCodeFor(request.id, t.now) : null;
        s.requests.set(request.id, {
          ...request,
          pendingGrant: action.decision,
          checkCode,
          misses: 0,
        });
        t.enqueue(confirmPrompt(action.label, t.c.resolve, checkCode), "request", request.id);
      }
      return "listen";
    }
    case "confirm": {
      const request = s.requests.get(action.requestId);
      if (request?.kind === "approval" && request.pendingGrant && isGrant(request.pendingGrant)) {
        const code = request.checkCode;
        if (code !== null && action.code !== code) {
          if (action.code === undefined) {
            // Bare "confirm": ask for the code; the grant waits.
            t.enqueue(codeNeededPrompt(code, t.c.resolve), "request", request.id);
          } else {
            // A wrong code drops the grant (stricter than I2).
            s.requests.set(request.id, { ...request, pendingGrant: null, checkCode: null });
            t.enqueue(wrongCodePrompt(t.c.resolve), "request", request.id);
            t.earcon("refused");
          }
          return "listen";
        }
        t.emit({ type: "respondApproval", requestId: request.id, decision: request.pendingGrant });
        t.emit({ type: "toast", message: toastText("approved", t.c.resolve) });
        s.requests.set(request.id, { ...request, pendingGrant: null, checkCode: null });
      } else if (request) {
        t.enqueue(refusalPrompt("nothing-to-confirm", t.c.resolve), "request", request.id);
      }
      return "listen";
    }
    case "select": {
      const request = s.requests.get(action.requestId);
      if (request?.kind === "question") {
        for (const value of action.values) {
          if (request.options.some((o) => o.value === value)) {
            t.emit({ type: "selectOption", questionId: request.id, value });
          }
        }
      }
      return "listen";
    }
    case "advance": {
      if (s.requests.get(action.requestId)?.kind === "question") {
        t.emit({ type: "advanceQuestion", questionId: action.requestId });
      }
      return "listen";
    }
    case "refused": {
      const request = s.requests.get(action.requestId);
      if (!request) return "listen";
      t.earcon("refused");
      if (action.hint === "nothing-to-confirm") {
        t.enqueue(refusalPrompt(action.hint, t.c.resolve), "request", request.id);
        return "listen";
      }
      // T29: the hint escalates; the third miss sends you to the screen and pauses.
      const misses = request.misses + 1;
      t.enqueue(refusalPrompt(action.hint, t.c.resolve, misses), "request", request.id);
      if (misses >= MISS_LIMIT) {
        s.requests.set(request.id, { ...request, misses: 0 });
        s.pauseAfterSpeech = true;
      } else {
        s.requests.set(request.id, { ...request, misses });
      }
      return "listen";
    }
    case "inspect": {
      const request = s.requests.get(action.requestId);
      if (request) t.enqueue(detailPrompt(request, t.c.resolve), "request", request.id);
      return "listen";
    }
    case "heard":
      t.enqueue(heardPrompt(s.lastHeard, t.c.resolve), "status");
      return "listen";
    case "repeat":
      if (s.lastSpoken) t.enqueue(s.lastSpoken, "status");
      else t.emit({ type: "toast", message: toastText("nothing-to-repeat", t.c.resolve) });
      return "listen";
    case "read-back":
      if (s.held) t.enqueue(s.held.text.trim(), "status");
      else t.emit({ type: "toast", message: toastText("nothing-held", t.c.resolve) });
      return "listen";
    case "scratch-last": {
      const held = s.held;
      if (!held) {
        t.emit({ type: "toast", message: toastText("nothing-held", t.c.resolve) });
        return "listen";
      }
      const last = held.parts.at(-1) ?? held.text.length;
      if (held.parts.length <= 1 || last >= held.text.length) {
        t.emit({ type: "removeDraftSpan", start: held.start, text: held.text });
        s.held = null;
        return "listen";
      }
      const keep = held.text.length - last;
      t.emit({ type: "removeDraftSpan", start: held.start + keep, text: held.text.slice(keep) });
      s.held = { ...held, text: held.text.slice(0, keep), parts: held.parts.slice(0, -1) };
      return "listen";
    }
    case "sleep":
      // T26: grants were dropped above; nothing more is said until "wake up" (I14).
      s.speakQueue = [];
      s.pauseAfterSpeech = false;
      s.listenMode = "asleep";
      t.earcon("sleep");
      t.emit({ type: "toast", message: toastText("asleep", t.c.resolve) });
      return "listen";
    case "wake":
      // T27: awake again; every open request is announced.
      s.listenMode = "normal";
      t.earcon("wake");
      for (const request of s.requests.values())
        t.enqueue(requestPrompt(request, t.c.resolve), "request", request.id);
      return "listen";
    case "ignored":
      return "listen"; // T28
    case "listen-mode":
      s.listenMode = action.mode;
      t.enqueue(listenModePrompt(action.mode, t.c.resolve), "status");
      return "listen";
    case "command-only":
      t.earcon("refused");
      t.enqueue(commandOnlyPrompt(t.c.resolve), "status");
      return "listen";
    case "more":
    case "files":
    case "failures": {
      // T37: the next layer of the last answer, its files, or its failures.
      t.enqueue(drillDownSpeech(action.kind, s.answer, t.c.resolve), "summary");
      if (action.kind === "more" && s.answer && s.answer.next < s.answer.layers.length)
        s.answer = { ...s.answer, next: s.answer.next + 1 };
      return "listen";
    }
    case "skip":
      // Mostly after a barge: drop queued summaries and status, keep request prompts.
      s.speakQueue = s.speakQueue.filter((item) => item.priority === "request");
      return "listen";
    case "echo":
      // T39: dropped before routing; nothing else happens.
      return "listen";
    case "send": {
      // I1 and I5: a voice send needs a held message and no open request.
      if (s.held && s.requests.size === 0) {
        s.sendReason = "held";
        return "send";
      }
      if (!s.held) t.emit({ type: "toast", message: toastText("nothing-to-send", t.c.resolve) });
      return "listen";
    }
    case "cancel": {
      if (s.held) {
        t.emit({ type: "removeDraftSpan", start: s.held.start, text: s.held.text });
        s.held = null;
      }
      return "listen";
    }
    case "stop":
      return "pause";
    case "switch": {
      // Spoken switching only to a granted profile (section 14.3).
      const profile = action.profile;
      if (sameProfile(profile, s.profile)) {
        s.pendingProfile = null;
      } else if (t.granted(profile)) {
        s.pendingProfile = profile;
        t.emit({ type: "toast", message: switchedToast(profile.id, t.c.resolve) });
      } else {
        t.emit({ type: "toast", message: consentToast(profile.id, t.c.resolve) });
      }
      return "listen";
    }
  }
}

/** S1–S5 (with P5): the mic is released; act on `after`. */
function onSettled(t: Step) {
  const s = t.s;
  const after = s.after;
  s.after = "listen";
  switch (after) {
    case "listen":
      t.resumeListening(); // S1 (or S4 if speech is queued)
      return;
    case "send": {
      const manual = s.sendReason === "manual";
      const heldSend = s.sendReason === "held" && s.held !== null && s.requests.size === 0;
      s.sendReason = null;
      if (manual || heldSend) {
        // S2. A waiting profile is applied at S6, when listening resumes.
        s.mode = "sending";
        s.held = null;
        t.emit({ type: "submitDraft" });
        t.earcon("sent");
      } else {
        t.resumeListening(); // S3: nothing sent
      }
      return;
    }
    case "play":
      // S4
      if (!t.applyPendingProfile()) return;
      if (s.speakQueue.length > 0) t.play();
      else t.resumeListening();
      return;
    case "pause":
    case "off":
      // S5
      t.settlePendingProfile();
      s.sendReason = null;
      s.startOnRelease = false;
      s.pauseAfterSpeech = false;
      if (after === "off") {
        s.session = null;
        s.listenMode = "normal";
      }
      s.speakQueue = [];
      s.mode = after === "pause" ? "paused" : "off";
      return;
  }
}
