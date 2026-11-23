import type { RecorderPort, RecorderSink } from "@t3tools/client-runtime/voice-loop";
import { voiceInputBlocksSubmission } from "@t3tools/client-runtime/voice-input";

import type { VoiceInputSession, VoiceInputTarget } from "./voiceInputSession";

type SessionSurface = Pick<
  VoiceInputSession,
  "state" | "ownerKey" | "subscribe" | "getSnapshot" | "start" | "stop" | "cancel" | "released"
>;

/** Adapts a composer's voice session to the hands-free driver's recorder port. */
export function createHandsFreeRecorder(input: {
  readonly getSession: () => SessionSurface | null;
  readonly createTarget: () => VoiceInputTarget | null;
}): RecorderPort {
  let active: SessionSurface | null = null;
  let unsubscribe: (() => void) | null = null;
  const unfollow = () => {
    unsubscribe?.();
    unsubscribe = null;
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
      unfollow();
      active = session;
      // start() first publishes the new target with the unchanged state; ignore that until a
      // real transition (T3 reuses one idle object, so a later idle can be the same object).
      const before = session.getSnapshot().state;
      let answered = false;
      let last: string | null = null;
      unsubscribe = session.subscribe(() => {
        const { state, target } = session.getSnapshot();
        if (target?.ownerKey !== base.ownerKey || state.phase === last) return;
        if (!answered && state === before) return;
        answered = true;
        last = state.phase;
        sink.phase(state.phase, state.errorCode, state.error ?? undefined);
        if (state.phase === "idle" || state.phase === "error") unfollow();
      });
      await session.start({ ...base, handsFree: hooks(sink) });
      if (!answered && active === session) {
        unfollow();
        sink.phase("error", "start-failed");
      }
    },
    stop() {
      void (active ?? input.getSession())?.stop();
    },
    cancel() {
      unfollow();
      (active ?? input.getSession())?.cancel();
    },
    released() {
      return (active ?? input.getSession())?.released() ?? Promise.resolve();
    },
  };
}

function hooks(sink: RecorderSink): NonNullable<VoiceInputTarget["handsFree"]> {
  return {
    routeTranscript: (transcript) => sink.routeTranscript(transcript),
    onCommitted: (inserted) => sink.committed(inserted.start, inserted.text),
    onLevel: (level) => sink.level(level),
    onText: (text) => sink.preview(text),
    onDurationLimit: () => sink.durationLimit(),
  };
}
