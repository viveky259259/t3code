import type { RecorderPort, RecorderSink } from "@t3tools/client-runtime/voice-loop";
import { voiceInputBlocksSubmission } from "@t3tools/client-runtime/voice-input";

import type { VoiceInputSession, VoiceInputTarget } from "./voiceInputSession";

type SessionSurface = Pick<
  VoiceInputSession,
  "state" | "ownerKey" | "subscribe" | "getSnapshot" | "start" | "stop" | "cancel" | "released"
>;

type HandsFreeHooks = NonNullable<VoiceInputTarget["handsFree"]>;

/** One start: its hooks object marks the session's target as this recording, across adopt(). */
type Recording = {
  readonly session: SessionSurface;
  readonly hooks: HandsFreeHooks;
  readonly sink: RecorderSink;
  unsubscribe: () => void;
};

export type HandsFreeRecorder = RecorderPort & {
  /** The composer's session is now `session`; a disposed one publishes nothing more. */
  sessionChanged(session: SessionSurface | null): void;
};

/**
 * Adapts a composer's voice session to the hands-free driver's recorder port. It follows the
 * target it started (a question's answer included), not the loop's thread owner, and stops or
 * cancels only while the session still records that target.
 */
export function createHandsFreeRecorder(input: {
  readonly getSession: () => SessionSurface | null;
  readonly createTarget: () => VoiceInputTarget | null;
}): HandsFreeRecorder {
  let active: Recording | null = null;
  let lastSession: SessionSurface | null = null;
  const owns = (recording: Recording) =>
    recording.session.getSnapshot().target?.handsFree === recording.hooks;
  const end = (recording: Recording) => {
    recording.unsubscribe();
    if (active === recording) active = null;
  };

  return {
    async start(_request, sink) {
      const session = input.getSession();
      const base = input.createTarget();
      if (!session || !base) {
        sink.phase("error", "draft-unavailable");
        return;
      }
      // T3's start() silently does nothing while any recording holds the microphone.
      if (voiceInputBlocksSubmission(session.state)) {
        sink.phase("error", "already-recording");
        return;
      }
      // A stored failed recording would otherwise be transcribed again instead of recording.
      if (session.state.phase === "error") session.cancel();
      if (active) end(active);
      const recording: Recording = { session, hooks: hooks(sink), sink, unsubscribe: () => {} };
      active = recording;
      lastSession = session;
      // start() first publishes the new target with the unchanged state; ignore that until a
      // real transition (T3 reuses one idle object, so a later idle can be the same object).
      const before = session.getSnapshot().state;
      let answered = false;
      let last: string | null = null;
      recording.unsubscribe = session.subscribe(() => {
        const { state, target } = session.getSnapshot();
        if (target?.handsFree !== recording.hooks || state.phase === last) return;
        if (!answered && state === before) return;
        answered = true;
        last = state.phase;
        sink.phase(state.phase, state.errorCode, state.error ?? undefined);
        // A failed recording stays ours until the loop cancels it (that clears T3's retry copy).
        if (state.phase === "idle") end(recording);
        else if (state.phase === "error") recording.unsubscribe();
      });
      await session.start({ ...base, handsFree: recording.hooks });
      if (!answered && active === recording) {
        end(recording);
        sink.phase("error", "start-failed");
      }
    },
    stop() {
      if (active && owns(active)) void active.session.stop();
    },
    cancel() {
      const recording = active;
      if (!recording) return;
      end(recording);
      if (owns(recording)) recording.session.cancel();
    },
    released() {
      return (
        (active?.session ?? lastSession ?? input.getSession())?.released() ?? Promise.resolve()
      );
    },
    sessionChanged(session) {
      const recording = active;
      if (!recording || recording.session === session) return;
      end(recording);
      if (owns(recording)) recording.session.cancel();
      recording.sink.phase("idle");
    },
  };
}

function hooks(sink: RecorderSink): HandsFreeHooks {
  return {
    routeTranscript: (transcript) => sink.routeTranscript(transcript),
    onCommitted: (inserted) => sink.committed(inserted.start, inserted.text),
    onLevel: (level) => sink.level(level),
    onText: (text) => sink.preview(text),
    onDurationLimit: () => sink.durationLimit(),
  };
}
