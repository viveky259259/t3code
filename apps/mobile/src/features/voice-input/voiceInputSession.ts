import {
  VOICE_RECORDING_LIMIT_SECONDS,
  VoiceInputController,
  voiceInputBlocksSubmission,
  voiceStore,
  type VoiceDraftSnapshot,
  type VoiceInputControllerDependencies,
  type VoiceInputPhase,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";

import { m } from "../../i18n/messages";
import { normalizeVoiceInputDecibels, VOICE_WAVEFORM_SAMPLE_COUNT } from "./voiceInputMetering";

const VOICE_METERING_INTERVAL_MS = 80;
const SILENT_LEVELS: ReadonlyArray<number> = Array<number>(VOICE_WAVEFORM_SAMPLE_COUNT).fill(0);

export type VoiceInputTarget = {
  readonly ownerKey: string;
  readonly label?: string;
  readonly readDraft: () => VoiceDraftSnapshot | null;
  readonly commitDraft: VoiceInputControllerDependencies["commitDraft"];
};

/** Presentation only; who owns the recording and its phase are read from `voiceStore`. */
export type VoiceInputSnapshot = {
  readonly elapsedSeconds: number;
  readonly focusedOwners: ReadonlySet<string>;
};

export type VoiceRecordingSample = {
  readonly durationMillis: number;
  readonly metering: number | undefined;
};

export type VoiceInputSessionDependencies = Omit<
  VoiceInputControllerDependencies,
  "readDraft" | "commitDraft" | "onStateChange"
> & {
  /** Reads the live recorder, or null when it is not capturing. */
  readonly sampleRecording: () => VoiceRecordingSample | null;
  /** Levels change every metering tick, so they bypass React state. */
  readonly publishAudioLevels: (levels: ReadonlyArray<number>) => void;
  /** Holds the screen awake while recording; returns the release. */
  readonly keepAwake: () => () => void;
};

export function createVoiceInputTarget(
  ownerKey: string,
  readText: () => string | null,
  commitDraft: VoiceInputTarget["commitDraft"],
  selection: VoiceDraftSnapshot["selection"],
): VoiceInputTarget {
  return {
    ownerKey,
    readDraft: () => {
      const text = readText();
      return text === null ? null : { ownerKey, text, selection };
    },
    commitDraft,
  };
}

/**
 * The app's single voice input: it owns the controller and the recording-only side effects
 * (keep-awake, metering), and reports the recording to `voiceStore` under its draft's owner.
 */
export class VoiceInputSession {
  readonly controller: VoiceInputController;
  private readonly dependencies: VoiceInputSessionDependencies;
  private target: VoiceInputTarget | null = null;
  private startText: string | null = null;
  private snapshot: VoiceInputSnapshot = { elapsedSeconds: 0, focusedOwners: new Set() };
  private phase: VoiceInputPhase = "idle";
  private recordingStartedAt: number | null = null;
  private disposed = false;
  private readonly listeners = new Set<() => void>();
  private audioLevels = SILENT_LEVELS;
  private releaseKeepAwake: (() => void) | null = null;
  private meteringInterval: ReturnType<typeof setInterval> | null = null;

  constructor(dependencies: VoiceInputSessionDependencies) {
    this.dependencies = dependencies;
    this.controller = new VoiceInputController({
      resolve: m,
      ...dependencies,
      onStateChange: (state) => this.handleStateChange(state),
      // The target's selection is fixed at start, so a draft changed since refuses the transcript.
      readDraft: () => {
        const draft = this.target?.readDraft() ?? null;
        return draft?.text === this.startText ? draft : null;
      },
      // Only an explicit false means the draft refused the text; void is a normal commit.
      commitDraft: (text, selection) =>
        this.target ? this.target.commitDraft(text, selection) : false,
    });
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): VoiceInputSnapshot => this.snapshot;

  setOwnerFocused(ownerKey: string, focused: boolean): void {
    if (this.snapshot.focusedOwners.has(ownerKey) === focused) return;
    const focusedOwners = new Set(this.snapshot.focusedOwners);
    if (focused) focusedOwners.add(ownerKey);
    else focusedOwners.delete(ownerKey);
    this.publish({ ...this.snapshot, focusedOwners });
  }

  /** Each of these acts only while `ownerKey`'s draft holds the recording. */
  stop(ownerKey: string | null): Promise<void> {
    return this.owns(ownerKey) ? this.controller.stop() : Promise.resolve();
  }

  cancel(ownerKey: string | null): void {
    if (this.owns(ownerKey)) this.controller.cancel();
  }

  retry(ownerKey: string | null): Promise<void> {
    const target = this.target;
    if (!target || !this.owns(ownerKey) || this.controller.currentState.phase !== "error")
      return Promise.resolve();
    return this.start(target);
  }

  start(target: VoiceInputTarget): Promise<void> {
    if (this.disposed || voiceInputBlocksSubmission(this.controller.currentState))
      return Promise.resolve();
    this.target = target;
    this.startText = target.readDraft()?.text ?? null;
    return this.controller.start();
  }

  dispose(): void {
    this.controller.dispose();
    this.disposed = true;
    this.stopRecordingActivity();
    this.target = null;
    this.startText = null;
    voiceStore.report(this, null);
    this.listeners.clear();
  }

  private owns(ownerKey: string | null): boolean {
    return ownerKey !== null && this.target?.ownerKey === ownerKey;
  }

  private handleStateChange(state: VoiceInputState): void {
    if (this.disposed) return;
    const previousPhase = this.phase;
    this.phase = state.phase;
    let elapsedSeconds = this.snapshot.elapsedSeconds;
    if (state.phase !== previousPhase) {
      if (previousPhase === "recording") this.stopRecordingActivity();
      if (capturesAudio(state.phase)) {
        if (this.audioLevels.some((level) => level !== 0)) this.setAudioLevels(SILENT_LEVELS);
        elapsedSeconds = 0;
      }
    }
    this.recordingStartedAt =
      state.phase === "recording" ? (this.recordingStartedAt ?? Date.now()) : null;
    if (elapsedSeconds !== this.snapshot.elapsedSeconds)
      this.publish({ ...this.snapshot, elapsedSeconds });
    this.report(state);
    // An error keeps its draft for Retry; once idle, no editor closure outlives the recording.
    if (state.phase === "idle") {
      this.target = null;
      this.startText = null;
    }
    if (state.phase === "recording" && previousPhase !== "recording") {
      this.startRecordingActivity();
    }
  }

  private report(state: VoiceInputState): void {
    const target = this.target;
    voiceStore.report(
      this,
      target && {
        ownerKey: target.ownerKey,
        phase: state.phase,
        error: state.error,
        errorCode: state.errorCode ?? null,
        errorAction: state.errorAction,
        startedAt: this.recordingStartedAt,
        label: target.label ?? null,
      },
    );
  }

  private startRecordingActivity(): void {
    this.releaseKeepAwake = this.dependencies.keepAwake();
    this.sampleRecording();
    this.meteringInterval = setInterval(() => this.sampleRecording(), VOICE_METERING_INTERVAL_MS);
  }

  private stopRecordingActivity(): void {
    if (this.meteringInterval !== null) clearInterval(this.meteringInterval);
    this.meteringInterval = null;
    this.releaseKeepAwake?.();
    this.releaseKeepAwake = null;
  }

  private sampleRecording(): void {
    if (this.controller.currentState.phase !== "recording") return;
    const sample = this.dependencies.sampleRecording();
    if (!sample) return;

    const level = normalizeVoiceInputDecibels(sample.metering);
    if (level !== 0 || this.audioLevels.some((sample) => sample !== 0)) {
      this.setAudioLevels([...this.audioLevels.slice(1), level]);
    }

    const elapsedSeconds = Math.min(
      VOICE_RECORDING_LIMIT_SECONDS,
      Math.max(0, Math.floor(sample.durationMillis / 1_000)),
    );
    if (elapsedSeconds !== this.snapshot.elapsedSeconds) {
      this.publish({ ...this.snapshot, elapsedSeconds });
    }
  }

  private setAudioLevels(levels: ReadonlyArray<number>): void {
    this.audioLevels = levels;
    this.dependencies.publishAudioLevels(levels);
  }

  private publish(snapshot: VoiceInputSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}

function capturesAudio(phase: VoiceInputPhase): boolean {
  return phase === "preparing" || phase === "recording";
}
