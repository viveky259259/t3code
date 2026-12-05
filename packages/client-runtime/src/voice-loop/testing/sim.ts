// A tiny world for reducer tests: a fake clock, a draft, and helpers that
// raise the events the web driver would raise.

import { initialState, step } from "../loop.ts";
import { route } from "../route.ts";
import type {
  Effect,
  LoopConfig,
  LoopEvent,
  LoopState,
  RequestInfo,
  VoiceProfile,
} from "../types.ts";
import { DEFAULT_CONFIG, LOCAL_PROFILE } from "../types.ts";

export const OWNER = "thread-1";
export const OTHER = "thread-2";

export const OPENAI: VoiceProfile = {
  id: "OpenAI",
  stt: { providerId: "openai", model: "gpt-transcribe" },
  tts: { providerId: "openai", voice: "alloy" },
};
export const ELEVEN: VoiceProfile = {
  id: "ElevenLabs",
  stt: { providerId: "elevenlabs" },
  tts: { providerId: "elevenlabs", voice: "rachel" },
};

export function approval(
  id: string,
  extra: Partial<Extract<RequestInfo, { kind: "approval" }>> = {},
): RequestInfo {
  return {
    id,
    kind: "approval",
    choices: [
      { label: "Yes", decision: "accept" },
      { label: "Yes, and don't ask again for this command", decision: "acceptForSession" },
      { label: "No, and tell Codex what to do differently", decision: "decline" },
    ],
    ...extra,
  };
}

export function question(id: string, multiSelect = false): RequestInfo {
  return {
    id,
    kind: "question",
    multiSelect,
    options: [
      { label: "Use Postgres", value: "pg" },
      { label: "Use SQLite", value: "sqlite" },
      { label: "Keep the files", value: "files" },
    ],
  };
}

export class Sim {
  state: LoopState;
  now = 0;
  config: LoopConfig;
  draft = "";
  /** Effects of the last event. */
  fx: Effect[] = [];
  /** Every effect so far. */
  log: Effect[] = [];
  sent: string[] = [];

  constructor(config: Partial<LoopConfig> = {}, profile: VoiceProfile = LOCAL_PROFILE) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.state = initialState(profile, 0);
  }

  send(event: LoopEvent): Effect[] {
    const result = step(this.state, event, this.now, this.config);
    this.state = result.state;
    this.fx = result.effects;
    this.log.push(...result.effects);
    for (const effect of result.effects) {
      if (effect.type === "submitDraft") {
        this.sent.push(this.draft);
        this.draft = "";
      }
      if (effect.type === "removeDraftSpan") {
        this.draft =
          this.draft.slice(0, effect.start) + this.draft.slice(effect.start + effect.text.length);
      }
    }
    return result.effects;
  }

  advance(ms: number) {
    this.now += ms;
  }

  tag() {
    return { owner: this.state.ownerKey ?? OWNER, rec: this.state.rec };
  }

  has(type: Effect["type"], effects: Effect[] = this.fx): boolean {
    return effects.some((e) => e.type === type);
  }

  find<T extends Effect["type"]>(
    type: T,
    effects: Effect[] = this.fx,
  ): Extract<Effect, { type: T }> | undefined {
    return effects.find((e) => e.type === type) as Extract<Effect, { type: T }> | undefined;
  }

  enable(requests: RequestInfo[] = [], granted: string[] = ["Local", "OpenAI"]) {
    this.send({ type: "enable", owner: OWNER, requests, grantedProfiles: granted });
    this.send({ type: "recorderPhase", phase: "recording", ...this.tag() });
  }

  release() {
    return this.send({ type: "released", seq: this.state.releaseSeq });
  }

  /** Speak, stop: listening → hearing → finishing. */
  speakAndStop() {
    this.send({ type: "speechStarted", since: this.now, ...this.tag() });
    this.advance(800);
    this.send({ type: "speechEnded", ...this.tag() });
  }

  /**
   * A whole utterance as the driver handles it: speech, end, routing on the
   * raw text, then `routed` (consumed) or `committed` (message), then release.
   */
  utter(text: string, profiles: VoiceProfile[] = []) {
    this.speakAndStop();
    const result = route(text, this.state, profiles, this.now);
    if (result.kind === "consumed") {
      this.send({ type: "routed", result, heard: text, ...this.tag() });
    } else {
      const message = result.text ?? text;
      const piece = this.draft.length > 0 ? ` ${message}` : message;
      const start = this.draft.length;
      this.draft += piece;
      this.send({ type: "committed", start, text: piece, heard: text, ...this.tag() });
    }
    this.release();
    return result;
  }

  /** Drain playback: spoken, then the echo tail. */
  finishPlayback() {
    this.send({ type: "spoken" });
    this.advance(this.config.echoTailMs);
    this.send({ type: "tick" });
  }

  tickFor(ms: number, every = 250) {
    for (let t = 0; t < ms; t += every) {
      this.advance(every);
      this.send({ type: "tick" });
    }
  }
}
