// Keeps the T3 controller rules the loop must respect: no overlapping starts,
// async preparing, a failed start that leaks the mic if cancelled inside its
// error callback (controller.ts:455-480), the stored-recording replay (:375-381),
// and optionally publishActivity's dropped repeat levels (voiceInputSession.ts:305).

import type { Ports, RecorderPort, RecorderSink } from "../driver.ts";
import type { Decision, VoiceProfile } from "../types.ts";

export async function flush(rounds = 20) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

class FakeClock {
  t = 0;
  private timers = new Map<
    number,
    { fn: () => void; every: number; next: number; once: boolean }
  >();
  private nextId = 1;
  now = () => this.t;
  setInterval = (fn: () => void, every: number) => {
    const id = this.nextId++;
    this.timers.set(id, { fn, every, next: this.t + every, once: false });
    return id;
  };
  clearInterval = (handle: unknown) => {
    this.timers.delete(handle as number);
  };
  /** One-shot timer for the fake's own use; not counted as a driver ticker. */
  after(ms: number, fn: () => void) {
    const id = this.nextId++;
    this.timers.set(id, { fn, every: ms, next: this.t + ms, once: true });
  }
  advance(ms: number) {
    const end = this.t + ms;
    for (;;) {
      let due: { id: number; next: number } | null = null;
      for (const [id, timer] of this.timers)
        if (timer.next <= end && (!due || timer.next < due.next)) due = { id, next: timer.next };
      if (!due) break;
      this.t = due.next;
      const timer = this.timers.get(due.id)!;
      if (timer.once) this.timers.delete(due.id);
      else timer.next += timer.every;
      timer.fn();
    }
    this.t = end;
  }
  /** Repeating timers: the driver's ticker. */
  get activeTimers() {
    return [...this.timers.values()].filter((t) => !t.once).length;
  }
}

type Mic = "idle" | "preparing" | "recording" | "transcribing" | "discarding" | "leaked";

class FakeRecorder implements RecorderPort {
  mic: Mic = "idle";
  sink: RecorderSink | null = null;
  starts: { owner: string; profile: VoiceProfile; newSession: boolean; preRoll?: boolean }[] = [];
  violations: string[] = [];
  /** What the next stop() transcribes. Empty = no speech. */
  nextTranscript = "";
  /** How long start() prepares before recording. */
  prepareMs = 0;
  /** The next start fails after preparing. */
  failNextStart = false;
  /** A failed transcription kept for retry, per owner. */
  storedRetry = new Map<string, string>();
  /** Drop repeated identical levels, like T3's publishActivity. */
  dedupeLevels = false;
  private lastLevel: number | null = null;
  private inErrorCallback = false;
  private cancelledInCallback = false;
  /** Bumped by every start and cancel: an aborted operation does nothing more. */
  private op = 0;
  private waiters: (() => void)[] = [];
  private world: FakeWorld;

  constructor(world: FakeWorld) {
    this.world = world;
  }

  start(
    request: { owner: string; profile: VoiceProfile; newSession: boolean; preRoll?: boolean },
    sink: RecorderSink,
  ) {
    if (this.world.audible() > 0) this.violations.push("recording while a clip plays");
    if (this.mic !== "idle") {
      this.violations.push(`start while ${this.mic}`);
      sink.phase("error", "already-recording");
      return;
    }
    const op = ++this.op;
    this.sink = sink;
    this.starts.push(request);
    this.lastLevel = null;
    const replay = this.storedRetry.get(request.owner);
    if (replay !== undefined) {
      // T3 transcribes the stored recording again instead of recording.
      this.storedRetry.delete(request.owner);
      this.mic = "transcribing";
      void this.finish(op, sink, replay);
      return;
    }
    this.mic = "preparing";
    sink.phase("preparing");
    const open = () => {
      if (op !== this.op || this.mic !== "preparing") return;
      if (this.failNextStart) {
        this.failNextStart = false;
        // setError notifies synchronously; the finally runs afterwards.
        this.inErrorCallback = true;
        this.cancelledInCallback = false;
        sink.phase("error", "start-failed");
        this.inErrorCallback = false;
        if (this.cancelledInCallback) {
          this.mic = "leaked";
          this.violations.push("cancel inside the error callback skipped the mic release");
        } else {
          this.release(op);
        }
        return;
      }
      this.mic = "recording";
      sink.phase("recording");
    };
    if (this.prepareMs > 0) this.world.clock.after(this.prepareMs, open);
    else queueMicrotask(open);
  }

  stop() {
    if (this.mic !== "recording" || !this.sink) return;
    this.mic = "transcribing";
    const raw = this.nextTranscript;
    this.nextTranscript = "";
    void this.finish(this.op, this.sink, raw);
  }

  private async finish(op: number, sink: RecorderSink, raw: string) {
    await flush(2);
    if (op !== this.op) return;
    sink.phase("transcribing");
    const decision = sink.routeTranscript(raw);
    if (raw.trim() === "") {
      sink.phase("error", "no-speech");
      this.release(op);
      return;
    }
    if (decision !== "consumed") {
      const text = decision === "message" ? raw : decision.message;
      sink.phase("post-processing");
      await flush(2);
      if (op !== this.op) return;
      const draft = this.world.draftOf(this.world.owner);
      const piece = draft.length > 0 ? ` ${text}` : text;
      this.world.setDraft(this.world.owner, draft + piece);
      sink.committed(draft.length, piece);
    }
    sink.phase("idle");
    this.release(op);
  }

  cancel() {
    if (this.inErrorCallback) {
      // T3's cancel() in the error phase goes straight to idle.
      this.cancelledInCallback = true;
      return;
    }
    if (this.mic === "idle" || this.mic === "discarding" || this.mic === "leaked") return;
    const op = ++this.op;
    this.mic = "discarding";
    this.sink = null;
    // discardRecording is started but not awaited.
    void flush(3).then(() => this.release(op));
  }

  /**
   * Something other than the loop ends the recording: a question closing, dictation disabled,
   * Esc or the indicator. T3's cancel publishes idle at once and releases the mic later.
   */
  endFromOutside() {
    const sink = this.sink;
    if (this.mic === "idle" || this.mic === "discarding" || !sink) return;
    const op = ++this.op;
    this.mic = "discarding";
    this.sink = null;
    sink.phase("idle");
    void flush(3).then(() => this.release(op));
  }

  released(): Promise<void> {
    if (this.mic === "idle") return Promise.resolve();
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  /** Feed a level the way the adapter would (optionally de-duplicated). */
  level(v: number) {
    if (this.mic !== "recording" || !this.sink) return;
    if (this.dedupeLevels && this.lastLevel === v) return;
    this.lastLevel = v;
    this.sink.level(v);
  }

  private release(op: number) {
    if (op !== this.op) return;
    this.mic = "idle";
    this.sink = null;
    const waiters = this.waiters;
    this.waiters = [];
    for (const resolve of waiters) resolve();
  }
}

export class FakeWorld {
  clock = new FakeClock();
  recorder = new FakeRecorder(this);
  /** The thread on screen; drafts are per thread. */
  owner = "thread-1";
  drafts = new Map<string, string>();
  sent: { owner: string; text: string }[] = [];
  frozen = false;
  toasts: string[] = [];
  answers: { requestId: string; decision: Decision }[] = [];
  selections: { questionId: string; value: string }[] = [];
  advanced: string[] = [];
  spoken: { text: string; providerId: string }[] = [];
  earcons: string[] = [];
  consentAsked: string[] = [];
  /** Pending clips; tests end them with endClip(). A stopped clip may report late. */
  clips: { text: string; stopped: boolean; resolve: () => void; reject: () => void }[] = [];
  speechFails = false;
  speechThrows = false;
  /** Revision 6: the barge meter's level callback while armed. */
  meter: ((v: number) => void) | null = null;
  meterHeld = 0;
  maxOverlapRecording = 0;

  get draft() {
    return this.draftOf(this.owner);
  }
  set draft(text: string) {
    this.setDraft(this.owner, text);
  }
  draftOf(owner: string) {
    return this.drafts.get(owner) ?? "";
  }
  setDraft(owner: string, text: string) {
    this.drafts.set(owner, text);
  }
  sentTexts() {
    return this.sent.map((s) => s.text);
  }

  /** Clips still coming out of the speakers. */
  audible() {
    return this.clips.filter((clip) => !clip.stopped).length;
  }

  ports(): Ports {
    return {
      recorder: this.recorder,
      composer: {
        submit: async () => {
          this.sent.push({ owner: this.owner, text: this.draft });
          this.draft = "";
        },
        removeSpan: (start, text) => {
          this.draft = this.draft.slice(0, start) + this.draft.slice(start + text.length);
        },
        setFrozen: (frozen) => {
          this.frozen = frozen;
        },
      },
      requests: {
        respondApproval: (requestId, decision) => this.answers.push({ requestId, decision }),
        selectOption: (questionId, value) => this.selections.push({ questionId, value }),
        advance: (questionId) => this.advanced.push(questionId),
      },
      speech: {
        speak: (text, tts) => {
          this.spoken.push({ text, providerId: tts.providerId });
          if (this.speechThrows) throw new Error("no audio context");
          if (this.speechFails) return Promise.reject(new Error("Kokoro down"));
          if (this.recorder.mic === "recording" || this.recorder.mic === "preparing")
            this.maxOverlapRecording += 1;
          return new Promise<void>((resolve, reject) => {
            const clip = {
              text,
              stopped: false,
              resolve: () => {
                this.clips = this.clips.filter((c) => c !== clip);
                resolve();
              },
              reject: () => {
                this.clips = this.clips.filter((c) => c !== clip);
                reject(new Error("failed"));
              },
            };
            this.clips.push(clip);
          });
        },
        // Stopping silences clips at once; their promises may settle later.
        stop: () => {
          for (const clip of this.clips) clip.stopped = true;
        },
        unlock: () => {},
        earcon: (kind) => this.earcons.push(kind),
      },
      ui: {
        toast: (message) => this.toasts.push(message),
        requestConsent: (profile) => this.consentAsked.push(profile.id),
      },
      clock: this.clock,
      bargeMeter: {
        arm: (onLevel) => {
          if (this.recorder.mic !== "idle")
            this.recorder.violations.push("meter armed while recording");
          this.meter = onLevel;
        },
        disarm: () => {
          this.meter = null;
        },
        hold: () => {
          this.meterHeld += 1;
        },
      },
    };
  }

  /** Revision 6: feed the barge meter every 50 ms while it is armed. */
  async meterLevels(v: number, ms: number) {
    for (let t = 0; t < ms; t += 50) {
      this.clock.advance(50);
      this.meter?.(v);
      await flush(4);
    }
  }

  /** Feed mic levels every 50 ms. */
  async levels(v: number, ms: number) {
    for (let t = 0; t < ms; t += 50) {
      this.clock.advance(50);
      this.recorder.level(v);
      await flush(4);
    }
  }

  async quiet(ms: number) {
    await this.levels(0.01, ms);
  }

  /** Say something: speech for `ms`, then quiet until the endpointer ends it. */
  async say(text: string, ms = 600) {
    this.recorder.nextTranscript = text;
    await this.levels(0.3, ms);
    await this.quiet(900);
    await flush();
  }

  /** End the oldest clip still playing. */
  async endClip() {
    this.clips.find((clip) => !clip.stopped)?.resolve();
    await flush();
  }
}
