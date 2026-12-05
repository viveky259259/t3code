import { expect, it, vi } from "vite-plus/test";

// Revision 6 (T33): the barge meter keeps the last 300 ms, holds from the barge on,
// and hands the whole span to T3's recorder in one piece.
it("keeps a 300 ms pre-roll, holds after a barge, and hands it over on take", async () => {
  using globals = new DisposableStack();
  const setGlobal = (name: string, value: unknown) => {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    globals.defer(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    });
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  };
  class Worklet {
    readonly port = {
      onmessage: null as ((event: { data: string }) => void) | null,
      postMessage: vi.fn<(data: unknown) => void>(),
    };
    process(_inputs: Float32Array[][]): boolean {
      return true;
    }
  }
  let Processor!: new (options?: {
    processorOptions: { meterOnly: boolean; preRollMs?: number };
  }) => Worklet;
  setGlobal("sampleRate", 48_000);
  setGlobal("AudioWorkletProcessor", Worklet);
  setGlobal("registerProcessor", (_name: string, processor: typeof Processor) => {
    Processor = processor;
  });
  await import("./pcmWorklet");
  const meter = new Processor({ processorOptions: { meterOnly: true, preRollMs: 300 } });
  meter.port.onmessage?.({ data: "start" });
  const feed = (seconds: number, value: number) => {
    for (let i = 0; i < seconds * 100; i++) meter.process([[new Float32Array(480).fill(value)]]);
  };

  feed(1, 0.1); // T3 talking in your ear: only the last 300 ms are kept
  feed(0.5, 0.5); // you start speaking
  meter.port.onmessage?.({ data: "hold" });
  feed(0.5, 0.9); // the recorder is still starting
  meter.port.onmessage?.({ data: "take" });

  const posts = meter.port.postMessage.mock.calls.map(([data]) => data);
  expect(posts.some((data) => data instanceof Float32Array)).toBe(false);
  const handed = posts.find(
    (data): data is { preRoll: Float32Array } =>
      typeof data === "object" && data !== null && "preRoll" in data,
  );
  expect(handed).toBeDefined();
  const pcm = handed!.preRoll;
  // 300 ms of ring plus 500 ms held, at 16 kHz.
  expect(Math.abs(pcm.length - 12_800)).toBeLessThan(200);
  expect(pcm[100]).toBeCloseTo(0.5, 1);
  expect(pcm.at(-100)).toBeCloseTo(0.9, 1);
});
