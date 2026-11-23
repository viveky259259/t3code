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
