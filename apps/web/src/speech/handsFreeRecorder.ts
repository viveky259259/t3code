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
  readonly targetFor: (ownerKey: string) => VoiceInputTarget | null;
}): RecorderPort {
  let unsubscribe: (() => void) | null = null;

  const follow = (session: SessionSurface, ownerKey: string, sink: RecorderSink) => {
    unsubscribe?.();
    let last: string | null = null;
    unsubscribe = session.subscribe(() => {
      const { state, target } = session.getSnapshot();
      if (target?.ownerKey !== ownerKey || state.phase === last) return;
      last = state.phase;
      sink.phase(state.phase, state.errorCode, state.error ?? undefined);
      if (state.phase === "idle" || state.phase === "error") {
        unsubscribe?.();
        unsubscribe = null;
      }
    });
  };

  return {
    start(request, sink) {
      const session = input.getSession();
      const base = input.targetFor(request.owner);
      if (!session || !base) {
        sink.phase("error", "draft-unavailable");
        return;
      }
      // T3's start() does nothing while another draft holds the microphone.
      if (voiceInputBlocksSubmission(session.state) && session.ownerKey !== request.owner) {
        sink.phase("error", "already-recording");
        return;
      }
      // A stored failed recording would otherwise be transcribed again instead of recording.
      if (request.newSession) session.cancel();
      follow(session, request.owner, sink);
      return session.start({
        ...base,
        handsFree: {
          routeTranscript: (transcript) => sink.routeTranscript(transcript),
          onCommitted: (inserted) => sink.committed(inserted.start, inserted.text),
          onLevel: (level) => sink.level(level),
          onText: (text) => sink.preview(text),
          onDurationLimit: () => sink.durationLimit(),
        },
      });
    },
    stop() {
      void input.getSession()?.stop();
    },
    cancel() {
      input.getSession()?.cancel();
    },
    released() {
      return input.getSession()?.released() ?? Promise.resolve();
    },
  };
}
