// The logic of the web hands-free hook without React: runs the reducer's
// effects against ports and feeds events back. Recorder callbacks are handled
// a microtask later, never inside them: T3's start() releases the mic in a
// `finally` that a synchronous cancel() from its error callback would skip.

import {
  BargeDetector,
  type BargeConfig,
  createEndpointer,
  DEFAULT_BARGE,
  DEFAULT_ENDPOINTER,
  rearm,
  startedSpeaking,
  stepEndpointer,
  type EndpointerConfig,
  type EndpointerInput,
  type EndpointerState,
} from "./endpointer.ts";
import { initialState, step } from "./loop.ts";
import { toastText } from "./prompts.ts";
import { route } from "./route.ts";
import type {
  Decision,
  EarconKind,
  Effect,
  LoopConfig,
  LoopEvent,
  LoopState,
  RecorderPhase,
  Tag,
  VoiceProfile,
} from "./types.ts";
import { DEFAULT_CONFIG, LOCAL_PROFILE } from "./types.ts";

/** Callbacks a recording reports through. Each recording gets its own sink. */
export interface RecorderSink {
  phase(phase: RecorderPhase, errorCode?: string, message?: string): void;
  /** Mic level, 0–1, about 20 times a second. Repeats are fine and wanted. */
  level(v: number): void;
  /** Live transcript preview text. */
  preview(text: string): void;
  /** T3's 5-minute cap (`onDurationLimit`). */
  durationLimit(): void;
  /**
   * The controller's `routeTranscript` hook (section 1.3), called with the raw
   * transcript before cleanup. "consumed" skips cleanup and commit; `{ message }`
   * commits that text instead (command mode, revision 5).
   */
  routeTranscript(raw: string): "consumed" | "message" | { readonly message: string };
  /** The span actually inserted by `commitDraft`, after cleanup and spacing. */
  committed(start: number, text: string): void;
  /** A speech provider's error (CloudSpeechError reason). */
  providerError(code: string): void;
  /** Server endpointing only (section 14.3). */
  speechStarted(): void;
  speechEnded(): void;
}

/**
 * Every start must end in phase("recording") or phase("error"); a silent one
 * times out. On `newSession`, cancel first so T3 can't replay a stored failed
 * recording. Report every level reading and the span commitDraft inserted.
 */
export interface RecorderPort {
  start(
    /** `preRoll` (revision 6, T33): put the barge meter's last 300 ms in front of the recording. */
    request: { owner: string; profile: VoiceProfile; newSession: boolean; preRoll?: boolean },
    sink: RecorderSink,
  ): Promise<void> | void;
  stop(): void;
  cancel(): void;
  /** Resolves once the current recording has released the mic. */
  released(): Promise<void>;
}

export interface Ports {
  recorder: RecorderPort;
  composer: {
    submit(): Promise<void>;
    removeSpan(start: number, text: string): void;
    setFrozen(frozen: boolean): void;
  };
  requests: {
    respondApproval(requestId: string, decision: Decision): void;
    selectOption(questionId: string, value: string): void;
    advance(questionId: string): void;
  };
  speech: {
    /** Resolves when playback ends; rejects when it can't play. */
    speak(text: string, tts: NonNullable<VoiceProfile["tts"]>): Promise<void>;
    stop(): void;
    unlock(): void;
    /** Revision 5: a short tone; optional, so a port without one stays silent. */
    earcon?(kind: EarconKind): void;
  };
  ui: {
    toast(message: string): void;
    requestConsent(profile: VoiceProfile): void;
  };
  /**
   * Revision 6: the level-only mic meter used while T3 speaks on headphones.
   * It reports levels and keeps the last 300 ms for the pre-roll; it sends no
   * audio anywhere (I4). Optional: without it, barge-in never fires.
   */
  bargeMeter?: {
    arm(onLevel: (v: number) => void): void;
    disarm(): void;
    /** A barge was heard: keep the audio from the pre-roll on for the recorder (T33). */
    hold?(): void;
  };
  clock: {
    now(): number;
    setInterval(fn: () => void, ms: number): unknown;
    clearInterval(handle: unknown): void;
  };
}

export type DriverOptions = {
  config?: Partial<LoopConfig>;
  endpointer?: EndpointerConfig;
  initialProfile?: VoiceProfile;
  /** Profiles that can be named in a spoken switch. */
  profiles?: () => readonly VoiceProfile[];
  /** Who ends speech for a profile: the level endpointer or the provider. */
  endpointing?: (profile: VoiceProfile) => "level" | "provider";
  tickMs?: number;
  /** A start with no answer from the recorder after this long is an error. */
  startTimeoutMs?: number;
  /** Revision 6: the barge detector's numbers (section 4). */
  barge?: BargeConfig;
};

export type Driver = {
  dispatch(event: LoopEvent): void;
  getState(): LoopState;
  /** The state and the time of the step that produced it; stable between steps. */
  getSnapshot(): { readonly state: LoopState; readonly at: number };
  subscribe(listener: (state: LoopState) => void): () => void;
  dispose(): void;
};

export function createDriver(ports: Ports, options: DriverOptions = {}): Driver {
  const config: LoopConfig = { ...DEFAULT_CONFIG, ...options.config };
  const endpointerConfig = options.endpointer ?? DEFAULT_ENDPOINTER;
  const tickMs = options.tickMs ?? 250;
  const startTimeoutMs = options.startTimeoutMs ?? 10_000;
  const endpointing = options.endpointing ?? (() => "level" as const);
  const profiles = options.profiles ?? (() => []);
  const listeners = new Set<(state: LoopState) => void>();
  const bargeDetector = new BargeDetector(options.barge ?? DEFAULT_BARGE);

  let state = initialState(options.initialProfile ?? LOCAL_PROFILE, ports.clock.now());
  let snapshot = { state, at: ports.clock.now() };
  let queue: LoopEvent[] = [];
  let running = false;
  let disposing = false;
  let disposed = false;
  let ticker: unknown = null;
  /** The endpointer; null until the first level of a session that must seed. */
  let detector: EndpointerState | null = null;
  let lastLevel: { at: number; v: number } | null = null;
  /** A start waiting for the recorder's first answer. */
  let pendingStart: { tag: Tag; at: number } | null = null;
  /** Bumped by every speak and stopSpeaking: only the latest clip may report. */
  let clip = 0;
  /** Bumped by every submit and by dispose: only the latest may report. */
  let submission = 0;

  const current = (tag: Tag) => !disposed && tag.owner === state.ownerKey && tag.rec === state.rec;

  function dispatch(event: LoopEvent) {
    if (disposed) return;
    queue.push(event);
    if (running) return;
    running = true;
    try {
      while (queue.length > 0) {
        const next = queue.shift()!;
        const result = step(state, next, ports.clock.now(), config);
        state = result.state;
        snapshot = { state, at: ports.clock.now() };
        for (const effect of result.effects) {
          try {
            run(effect);
          } catch {
            // A port that throws is handled where it matters (start, speak,
            // submit, released); the rest must not stop the loop.
          }
        }
        for (const listener of listeners) {
          try {
            listener(state);
          } catch {
            // One bad subscriber can't stop the loop.
          }
        }
      }
    } finally {
      running = false;
      updateTicker();
      if (disposing && !disposed) finishDispose();
    }
  }

  /** Recorder callbacks are handled a microtask later, never inside them. */
  function later(event: LoopEvent) {
    queueMicrotask(() => dispatch(event));
  }

  function answered(tag: Tag) {
    if (pendingStart && pendingStart.tag.owner === tag.owner && pendingStart.tag.rec === tag.rec)
      pendingStart = null;
  }

  function sinkFor(tag: Tag): RecorderSink {
    // The raw transcript of this recording, for "what did you hear?" (revision 5).
    let heard: string | null = null;
    const provider = () => endpointing(state.profile) === "provider";
    const detecting = () => state.mode === "listening" || state.mode === "hearing";
    return {
      phase: (phase, errorCode, message) => {
        if (!current(tag)) return;
        if (phase === "recording" || phase === "error") answered(tag);
        later({
          type: "recorderPhase",
          phase,
          ...(errorCode === undefined ? {} : { errorCode }),
          ...(message === undefined ? {} : { message }),
          ...tag,
        });
      },
      level: (v) => {
        if (!current(tag) || provider() || !detecting()) return;
        lastLevel = { at: ports.clock.now(), v };
        feed({ type: "level", at: lastLevel.at, v }, tag);
        updateTicker();
      },
      preview: (text) => {
        if (!current(tag) || provider() || !detecting() || detector === null) return;
        feed({ type: "preview", at: ports.clock.now(), text }, tag);
      },
      durationLimit: () => {
        if (current(tag)) later({ type: "capReached", ...tag });
      },
      routeTranscript: (raw) => {
        // A transcript from a cancelled or replaced recording, or one T3
        // replays from an earlier failure outside an utterance, reaches no
        // draft (I6). A blank one goes on so T3 reports no-speech (T9).
        if (!current(tag) || state.mode !== "finishing") return "consumed";
        if (raw.trim() === "") return "message";
        const result = route(raw, state, profiles(), ports.clock.now());
        heard = raw;
        if (result.kind === "message")
          return result.text === undefined ? "message" : { message: result.text };
        later({ type: "routed", result, heard: raw, ...tag });
        return "consumed";
      },
      committed: (start, text) => {
        if (current(tag))
          later({
            type: "committed",
            start,
            text,
            ...(heard === null ? {} : { heard }),
            ...tag,
          });
      },
      providerError: (code) => {
        if (!current(tag)) return;
        answered(tag);
        later({ type: "providerError", code, ...tag });
      },
      speechStarted: () => {
        if (current(tag) && provider())
          later({ type: "speechStarted", since: ports.clock.now(), ...tag });
      },
      speechEnded: () => {
        if (current(tag) && provider()) later({ type: "speechEnded", ...tag });
      },
    };
  }

  function feed(input: EndpointerInput, tag: Tag) {
    // A new session seeds its floor from its own first readings (section 4),
    // not from when start() was called.
    detector ??= createEndpointer(input.at);
    const short = state.requests.size > 0 || state.held !== null;
    const result = stepEndpointer(detector, input, { short }, endpointerConfig);
    detector = result.state;
    const output = result.output;
    if (!output) return;
    if (output.type === "speechStarted")
      later({ type: "speechStarted", since: output.since, ...tag });
    else if (output.type === "speechEnded") later({ type: "speechEnded", ...tag });
    else {
      detector = rearm(detector);
      later({ type: "speechTooShort", ...tag });
    }
  }

  /** Keep the learned floor only if it is recent; otherwise seed again. */
  function prepareDetector(newSession: boolean) {
    const now = ports.clock.now();
    const recent =
      detector?.quiet.some((r) => r.at > now - endpointerConfig.floorWindowMs) ?? false;
    detector = !newSession && detector !== null && recent ? rearm(detector) : null;
    lastLevel = null;
  }

  /** Call an async port; a synchronous throw counts as a rejection. */
  function call<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return Promise.resolve(fn());
    } catch (error) {
      return Promise.reject(error);
    }
  }

  function run(effect: Effect) {
    if (disposed) return;
    switch (effect.type) {
      case "startSession":
      case "startRecording": {
        const tag = { owner: effect.owner, rec: effect.rec };
        const newSession = effect.type === "startSession";
        const preRoll = effect.type === "startRecording" && effect.preRoll === true;
        if (preRoll) {
          // T33: the utterance began over T3's voice; detect its end, not its start.
          detector = startedSpeaking(detector, ports.clock.now(), endpointerConfig);
          lastLevel = null;
        } else {
          prepareDetector(newSession);
        }
        pendingStart = { tag, at: ports.clock.now() };
        const failed = () => {
          if (current(tag)) {
            answered(tag);
            later({ type: "recorderPhase", phase: "error", errorCode: "start-failed", ...tag });
          }
        };
        call(async () =>
          ports.recorder.start(
            { owner: effect.owner, profile: effect.profile, newSession, preRoll },
            sinkFor(tag),
          ),
        ).catch(failed);
        return;
      }
      case "stopRecording":
        ports.recorder.stop();
        return;
      case "cancelRecording":
        pendingStart = null;
        ports.recorder.cancel();
        return;
      case "awaitReleased": {
        const seq = effect.seq;
        const done = () => dispatch({ type: "released", seq });
        call(() => ports.recorder.released()).then(done, done);
        return;
      }
      case "submitDraft": {
        const mine = ++submission;
        const done = () => {
          if (!disposed && mine === submission) dispatch({ type: "submitted" });
        };
        call(() => ports.composer.submit()).then(done, () => {
          if (disposed || mine !== submission) return;
          ports.ui.toast(toastText("send-failed", config.resolve));
          done();
        });
        return;
      }
      case "removeDraftSpan":
        ports.composer.removeSpan(effect.start, effect.text);
        return;
      case "respondApproval":
        ports.requests.respondApproval(effect.requestId, effect.decision);
        return;
      case "selectOption":
        ports.requests.selectOption(effect.questionId, effect.value);
        return;
      case "advanceQuestion":
        ports.requests.advance(effect.questionId);
        return;
      case "speak": {
        const mine = ++clip;
        call(() => ports.speech.speak(effect.text, effect.tts)).then(
          () => {
            if (mine === clip) dispatch({ type: "spoken" });
          },
          () => {
            if (mine === clip) dispatch({ type: "speakFailed" });
          },
        );
        return;
      }
      case "stopSpeaking":
        clip += 1;
        ports.speech.stop();
        return;
      case "toast":
        ports.ui.toast(effect.message);
        return;
      case "setEditorFrozen":
        ports.composer.setFrozen(effect.frozen);
        return;
      case "unlockAudio":
        ports.speech.unlock();
        return;
      case "requestConsent":
        ports.ui.requestConsent(effect.profile);
        return;
      case "armBargeIn": {
        // T32: a fresh detector per clip; it fires `barged` once (T33).
        bargeDetector.reset();
        ports.bargeMeter?.arm((v) => {
          if (disposed || state.mode !== "playing" || !state.bargeIn) return;
          if (bargeDetector.push(v, ports.clock.now())) {
            ports.bargeMeter?.hold?.();
            later({ type: "barged" });
          }
        });
        return;
      }
      case "disarmBargeIn":
        ports.bargeMeter?.disarm();
        return;
      case "earcon":
        ports.speech.earcon?.(effect.kind);
        return;
    }
  }

  function onTick() {
    const now = ports.clock.now();
    // A start the recorder never answered.
    if (pendingStart && now - pendingStart.at >= startTimeoutMs) {
      const tag = pendingStart.tag;
      pendingStart = null;
      if (current(tag))
        dispatch({ type: "recorderPhase", phase: "error", errorCode: "start-failed", ...tag });
    }
    // T3's session drops repeated identical levels: while speech is starting
    // or going on, repeat the last one so the start hold, the quiet timer and
    // the flat-noise rule keep running.
    if (repeatingLevels() && lastLevel && detector && now - lastLevel.at >= 100) {
      feed({ type: "level", at: now, v: lastLevel.v }, { owner: state.ownerKey!, rec: state.rec });
    }
    dispatch({ type: "tick" });
  }

  function repeatingLevels() {
    if (endpointing(state.profile) !== "level") return false;
    return state.mode === "hearing" || (state.mode === "listening" && detector?.phase === "rising");
  }

  /** Tick only while something time-based is running. */
  function updateTicker() {
    const needed =
      !disposed &&
      ((state.mode === "listening" && state.held?.deadline != null) ||
        state.mode === "echo-tail" ||
        state.mode === "hearing" ||
        pendingStart !== null ||
        repeatingLevels());
    if (needed && ticker === null) {
      ticker = ports.clock.setInterval(onTick, tickMs);
    } else if (!needed && ticker !== null) {
      ports.clock.clearInterval(ticker);
      ticker = null;
    }
  }

  function finishDispose() {
    disposed = true;
    queue = [];
    submission += 1;
    clip += 1;
    pendingStart = null;
    ports.bargeMeter?.disarm();
    if (ticker !== null) ports.clock.clearInterval(ticker);
    ticker = null;
    listeners.clear();
  }

  return {
    dispatch,
    getState: () => state,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose() {
      if (disposed || disposing) return;
      disposing = true;
      // Turn off through the reducer so the mic is cancelled, playback stops
      // and the editor unfreezes. Called from inside a dispatch (a listener or
      // an effect), the disable runs when that dispatch finishes.
      dispatch({ type: "disable" });
    },
  };
}
