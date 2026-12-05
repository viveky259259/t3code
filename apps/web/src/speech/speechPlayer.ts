// Revision 6: plays the voice the server made for a prompt or an answer. One clip at
// a time; stop() silences it at once and settles its promise, so the driver moves on.

export type SpeechPlayer = {
  /** Called from the click that turns hands-free on, so the browser lets audio play. */
  unlock(): void;
  /** Resolves when the clip ends or is stopped; rejects when it can't be played. */
  play(audio: ArrayBuffer): Promise<void>;
  stop(): void;
};

export function createSpeechPlayer(
  makeContext: () => AudioContext = () => new AudioContext(),
): SpeechPlayer {
  let context: AudioContext | null = null;
  let current: { source: AudioBufferSourceNode; done: () => void } | null = null;

  function audio(): AudioContext {
    context ??= makeContext();
    if (context.state === "suspended") void context.resume().catch(() => undefined);
    return context;
  }

  function stop() {
    const playing = current;
    current = null;
    if (!playing) return;
    try {
      playing.source.stop();
    } catch {
      // Already stopped.
    }
    playing.done();
  }

  return {
    unlock() {
      try {
        audio();
      } catch {
        // No audio output: speaking fails later and the loop shows prompts instead.
      }
    },
    async play(clip) {
      stop();
      const ctx = audio();
      const buffer = await ctx.decodeAudioData(clip.slice(0));
      await new Promise<void>((resolve) => {
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(ctx.destination);
        const entry = {
          source,
          done: () => resolve(),
        };
        source.onended = () => {
          if (current === entry) current = null;
          resolve();
        };
        current = entry;
        source.start();
      });
    },
    stop,
  };
}
