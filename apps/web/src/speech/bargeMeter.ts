// Revision 6 (T32–T33): the level meter while T3 speaks on headphones. It keeps the
// last 300 ms, holds from a barge on, and T3's recorder takes that audio after the clip
// stops. Nothing here is sent or transcribed (I4); unclaimed audio is dropped.

import { chooseRecordingMicrophone } from "./browserMicrophones";
import { requestMicrophone } from "./requestMicrophone";
import workletUrl from "./pcmWorklet.ts?worker&url";

const PRE_ROLL_MS = 300;
/** A held pre-roll nobody takes within this long is dropped. */
const HOLD_MS = 3_000;
/** take() gives up on the worklet after this long. */
const TAKE_TIMEOUT_MS = 250;

export type BargeMeter = {
  arm(onLevel: (level: number) => void): void;
  disarm(): void;
  /** The driver heard a barge: keep the audio from the pre-roll on for the recorder. */
  hold(): void;
  /** T3's recorder starting: the held audio, or null when there is none. */
  takePreRoll(): Promise<Float32Array | null>;
};

type Capture = {
  readonly stream: MediaStream;
  readonly context: AudioContext;
  readonly node: AudioWorkletNode;
};

export type MeterOpener = (onMessage: (data: unknown) => void) => Promise<Capture>;

async function openMeter(onMessage: (data: unknown) => void): Promise<Capture> {
  const stream = await requestMicrophone(await chooseRecordingMicrophone());
  const context = new AudioContext();
  try {
    await context.audioWorklet.addModule(workletUrl);
    const node = new AudioWorkletNode(context, "t3-pcm-capture", {
      channelCount: 1,
      processorOptions: { meterOnly: true, preRollMs: PRE_ROLL_MS },
    });
    node.port.onmessage = ({ data }: MessageEvent<unknown>) => onMessage(data);
    context.createMediaStreamSource(stream).connect(node);
    // The processor outputs silence; connecting keeps the graph running.
    node.connect(context.destination);
    await context.resume();
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
    node.port.postMessage("start");
    return { stream, context, node };
  } catch (error) {
    stream.getTracks().forEach((track) => track.stop());
    void context.close();
    throw error;
  }
}

function createBargeMeter(open: MeterOpener = openMeter): BargeMeter {
  let capture: Capture | null = null;
  let opening: Promise<Capture | null> | null = null;
  /** Bumped on every arm and close, so a late open closes itself. */
  let generation = 0;
  let onLevel: ((level: number) => void) | null = null;
  let holding = false;
  let holdTimer: ReturnType<typeof setTimeout> | null = null;
  let taker: ((pcm: Float32Array | null) => void) | null = null;

  const onMessage = (data: unknown) => {
    if (typeof data === "number") {
      onLevel?.(data);
      return;
    }
    if (typeof data === "object" && data !== null && "preRoll" in data) {
      const resolve = taker;
      taker = null;
      resolve?.((data as { preRoll: Float32Array }).preRoll);
    }
  };

  function close() {
    generation += 1;
    if (holdTimer !== null) clearTimeout(holdTimer);
    holdTimer = null;
    holding = false;
    onLevel = null;
    taker?.(null);
    taker = null;
    const current = capture;
    capture = null;
    opening = null;
    if (!current) return;
    current.node.disconnect();
    current.node.port.close();
    current.stream.getTracks().forEach((track) => track.stop());
    void current.context.close();
  }

  return {
    arm(nextOnLevel) {
      if (holding) close();
      onLevel = nextOnLevel;
      if (capture || opening) return;
      const mine = ++generation;
      opening = open(onMessage).then(
        (opened) => {
          if (mine !== generation) {
            opened.node.disconnect();
            opened.stream.getTracks().forEach((track) => track.stop());
            void opened.context.close();
            return null;
          }
          capture = opened;
          opening = null;
          return opened;
        },
        () => {
          if (mine === generation) opening = null;
          return null;
        },
      );
    },
    disarm() {
      // A barge's held audio waits for the recorder; anything else stops now.
      if (!holding) {
        close();
        return;
      }
      onLevel = null;
      holdTimer ??= setTimeout(close, HOLD_MS);
    },
    hold() {
      if (!capture) return;
      holding = true;
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
      capture.node.port.postMessage("hold");
    },
    async takePreRoll() {
      if (!holding || !capture) return null;
      const current = capture;
      const pcm = await new Promise<Float32Array | null>((resolve) => {
        taker = resolve;
        // oxlint-disable-next-line unicorn/require-post-message-target-origin -- AudioWorklet MessagePorts do not accept a target origin
        current.node.port.postMessage("take");
        setTimeout(() => {
          if (taker === resolve) {
            taker = null;
            resolve(null);
          }
        }, TAKE_TIMEOUT_MS);
      });
      close();
      return pcm;
    },
  };
}

/** One mic, one meter: shared by the hands-free loop and T3's recorder. */
export const bargeMeter = createBargeMeter();
