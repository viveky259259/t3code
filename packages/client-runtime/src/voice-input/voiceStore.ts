import {
  voiceInputBlocksSubmission,
  type VoiceInputErrorCode,
  type VoiceInputPhase,
  type VoiceInputState,
} from "./controller.ts";

/** What a recording source (one session per destination) reports for the draft it records into. */
export type VoiceRecordingReport = {
  readonly ownerKey: string;
  readonly phase: VoiceInputPhase;
  readonly error: string | null;
  readonly errorCode: VoiceInputErrorCode | null;
  readonly errorAction: VoiceInputState["errorAction"];
  /** Wall-clock start while recording, so every view shows the same elapsed time. */
  readonly startedAt: number | null;
  readonly label: string | null;
};

export type VoiceRecording = VoiceRecordingReport & {
  /** The owner's editor is checking the destination before it starts recording. */
  readonly waiting: boolean;
};

export type VoiceStoreSnapshot = {
  readonly recordings: ReadonlyMap<string, VoiceRecording>;
};

export type VoiceStore = {
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => VoiceStoreSnapshot;
  /** Replaces everything `source` reported; null or an idle phase removes its recording. */
  readonly report: (source: object, recording: VoiceRecordingReport | null) => void;
  /** Shows `ownerKey` as starting until the returned release runs. */
  readonly markWaiting: (ownerKey: string, label: string | null) => () => void;
};

export type VoiceOwnerState = {
  readonly phase: VoiceInputPhase;
  /** A recording, or its unanswered error, belongs to this owner. */
  readonly owns: boolean;
  readonly waiting: boolean;
  /** Another owner holds the one microphone, or is about to. */
  readonly busyElsewhere: boolean;
  readonly canStart: boolean;
  readonly startedAt: number | null;
  readonly error: string | null;
  readonly errorCode: VoiceInputErrorCode | null;
  readonly errorAction: VoiceInputState["errorAction"];
  readonly label: string | null;
};

const recordingBlocks = ({ phase }: VoiceRecording) =>
  voiceInputBlocksSubmission({ phase, error: null, errorAction: null });

function sameReport(a: VoiceRecordingReport, b: VoiceRecordingReport): boolean {
  return (
    a.ownerKey === b.ownerKey &&
    a.phase === b.phase &&
    a.error === b.error &&
    a.errorCode === b.errorCode &&
    a.errorAction === b.errorAction &&
    a.startedAt === b.startedAt &&
    a.label === b.label
  );
}

export function createVoiceStore(): VoiceStore {
  const reports = new Map<object, VoiceRecordingReport>();
  const waits = new Map<symbol, { readonly ownerKey: string; readonly label: string | null }>();
  const listeners = new Set<() => void>();
  let snapshot: VoiceStoreSnapshot = { recordings: new Map() };

  const publish = () => {
    const recordings = new Map<string, VoiceRecording>();
    for (const report of reports.values())
      recordings.set(report.ownerKey, { ...report, waiting: false });
    for (const { ownerKey, label } of waits.values()) {
      const current = recordings.get(ownerKey);
      recordings.set(
        ownerKey,
        current
          ? { ...current, waiting: true }
          : {
              ownerKey,
              phase: "idle",
              error: null,
              errorCode: null,
              errorAction: null,
              startedAt: null,
              label,
              waiting: true,
            },
      );
    }
    snapshot = { recordings };
    for (const listener of listeners) listener();
  };

  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    report: (source, recording) => {
      const previous = reports.get(source);
      const next = recording && recording.phase !== "idle" ? recording : null;
      if (previous === undefined ? next === null : next !== null && sameReport(previous, next))
        return;
      if (next) reports.set(source, next);
      else reports.delete(source);
      publish();
    },
    markWaiting: (ownerKey, label) => {
      const token = Symbol(ownerKey);
      waits.set(token, { ownerKey, label });
      publish();
      return () => {
        if (waits.delete(token)) publish();
      };
    },
  };
}

/** The owner that holds the microphone, or is about to; a real recording wins over a wait. */
export function blockingOwner(snapshot: VoiceStoreSnapshot): string | null {
  let waiting: string | null = null;
  for (const recording of snapshot.recordings.values()) {
    if (recordingBlocks(recording)) return recording.ownerKey;
    if (recording.waiting) waiting ??= recording.ownerKey;
  }
  return waiting;
}

export function ownerState(snapshot: VoiceStoreSnapshot, ownerKey: string | null): VoiceOwnerState {
  const recording = ownerKey === null ? undefined : snapshot.recordings.get(ownerKey);
  const waiting = recording?.waiting ?? false;
  const phase = waiting ? "preparing" : (recording?.phase ?? "idle");
  let busyElsewhere = false;
  for (const other of snapshot.recordings.values())
    if (other.ownerKey !== ownerKey && (other.waiting || recordingBlocks(other)))
      busyElsewhere = true;
  return {
    phase,
    owns: recording !== undefined && recording.phase !== "idle",
    waiting,
    busyElsewhere,
    canStart: !busyElsewhere && (phase === "idle" || phase === "error"),
    startedAt: phase === "recording" ? (recording?.startedAt ?? null) : null,
    error: waiting ? null : (recording?.error ?? null),
    errorCode: waiting ? null : (recording?.errorCode ?? null),
    errorAction: waiting ? null : (recording?.errorAction ?? null),
    label: recording?.label ?? null,
  };
}

// One store per window: a module evaluated again by hot reload must find the recordings it left.
const STORE_KEY = Symbol.for("@t3tools/client-runtime/voice-store");
const storeHost = globalThis as typeof globalThis & { [STORE_KEY]?: VoiceStore };

export const voiceStore: VoiceStore = (storeHost[STORE_KEY] ??= createVoiceStore());
