// End of utterance (section 4): a pure function over the level stream.
// Durations are in milliseconds, so ~50 ms web readings and 80 ms phone
// readings behave the same. All numbers are tunable (section 15).

export type EndpointerConfig = {
  floorWindowMs: number;
  floorPercentile: number;
  seedMs: number;
  seedMaxLevel: number;
  flatMs: number;
  flatTolerance: number;
  startFactor: number;
  startMin: number;
  startCap: number;
  startHoldMs: number;
  endFactor: number;
  endMin: number;
  endCap: number;
  /**
   * The end threshold stays at least this far above the floor, so a room at
   * or above the 0.4 cap (or a loud fan) can still end speech.
   */
  endFloorMargin: number;
  quietMs: number;
  minSpeechMs: number;
  /** While a request is open or a message is held. */
  minSpeechShortMs: number;
  maxUtteranceMs: number;
};

export const DEFAULT_ENDPOINTER: EndpointerConfig = {
  floorWindowMs: 3000,
  floorPercentile: 0.2,
  seedMs: 500,
  seedMaxLevel: 0.1,
  flatMs: 4000,
  flatTolerance: 0.2,
  startFactor: 3,
  startMin: 0.04,
  startCap: 0.6,
  startHoldMs: 100,
  endFactor: 2,
  endMin: 0.03,
  endCap: 0.4,
  endFloorMargin: 1.2,
  quietMs: 700,
  minSpeechMs: 250,
  minSpeechShortMs: 100,
  maxUtteranceMs: 60_000,
};

type Reading = { at: number; v: number };

export type EndpointerState = {
  armedAt: number;
  /** Non-speech readings, newest last, for the noise floor. */
  quiet: Reading[];
  floor: number;
  phase: "quiet" | "rising" | "speaking" | "done";
  aboveSince: number | null;
  speechSince: number | null;
  quietSince: number | null;
  lastPreviewAt: number | null;
  lastPreviewText: string;
  sawPreview: boolean;
  flat: { level: number; since: number } | null;
};

export type EndpointerInput =
  | { type: "level"; at: number; v: number }
  | { type: "preview"; at: number; text: string };

export type EndpointerOutput =
  | { type: "speechStarted"; since: number }
  | { type: "speechEnded"; reason: "quiet" | "max" }
  | { type: "speechTooShort" };

export type EndpointerOptions = { short: boolean };

export function createEndpointer(armedAt: number): EndpointerState {
  return {
    armedAt,
    quiet: [],
    floor: 0,
    phase: "quiet",
    aboveSince: null,
    speechSince: null,
    quietSince: null,
    lastPreviewAt: null,
    lastPreviewText: "",
    sawPreview: false,
    flat: null,
  };
}

/**
 * After an utterance ends (or was too short) while the same recording goes on:
 * a fresh detector that keeps the learned noise floor.
 */
export function rearm(state: EndpointerState): EndpointerState {
  return { ...createEndpointer(state.armedAt), quiet: state.quiet, floor: state.floor };
}

/**
 * Revision 6 (T33): a recording started by a barge begins mid-utterance. The
 * detector starts in the speaking phase, keeping a learned floor if there is one,
 * so the usual quiet rule ends the utterance.
 */
export function startedSpeaking(
  previous: EndpointerState | null,
  since: number,
  c: EndpointerConfig = DEFAULT_ENDPOINTER,
): EndpointerState {
  const base = previous ? rearm(previous) : createEndpointer(since - c.seedMs);
  return { ...base, phase: "speaking", speechSince: since };
}

/** Which source ends speech for a profile's provider (section 14.3). */
export function endpointingSource(
  capabilities: { stt?: { endpointing: "client" | "server" } } | undefined,
): "level" | "provider" {
  return capabilities?.stt?.endpointing === "server" ? "provider" : "level";
}

export function startThreshold(floor: number, c: EndpointerConfig = DEFAULT_ENDPOINTER): number {
  return Math.min(c.startCap, Math.max(floor * c.startFactor, c.startMin));
}

export function endThreshold(floor: number, c: EndpointerConfig = DEFAULT_ENDPOINTER): number {
  return Math.max(
    Math.min(c.endCap, Math.max(floor * c.endFactor, c.endMin)),
    floor * c.endFloorMargin,
  );
}

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]!;
}

function computeFloor(quiet: Reading[], armedAt: number, now: number, c: EndpointerConfig): number {
  const recent = quiet.filter((r) => r.at > now - c.floorWindowMs);
  // Seed from the first 500 ms after arming, leaving out loud readings.
  const usable = recent.filter((r) => r.at - armedAt >= c.seedMs || r.v <= c.seedMaxLevel);
  return percentile(
    usable.map((r) => r.v),
    c.floorPercentile,
  );
}

export function stepEndpointer(
  state: EndpointerState,
  input: EndpointerInput,
  options: EndpointerOptions,
  c: EndpointerConfig = DEFAULT_ENDPOINTER,
): { state: EndpointerState; output: EndpointerOutput | null } {
  if (state.phase === "done") return { state, output: null };
  const s: EndpointerState = { ...state };

  if (input.type === "preview") {
    // Only new preview text counts; a repeated partial is not new words.
    const text = input.text.trim();
    if (text.length === 0 || text === s.lastPreviewText) return { state, output: null };
    s.lastPreviewText = text;
    s.lastPreviewAt = input.at;
    if (s.phase === "rising" || s.phase === "speaking") s.sawPreview = true;
    // New preview text resets the quiet timer and the flat-noise detector.
    if (s.phase === "speaking") {
      s.quietSince = null;
      s.flat = null;
    }
    return { state: s, output: null };
  }

  const { at, v } = input;

  if (s.phase === "quiet" || s.phase === "rising") {
    // The first 500 ms only seed the floor (readings above 0.1 left out).
    if (at - s.armedAt < c.seedMs) {
      if (v <= c.seedMaxLevel) {
        s.quiet = [...s.quiet, { at, v }];
        s.floor = computeFloor(s.quiet, s.armedAt, at, c);
      }
      return { state: s, output: null };
    }
    const threshold = startThreshold(s.floor, c);
    if (v > threshold) {
      if (s.aboveSince === null) s.aboveSince = at;
      s.phase = "rising";
      if (at - s.aboveSince >= c.startHoldMs) {
        s.phase = "speaking";
        s.speechSince = s.aboveSince;
        s.quietSince = null;
        s.flat = { level: v, since: at };
        return { state: s, output: { type: "speechStarted", since: s.speechSince } };
      }
      return { state: s, output: null };
    }
    s.phase = "quiet";
    s.aboveSince = null;
    s.sawPreview = false;
    s.quiet = [...s.quiet.filter((r) => r.at > at - c.floorWindowMs), { at, v }];
    s.floor = computeFloor(s.quiet, s.armedAt, at, c);
    return { state: s, output: null };
  }

  // phase === "speaking"
  const since = s.speechSince!;
  if (at - since >= c.maxUtteranceMs) {
    s.phase = "done";
    return { state: s, output: { type: "speechEnded", reason: "max" } };
  }

  // A steady level (a fan) with no new words for 4 s becomes the new floor.
  if (s.flat && Math.abs(v - s.flat.level) <= s.flat.level * c.flatTolerance) {
    const noNewWords = s.lastPreviewAt === null || s.lastPreviewAt <= s.flat.since;
    if (noNewWords && at - s.flat.since >= c.flatMs && v > s.floor) {
      s.floor = v;
      s.flat = { level: v, since: at };
    }
  } else {
    s.flat = { level: v, since: at };
  }

  if (v < endThreshold(s.floor, c)) {
    if (s.quietSince === null) s.quietSince = at;
    if (at - s.quietSince >= c.quietMs) {
      s.phase = "done";
      const spoke = s.quietSince - since;
      const minimum = options.short ? c.minSpeechShortMs : c.minSpeechMs;
      if (spoke < minimum && !s.sawPreview) return { state: s, output: { type: "speechTooShort" } };
      return { state: s, output: { type: "speechEnded", reason: "quiet" } };
    }
  } else {
    s.quietSince = null;
  }
  return { state: s, output: null };
}

// Revision 6, section 4: barge-in on headphones. A level-only detector for the
// clip now playing; the driver feeds it the barge meter and raises `barged`.

export type BargeConfig = {
  /** The floor is taken from the levels in the first part of the clip. */
  floorMs: number;
  /** About 24 dB over the floor. */
  factor: number;
  min: number;
  cap: number;
  /** Three times the speech-start time, so a cough or a click doesn't count. */
  holdMs: number;
};

export const DEFAULT_BARGE: BargeConfig = {
  floorMs: 300,
  factor: 16,
  min: 0.08,
  cap: 0.6,
  holdMs: 300,
};

export class BargeDetector {
  private startedAt: number | null = null;
  private seed: number[] = [];
  private floor: number | null = null;
  private aboveSince: number | null = null;
  private lastAt: number | null = null;
  private fired = false;
  private readonly config: BargeConfig;

  constructor(config: BargeConfig = DEFAULT_BARGE) {
    this.config = config;
  }

  /** A new clip: forget the floor and any speech heard so far. */
  reset() {
    this.startedAt = null;
    this.seed = [];
    this.floor = null;
    this.aboveSince = null;
    this.lastAt = null;
    this.fired = false;
  }

  /** Feed one level reading; true exactly once, when the barge is heard. */
  push(level: number, now: number): boolean {
    if (this.fired) return false;
    // Each reading stands for the time since the one before (≈ 50 ms on the web, 80 ms on the phone).
    const interval = this.lastAt === null ? 0 : now - this.lastAt;
    this.lastAt = now;
    if (this.startedAt === null) this.startedAt = now;
    if (this.floor === null) {
      if (now - this.startedAt < this.config.floorMs) {
        this.seed.push(level);
        return false;
      }
      const sorted = [...this.seed].sort((a, b) => a - b);
      this.floor = sorted[Math.floor(sorted.length / 2)] ?? 0;
    }
    const threshold = Math.min(
      this.config.cap,
      Math.max(this.floor * this.config.factor, this.config.min),
    );
    if (level <= threshold) {
      this.aboveSince = null;
      return false;
    }
    if (this.aboveSince === null) this.aboveSince = now;
    if (now - this.aboveSince + interval >= this.config.holdMs) {
      this.fired = true;
      return true;
    }
    return false;
  }
}
