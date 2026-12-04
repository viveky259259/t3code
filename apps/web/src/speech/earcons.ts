import type { EarconKind } from "@t3tools/client-runtime/voice-loop";

/** One tone: starts `at` ms into the earcon, lasts `ms`, and may glide from one pitch to another. */
type Tone = {
  readonly at: number;
  readonly ms: number;
  readonly from: number;
  readonly to?: number;
};

/**
 * Hands-free earcons (T3-VOICE-LOOP.md revision 5). Each one ends within 100 ms, so the
 * endpointer, which needs 100 ms above its threshold to call it speech, can't take one for you.
 */
export const EARCON_TONES: Record<EarconKind, readonly Tone[]> = {
  listening: [
    { at: 0, ms: 40, from: 660 },
    { at: 45, ms: 40, from: 880 },
  ],
  heard: [{ at: 0, ms: 40, from: 880 }],
  holding: [{ at: 0, ms: 60, from: 520 }],
  countdown: [{ at: 0, ms: 30, from: 1040 }],
  sent: [{ at: 0, ms: 80, from: 660, to: 990 }],
  refused: [
    { at: 0, ms: 40, from: 330 },
    { at: 50, ms: 40, from: 260 },
  ],
  "needs-you": [
    { at: 0, ms: 25, from: 880 },
    { at: 35, ms: 25, from: 660 },
    { at: 70, ms: 25, from: 880 },
  ],
  sleep: [{ at: 0, ms: 80, from: 660, to: 440 }],
  wake: [{ at: 0, ms: 80, from: 440, to: 660 }],
};

const PEAK_GAIN = 0.06;
const ATTACK_SECONDS = 0.005;

export type EarconPlayer = {
  /** Called from the click that turns hands-free on, so the browser lets audio play. */
  unlock(): void;
  play(kind: EarconKind): void;
};

/** Plays earcons through one audio context, created only once audio is unlocked. */
export function createEarconPlayer(
  makeContext: () => AudioContext = () => new AudioContext(),
): EarconPlayer {
  let unlocked = false;
  let context: AudioContext | null = null;

  function current(): AudioContext | null {
    if (!unlocked) return null;
    if (!context) {
      try {
        context = makeContext();
      } catch {
        return null;
      }
    }
    if (context.state === "suspended") void context.resume().catch(() => undefined);
    return context;
  }

  return {
    unlock() {
      unlocked = true;
      current();
    },
    play(kind) {
      const audio = current();
      if (!audio) return;
      const base = audio.currentTime;
      for (const tone of EARCON_TONES[kind]) {
        try {
          const start = base + tone.at / 1000;
          const end = start + tone.ms / 1000;
          const oscillator = audio.createOscillator();
          const gain = audio.createGain();
          oscillator.frequency.setValueAtTime(tone.from, start);
          if (tone.to !== undefined) oscillator.frequency.linearRampToValueAtTime(tone.to, end);
          gain.gain.setValueAtTime(0, start);
          gain.gain.linearRampToValueAtTime(PEAK_GAIN, start + ATTACK_SECONDS);
          gain.gain.linearRampToValueAtTime(0, end);
          oscillator.connect(gain);
          gain.connect(audio.destination);
          oscillator.start(start);
          oscillator.stop(end);
        } catch {
          // An earcon is a nicety; a failure to play one never affects the loop.
        }
      }
    },
  };
}
