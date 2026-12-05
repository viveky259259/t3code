import { PcmResampler } from "./pcmResampler";

declare const sampleRate: number;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void;

/** How long a held barge pre-roll may grow while T3's recorder starts. */
const HOLD_SECONDS = 3;

class PcmCaptureProcessor extends AudioWorkletProcessor {
  private readonly resampler = new PcmResampler(sampleRate);
  private chunk = new Float32Array(8_000);
  private length = 0;
  private recording = false;
  private flushed = false;
  private samples = 0;
  private levelSamples = 0;
  private levelEnergy = 0;
  private level = 0;
  private readonly meterOnly: boolean;
  // Revision 6: the barge meter keeps the last `preRollMs` of 16 kHz audio in a ring.
  // "hold" keeps everything from there on (up to HOLD_SECONDS) and "take" posts it.
  private readonly ring: Float32Array;
  private ringAt = 0;
  private ringFilled = 0;
  private held: Float32Array[] | null = null;
  private heldSamples = 0;

  constructor(options?: {
    readonly processorOptions?: { readonly meterOnly?: boolean; readonly preRollMs?: number };
  }) {
    super();
    this.meterOnly = options?.processorOptions?.meterOnly === true;
    const preRollMs = options?.processorOptions?.preRollMs ?? 0;
    this.ring = new Float32Array(Math.max(0, Math.round((16_000 * preRollMs) / 1000)));
    this.port.onmessage = ({ data }) => {
      if (data === "start") this.recording = true;
      if (data === "hold" && this.held === null) {
        this.held = [this.ringContents()];
        this.heldSamples = this.held[0]!.length;
      }
      if (data === "take") {
        const parts = this.held ?? [this.ringContents()];
        const total = parts.reduce((sum, part) => sum + part.length, 0);
        const preRoll = new Float32Array(total);
        let at = 0;
        for (const part of parts) {
          preRoll.set(part, at);
          at += part.length;
        }
        this.held = null;
        this.recording = false;
        this.port.postMessage({ preRoll }, [preRoll.buffer]);
      }
      if (data === "stop") {
        this.recording = false;
        if (!this.meterOnly && !this.flushed) this.append(this.resampler.flush());
        this.flushed = true;
        if (this.length) this.publish();
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
        this.port.postMessage("stopped");
      }
    };
  }

  private ringContents(): Float32Array {
    const out = new Float32Array(this.ringFilled);
    const start =
      (this.ringAt - this.ringFilled + this.ring.length) % Math.max(1, this.ring.length);
    for (let i = 0; i < this.ringFilled; i++) out[i] = this.ring[(start + i) % this.ring.length]!;
    return out;
  }

  private keep(pcm: Float32Array) {
    if (this.held !== null) {
      if (this.heldSamples >= 16_000 * HOLD_SECONDS) return;
      this.held.push(pcm.slice());
      this.heldSamples += pcm.length;
      return;
    }
    for (const sample of pcm) {
      this.ring[this.ringAt] = sample;
      this.ringAt = (this.ringAt + 1) % this.ring.length;
      this.ringFilled = Math.min(this.ringFilled + 1, this.ring.length);
    }
  }

  private publish() {
    const pcm = this.chunk.slice(0, this.length);
    this.port.postMessage(pcm, [pcm.buffer]);
    this.length = 0;
  }

  private append(pcm: Float32Array) {
    for (const sample of pcm) {
      if (this.samples === 16_000 * 300) {
        this.recording = false;
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
        this.port.postMessage("limit");
        break;
      }
      this.chunk[this.length++] = sample;
      this.samples++;
      if (this.length === this.chunk.length) this.publish();
    }
  }

  process(inputs: Float32Array[][]): boolean {
    if (!this.recording) return true;
    const channels = inputs[0];
    if (!channels?.[0]) return true;
    const mono = new Float32Array(channels[0].length);
    for (const channel of channels)
      for (let i = 0; i < mono.length; i++) mono[i]! += channel[i]! / channels.length;
    // Metering must not wait for the half-second transcription chunks.
    for (const sample of mono) {
      this.levelEnergy += sample * sample;
      this.levelSamples++;
      if (this.levelSamples >= sampleRate / 20) {
        const target = Math.min(1, Math.sqrt(this.levelEnergy / this.levelSamples) * 4);
        // Soften brief peaks without delaying meter updates or transcription.
        const timeConstant = target > this.level ? 0.075 : 0.2;
        const decay = Math.exp(-this.levelSamples / sampleRate / timeConstant);
        this.level = target + (this.level - target) * decay;
        this.port.postMessage(this.level, []);
        this.levelEnergy = 0;
        this.levelSamples = 0;
      }
    }
    if (!this.meterOnly) this.append(this.resampler.push(mono));
    else if (this.ring.length > 0) this.keep(this.resampler.push(mono));
    return true;
  }
}

registerProcessor("t3-pcm-capture", PcmCaptureProcessor);
