import { describe, expect, it } from "vite-plus/test";
import type { EarconKind } from "@t3tools/client-runtime/voice-loop";

import { createEarconPlayer, EARCON_TONES } from "./earcons";

const KINDS: EarconKind[] = [
  "listening",
  "heard",
  "holding",
  "countdown",
  "sent",
  "refused",
  "needs-you",
  "sleep",
  "wake",
];

describe("earcons", () => {
  it("keeps every earcon under 100 ms, so the endpointer can't take it for speech", () => {
    for (const kind of KINDS) {
      const end = Math.max(...EARCON_TONES[kind].map((tone) => tone.at + tone.ms));
      expect(end, kind).toBeLessThan(100);
    }
  });

  it("plays nothing until audio is unlocked, then one oscillator per tone", () => {
    const started: number[] = [];
    let contexts = 0;
    class FakeContext {
      currentTime = 1;
      state = "running";
      destination = {};
      constructor() {
        contexts += 1;
      }
      resume() {
        return Promise.resolve();
      }
      createOscillator() {
        return {
          frequency: { setValueAtTime() {}, linearRampToValueAtTime() {} },
          connect() {},
          start: (at: number) => started.push(at),
          stop() {},
        };
      }
      createGain() {
        return {
          gain: { setValueAtTime() {}, linearRampToValueAtTime() {} },
          connect() {},
        };
      }
    }
    const player = createEarconPlayer(() => new FakeContext() as unknown as AudioContext);
    player.play("sent");
    expect(contexts).toBe(0);
    player.unlock();
    player.play("needs-you");
    expect(contexts).toBe(1);
    expect(started).toHaveLength(EARCON_TONES["needs-you"].length);
  });
});
