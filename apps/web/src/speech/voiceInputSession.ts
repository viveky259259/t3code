import {
  postProcessEnvironmentTranscript,
  VoiceInputController,
  voiceInputBlocksSubmission,
  voiceStore,
  type VoiceDraftSnapshot,
  type VoiceInputControllerDependencies,
  type VoiceInputErrorCode,
  type VoiceInputState,
} from "@t3tools/client-runtime/voice-input";
import type { PreparedConnection } from "@t3tools/client-runtime/connection";
import type {
  CloudSpeechModelId,
  CloudSpeechProvider,
  ClientSettings,
  EnvironmentId,
  EnvironmentSpeechStatus,
  SpeechCustomWords,
  SpeechPostProcessingOptions,
  SpeechStreamText,
  SpeechTranscriptionOptions,
} from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS, EnvironmentInternalError } from "@t3tools/contracts";
import { resolveSpeechVocabulary } from "@t3tools/shared/speech";
import * as Schema from "effect/Schema";
import { useEffect, useRef, useSyncExternalStore } from "react";

import { toastManager } from "../components/ui/toast";
import { chooseRecordingMicrophone } from "./browserMicrophones";
import {
  createAppleSpeechVoiceInputPlatform,
  createBrowserVoiceInputPlatform,
} from "./browserVoiceInput";
import { runEnvironmentSpeech } from "./runEnvironmentSpeech";
import { bindAudioGrant, readCleanupGrant } from "./voiceConsent";
import { msg } from "gt-react";
import { m } from "../i18n/messages";

const isEnvironmentInternalError = Schema.is(EnvironmentInternalError);

export const IDLE_VOICE_STATE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

type DraftInput = {
  readonly text: string;
  readonly selection: { readonly start: number; readonly end: number };
};

/** What a recording needs from its editor, read once when it starts. */
export type VoiceRecordingContext = {
  readonly environmentId: EnvironmentId;
  readonly projectName: string | null;
  readonly projectWords: SpeechCustomWords;
  readonly clientSettings: ClientSettings;
  readonly cleanup: boolean;
  readonly cleanupPrepared: PreparedConnection | null;
};

export type VoiceInputTarget = {
  readonly ownerKey: string;
  /** Names the draft in the indicator shown while its editor is off screen. */
  readonly label: string | null;
  /** A target that can outlive its editor (a thread draft) keeps recording when the owner changes. */
  readonly persistent: boolean;
  readonly open: (() => void) | null;
  readonly readDraft: () => DraftInput | null;
  readonly commitDraft: (text: string, selection: DraftInput["selection"]) => boolean | void;
  readonly readContext: () => VoiceRecordingContext;
  /** Hands-free mode: raw readings and the routing step, for this target only. */
  readonly handsFree?: VoiceInputHandsFreeHooks;
};

export type VoiceInputHandsFreeHooks = {
  /** `{ message }` commits that text instead (command mode strips "tell it"). */
  readonly routeTranscript: (
    transcript: string,
  ) => "consumed" | "message" | { readonly message: string };
  readonly onCommitted: (inserted: { readonly start: number; readonly text: string }) => void;
  readonly onLevel: (level: number) => void;
  readonly onText: (text: string) => void;
  readonly onDurationLimit: () => void;
};

export type VoiceInputSessionSnapshot = {
  readonly state: VoiceInputState;
  readonly target: VoiceInputTarget | null;
  /** Wall-clock start of the current recording, so every view shows the same elapsed time. */
  readonly recordingStartedAt: number | null;
};

export type VoiceInputSessionActivity = {
  readonly level: number;
  readonly preview: SpeechStreamText | null;
};

type SessionKey = {
  /** Null is Apple Speech, which transcribes on this Mac without an environment. */
  readonly prepared: PreparedConnection | null;
  readonly grantId: string;
  readonly cloudProvider: CloudSpeechProvider | undefined;
  readonly cloudModel: CloudSpeechModelId | undefined;
};

const SILENT_ACTIVITY: VoiceInputSessionActivity = { level: 0, preview: null };

function cleanupContext({ text, selection }: DraftInput): DraftInput {
  const limit = 1_024;
  const start = Math.max(0, Math.min(selection.start, text.length));
  const end = Math.max(start, Math.min(selection.end, text.length));
  const before = text.slice(Math.max(0, start - limit), start);
  const selected = text.slice(start, Math.min(end, start + limit));
  return {
    text: before + selected + text.slice(end, end + limit),
    selection: { start: before.length, end: before.length + selected.length },
  };
}

/**
 * The browser has one microphone, so every editor shares one dictation per destination. The
 * recording belongs to the target that started it, not to whichever editor is mounted now.
 */
export class VoiceInputSession {
  readonly key: SessionKey;
  private readonly controller: VoiceInputController;
  private target: VoiceInputTarget | null = null;
  private pendingSubmission: {
    readonly ownerKey: string;
    readonly submit: (text: string) => void;
    text?: string;
  } | null = null;
  private snapshot: VoiceInputSessionSnapshot = {
    state: IDLE_VOICE_STATE,
    target: null,
    recordingStartedAt: null,
  };
  private activity = SILENT_ACTIVITY;
  private readonly listeners = new Set<() => void>();
  private readonly activityListeners = new Set<() => void>();
  private disposed = false;
  private readonly hasAudioConsent: () => boolean;
  /** Set while a recording finishes with no editor or indicator holding the session. */
  private detachedSettled: ((state: VoiceInputState) => void) | null = null;
  private onSpeechStatus: ((status: EnvironmentSpeechStatus) => void) | undefined;

  constructor(key: SessionKey) {
    this.key = key;
    const hasAudioConsent = bindAudioGrant(key.grantId);
    this.hasAudioConsent = hasAudioConsent;
    let recordingPreferences:
      | {
          readonly cleanup: SpeechPostProcessingOptions | null;
          readonly cleanupGrant: string | null;
          readonly cleanupPrepared: PreparedConnection | null;
        }
      | undefined;
    const platformInput = {
      hasAudioConsent,
      getStatusListener: () => this.onSpeechStatus,
      getStreamingEnabled: () =>
        this.target?.readContext().clientSettings.speechStreaming ??
        DEFAULT_CLIENT_SETTINGS.speechStreaming,
      getTranscriptionOptions: (): SpeechTranscriptionOptions => {
        const context = this.target?.readContext();
        if (!context) throw new Error(m(msg("Voice input has no draft to record into.")));
        const settings = context.clientSettings;
        const cleanupGrant = context.cleanup ? readCleanupGrant() : null;
        const cleanupEnabled = cleanupGrant !== null;
        const cue = cleanupEnabled && context.cleanupPrepared ? settings.speechCorrectionWord : "";
        const { speechCustomWords, speechHints } = resolveSpeechVocabulary({
          personal: settings.speechCustomWords,
          project: context.projectWords,
          hints: [cue, context.projectName ?? ""],
        });
        recordingPreferences = {
          cleanupGrant,
          cleanupPrepared: context.cleanupPrepared,
          cleanup: cleanupEnabled
            ? {
                speechCustomWords,
                speechPostProcessingPrompt: settings.speechPostProcessingPrompt,
                ...(cue.trim() ? { speechCorrectionWord: cue } : {}),
              }
            : null,
        };
        return {
          speechLanguage: settings.speechLanguage,
          speechTranslateToEnglish: settings.speechTranslateToEnglish,
          speechCustomWords,
          ...(speechHints.length > 0 ? { speechHints } : {}),
          speechRemoveFillerWords: settings.speechRemoveFillerWords,
          ...(cue.trim() ? { speechCorrectionWord: cue } : {}),
          speechSilenceFiltering: settings.speechSilenceFiltering,
        };
      },
      getMicrophoneId: chooseRecordingMicrophone,
      onLevel: (level: number) => {
        this.target?.handsFree?.onLevel(level);
        this.publishActivity({ ...this.activity, level });
      },
      onDurationLimit: () => {
        const handsFree = this.target?.handsFree;
        if (handsFree) handsFree.onDurationLimit();
        else void this.controller.stop();
      },
      onError: (message: string, code?: VoiceInputErrorCode) => {
        if (!this.disposed) void this.controller.interruptRecording(message, null, code);
      },
    };
    const platform = key.prepared
      ? createBrowserVoiceInputPlatform({
          ...platformInput,
          prepared: key.prepared,
          cloudProvider: key.cloudProvider,
          cloudModel: key.cloudModel,
          onText: (preview) => {
            if (this.disposed) return;
            if (preview) this.target?.handsFree?.onText(`${preview.committed}${preview.tentative}`);
            this.publishActivity({ ...this.activity, preview });
          },
        })
      : createAppleSpeechVoiceInputPlatform(platformInput);
    const postProcess: NonNullable<VoiceInputControllerDependencies["postProcess"]> = (
      transcript,
      options,
    ) => {
      const preferences = recordingPreferences;
      if (
        !preferences?.cleanup ||
        !hasAudioConsent() ||
        preferences.cleanupGrant !== readCleanupGrant() ||
        this.target?.ownerKey !== options.draft.ownerKey
      )
        return null;
      if (!preferences.cleanupPrepared)
        return Promise.reject(
          new Error(m(msg("The draft's environment is unavailable for transcript cleanup."))),
        );
      return runEnvironmentSpeech(
        postProcessEnvironmentTranscript(
          preferences.cleanupPrepared,
          transcript,
          cleanupContext(options.draft),
          preferences.cleanup,
          () => hasAudioConsent() && preferences.cleanupGrant === readCleanupGrant(),
        ),
        options,
      ).then((result) => result.text);
    };
    this.controller = new VoiceInputController({
      resolve: m,
      retryFailedRecording: true,
      recorder: platform.recorder,
      getTranscriber: () => platform.transcriber,
      requestPermission: async () => ({ granted: true, canAskAgain: true }),
      configureRecording: async () => undefined,
      releaseRecording: async () => platform.cancelRecording(),
      deleteRecording: platform.deleteRecording,
      microphonePurpose: () => (this.target?.handsFree ? "hands-free" : "dictation"),
      postProcess,
      onPostProcessingError: (error) => {
        const added = m(msg("The original transcript was added."));
        const detail = isEnvironmentInternalError(error) ? error.detail : undefined;
        toastManager.add({
          type: "warning",
          title: m(msg("Transcript cleanup failed")),
          description: detail ? `${detail} ${added}` : added,
        });
      },
      readDraft: (): VoiceDraftSnapshot | null => {
        const target = this.target;
        const draft = target?.readDraft();
        return target && draft ? { ownerKey: target.ownerKey, ...draft } : null;
      },
      routeTranscript: (transcript, draft) => {
        const target = this.target;
        if (target?.ownerKey !== draft.ownerKey || !target.handsFree) return "message";
        return target.handsFree.routeTranscript(transcript);
      },
      // Only an explicit false means the editor refused the text; void is a normal commit.
      commitDraft: (text, selection) => {
        const target = this.target;
        if (!target) return false;
        const committed = target.commitDraft(text, selection);
        if (committed !== false && this.pendingSubmission?.ownerKey === target.ownerKey)
          this.pendingSubmission.text = text;
        return committed;
      },
      onCommitted: (inserted) => this.target?.handsFree?.onCommitted(inserted),
      onStateChange: (state) => {
        if (this.disposed) return;
        const recordingStartedAt =
          state.phase !== "recording" ? null : (this.snapshot.recordingStartedAt ?? Date.now());
        this.publish({ ...this.snapshot, state, recordingStartedAt });
        // Observers see the idle state with its owner first; then no editor closure outlives it.
        if (state.phase === "idle" && this.target) {
          this.target = null;
          this.publish({ ...this.snapshot, target: null });
        }
        this.report();
        if (state.phase !== "recording" && state.phase !== "transcribing")
          this.publishActivity(SILENT_ACTIVITY);
        if (state.phase === "error") this.pendingSubmission = null;
        if (state.phase === "idle" && this.pendingSubmission !== null) {
          const pending = this.pendingSubmission;
          this.pendingSubmission = null;
          if (pending.text !== undefined) pending.submit(pending.text);
        }
        if (this.detachedSettled && (state.phase === "idle" || state.phase === "error")) {
          const settled = this.detachedSettled;
          this.detachedSettled = null;
          settled(state);
        }
      },
    });
  }

  get state(): VoiceInputState {
    return this.controller.currentState;
  }

  get ownerKey(): string | null {
    return this.target?.ownerKey ?? null;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): VoiceInputSessionSnapshot => this.snapshot;

  readonly subscribeActivity = (listener: () => void): (() => void) => {
    this.activityListeners.add(listener);
    return () => this.activityListeners.delete(listener);
  };

  readonly getActivity = (): VoiceInputSessionActivity => this.activity;

  /** Resolves once the current recording has released the microphone. */
  released(): Promise<void> {
    return this.controller.released();
  }

  /** Starts recording into `target`, or does nothing while another draft holds the microphone. */
  start(
    target: VoiceInputTarget,
    onSpeechStatus?: (status: EnvironmentSpeechStatus) => void,
  ): Promise<void> {
    if (this.disposed) return Promise.resolve();
    const busyElsewhere =
      voiceInputBlocksSubmission(this.controller.currentState) &&
      this.target?.ownerKey !== target.ownerKey;
    if (busyElsewhere) return Promise.resolve();
    this.pendingSubmission = null;
    this.target = target;
    this.onSpeechStatus = onSpeechStatus;
    this.publishActivity(SILENT_ACTIVITY);
    this.publish({ ...this.snapshot, target });
    return this.controller.start();
  }

  /** A newly mounted editor for the recording's draft replaces the target that started it. */
  adopt(target: VoiceInputTarget): void {
    if (this.disposed || this.target?.ownerKey !== target.ownerKey) return;
    // A hands-free recording keeps routing through the loop after its editor remounts.
    const handsFree = target.handsFree ?? this.target.handsFree;
    this.target = handsFree ? { ...target, handsFree } : target;
    this.publish({ ...this.snapshot, target: this.target });
    this.report();
  }

  /** Queues a submission to run once the active dictation commits its transcript. */
  queueSubmission(ownerKey: string, submit: (text: string) => void): boolean {
    if (
      this.disposed ||
      this.target?.ownerKey !== ownerKey ||
      !voiceInputBlocksSubmission(this.controller.currentState) ||
      this.pendingSubmission !== null
    ) {
      return false;
    }
    this.pendingSubmission = { ownerKey, submit };
    if (this.controller.currentState.phase === "recording") {
      void this.controller.stop();
    }
    return true;
  }

  stop(): Promise<void> {
    return this.controller.stop();
  }

  cancel(): void {
    this.pendingSubmission = null;
    this.controller.cancel();
  }

  skipPostProcessing(): void {
    this.controller.skipPostProcessing();
  }

  /** The editor for `ownerKey` now shows another draft; only a persistent target keeps going. */
  ownerChanged(ownerKey: string): void {
    if (this.target?.ownerKey !== ownerKey || this.target.persistent) return;
    this.pendingSubmission = null;
    this.controller.ownerChanged();
  }

  /**
   * Nothing holds this session any more because its editors and the indicator unmounted. A
   * stored draft's recording finishes into that draft first; `onSettled` runs once it has, with
   * the final state. Returns false when there is nothing to finish, so the session can go now.
   */
  finishDetached(onSettled: (state: VoiceInputState) => void): boolean {
    const target = this.target;
    const phase = this.controller.currentState.phase;
    if (this.disposed || !target?.persistent || !this.hasAudioConsent()) return false;
    if (phase !== "recording" && phase !== "transcribing" && phase !== "post-processing")
      return false;
    // The hands-free loop went with its editor, so the transcript goes into the stored draft.
    if (target.handsFree) {
      const { handsFree: _handsFree, ...draftOnly } = target;
      this.target = draftOnly;
      this.publish({ ...this.snapshot, target: draftOnly });
    }
    this.detachedSettled = onSettled;
    if (phase === "recording") void this.controller.stop();
    return true;
  }

  dispose(): void {
    this.disposed = true;
    this.detachedSettled = null;
    this.pendingSubmission = null;
    this.controller.dispose();
    this.target = null;
    voiceStore.report(this, null);
    this.listeners.clear();
    this.activityListeners.clear();
  }

  private report(): void {
    const { state, target, recordingStartedAt } = this.snapshot;
    voiceStore.report(
      this,
      target && {
        ownerKey: target.ownerKey,
        phase: state.phase,
        error: state.error,
        errorCode: state.errorCode ?? null,
        errorAction: state.errorAction,
        startedAt: recordingStartedAt,
        label: target.label,
      },
    );
  }

  private publish(snapshot: VoiceInputSessionSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }

  private publishActivity(activity: VoiceInputSessionActivity): void {
    if (activity.level === this.activity.level && activity.preview === this.activity.preview)
      return;
    this.activity = activity;
    for (const listener of this.activityListeners) listener();
  }
}

const sessions = new Map<VoiceInputSession, number>();
const registryListeners = new Set<() => void>();

function sameKey(session: VoiceInputSession, key: SessionKey): boolean {
  return (
    session.key.prepared === key.prepared &&
    session.key.grantId === key.grantId &&
    session.key.cloudProvider === key.cloudProvider &&
    session.key.cloudModel === key.cloudModel
  );
}

function findSession(key: SessionKey): VoiceInputSession | null {
  for (const session of sessions.keys()) if (sameKey(session, key)) return session;
  return null;
}

function notifyRegistry(): void {
  for (const listener of registryListeners) listener();
}

function discardSession(session: VoiceInputSession): void {
  sessions.delete(session);
  session.dispose();
  notifyRegistry();
}

/** A recording that finished with nothing holding its session; a returning holder keeps it. */
function settleDetachedSession(session: VoiceInputSession, state: VoiceInputState): void {
  if ((sessions.get(session) ?? 0) > 0) return;
  discardSession(session);
  if (state.phase === "error")
    toastManager.add({
      type: "error",
      title: m(msg("Your recording was not added to its draft")),
      description: state.error ?? undefined,
    });
}

/**
 * Every holder of a destination shares one session; the last release disposes it. When that
 * release comes from unmounting (leaving the chat layout), a stored draft's recording finishes
 * into its draft first. Any other release, such as a new destination or a dropped connection,
 * abandons the recording at once.
 */
function retainVoiceInputSession(key: SessionKey): (unmounting: boolean) => void {
  const session = findSession(key) ?? new VoiceInputSession(key);
  sessions.set(session, (sessions.get(session) ?? 0) + 1);
  notifyRegistry();
  let released = false;
  return (unmounting) => {
    if (released) return;
    released = true;
    const count = Math.max(0, (sessions.get(session) ?? 1) - 1);
    sessions.set(session, count);
    if (count > 0) return;
    const finishing =
      unmounting && session.finishDetached((state) => settleDetachedSession(session, state));
    if (!finishing) discardSession(session);
  };
}

function subscribeRegistry(listener: () => void): () => void {
  registryListeners.add(listener);
  return () => registryListeners.delete(listener);
}

/** Holds the destination's shared session while mounted; null until it is retained. */
export function useRetainedVoiceInputSession(input: {
  readonly prepared: PreparedConnection | null;
  readonly grantId: string | null;
  readonly onDevice?: boolean | undefined;
  readonly cloudProvider?: CloudSpeechProvider | undefined;
  readonly cloudModel?: CloudSpeechModelId | undefined;
}): VoiceInputSession | null {
  const { grantId, cloudProvider, cloudModel } = input;
  const prepared = input.onDevice ? null : input.prepared;
  const ready = (input.onDevice === true || prepared !== null) && grantId !== null;
  const unmountingRef = useRef(false);
  // Declared before the retaining effect, so on unmount this cleanup runs first and the release
  // can tell leaving (finish a stored draft's recording) from a destination change (abandon it).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- marks the unmount the release below reads
  useEffect(() => {
    unmountingRef.current = false;
    return () => {
      unmountingRef.current = true;
    };
  }, []);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- retains the shared recording session for this destination while mounted
  useEffect(() => {
    if (!ready || !grantId || typeof navigator === "undefined") return;
    const release = retainVoiceInputSession({ prepared, grantId, cloudProvider, cloudModel });
    return () => release(unmountingRef.current);
  }, [ready, prepared, grantId, cloudProvider, cloudModel]);
  return useSyncExternalStore(subscribeRegistry, () =>
    ready && grantId ? findSession({ prepared, grantId, cloudProvider, cloudModel }) : null,
  );
}

const IDLE_SNAPSHOT: VoiceInputSessionSnapshot = {
  state: IDLE_VOICE_STATE,
  target: null,
  recordingStartedAt: null,
};
const noSubscription = () => () => {};

export function useVoiceInputSessionSnapshot(
  session: VoiceInputSession | null,
): VoiceInputSessionSnapshot {
  return useSyncExternalStore(
    session?.subscribe ?? noSubscription,
    session ? session.getSnapshot : () => IDLE_SNAPSHOT,
  );
}

/** Activity changes many times a second, so pass the session only while showing its recording. */
export function useVoiceInputSessionActivity(
  session: VoiceInputSession | null,
): VoiceInputSessionActivity {
  return useSyncExternalStore(session?.subscribeActivity ?? noSubscription, () =>
    session ? session.getActivity() : SILENT_ACTIVITY,
  );
}

// Editors register the owner they show, so the indicator appears only while its draft is off screen.
const presentedOwners = new Map<string, number>();
const presentationListeners = new Set<() => void>();

export function presentVoiceOwner(ownerKey: string): () => void {
  presentedOwners.set(ownerKey, (presentedOwners.get(ownerKey) ?? 0) + 1);
  for (const listener of presentationListeners) listener();
  return () => {
    const count = (presentedOwners.get(ownerKey) ?? 1) - 1;
    if (count > 0) presentedOwners.set(ownerKey, count);
    else presentedOwners.delete(ownerKey);
    for (const listener of presentationListeners) listener();
  };
}

function subscribePresentation(listener: () => void): () => void {
  presentationListeners.add(listener);
  return () => presentationListeners.delete(listener);
}

export function useVoiceOwnerPresented(ownerKey: string | null): boolean {
  return useSyncExternalStore(
    subscribePresentation,
    () => ownerKey !== null && presentedOwners.has(ownerKey),
  );
}
