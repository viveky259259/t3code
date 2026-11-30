import { expect, it, vi } from "vite-plus/test";

import { createBrowserPcmCapture } from "./browserPcmCapture";

it("reports the duration limit once when the worklet and the timer both reach it", async () => {
  using globals = new DisposableStack();
  const ports: { onmessage: ((event: { data: unknown }) => void) | null }[] = [];
  class FakeWorkletNode {
    readonly port = { onmessage: null, postMessage: () => {}, close: () => {} };
    onprocessorerror = null;
    constructor() {
      ports.push(this.port);
    }
    connect() {}
    disconnect() {}
  }
  class FakeAudioContext {
    readonly audioWorklet = { addModule: async () => {} };
    readonly destination = {};
    createMediaStreamSource = () => ({ connect: () => {} });
    resume = async () => {};
    close = async () => {};
  }
  const track = { stop: () => {}, addEventListener: () => {} };
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("AudioWorkletNode", FakeWorkletNode);
  vi.stubGlobal("navigator", {
    mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) },
  });
  globals.defer(() => vi.unstubAllGlobals());
  vi.useFakeTimers();
  globals.defer(() => vi.useRealTimers());

  const onDurationLimit = vi.fn();
  const capture = createBrowserPcmCapture(
    { getMicrophoneId: () => "default", onLevel: () => {}, onDurationLimit, onError: () => {} },
    async () => ({ locale: "en", transcribe: async () => "" }),
  );
  const abort = new AbortController();
  await capture.transcriber.prepare({ signal: abort.signal });
  await capture.recorder.prepareToRecordAsync(abort.signal);
  capture.recorder.record({ forDuration: 300 });
  ports[0]!.onmessage?.({ data: "limit" });
  vi.advanceTimersByTime(300_000);
  expect(onDurationLimit).toHaveBeenCalledOnce();
});
