import { useGT } from "gt-react";
import { createPortal } from "react-dom";
import { useVoiceTranscriptionDestination } from "../../speech/useEnvironmentSpeechInput";
import { useVoiceState } from "../../speech/useVoiceState";
import {
  useRetainedVoiceInputSession,
  useVoiceInputSessionActivity,
  useVoiceInputSessionSnapshot,
  useVoiceOwnerPresented,
} from "../../speech/voiceInputSession";
import { Button } from "../ui/button";
import { ComposerSpeechRecordingPill } from "./ComposerSpeechButton";
import { useVoiceIndicatorSlot } from "./voiceIndicatorSlot";

/**
 * Keeps the chosen destination's dictation alive across navigation and, while the draft it
 * records into is off screen, shows it so it can be finished, cancelled, or returned to.
 */
export function GlobalVoiceInputIndicator() {
  const gt = useGT();
  const { prepared, grantId, cloudProvider, cloudModel } = useVoiceTranscriptionDestination();
  const session = useRetainedVoiceInputSession({ prepared, grantId, cloudProvider, cloudModel });
  const { target } = useVoiceInputSessionSnapshot(session);
  const ownerKey = target?.ownerKey ?? null;
  const voice = useVoiceState(ownerKey);
  const presented = useVoiceOwnerPresented(ownerKey);
  const slot = useVoiceIndicatorSlot();
  const shown = session !== null && target !== null && voice.owns && !presented;
  const { level } = useVoiceInputSessionActivity(shown ? session : null);
  if (!shown) return null;

  const indicator = (
    <div className="pointer-events-none fixed inset-x-0 top-3 z-100 flex justify-center px-4">
      <div className="pointer-events-auto flex max-w-full items-center gap-1 rounded-full bg-popover p-0.5 shadow-lg/5 [-webkit-app-region:no-drag]">
        <Button
          type="button"
          size="sm-pill"
          variant="ghost"
          disabled={!target.open}
          onClick={() => target.open?.()}
          className="min-w-0 shrink"
        >
          <span className="truncate">{voice.label ?? gt("Untitled thread")}</span>
        </Button>
        <ComposerSpeechRecordingPill
          state={voice.state}
          progress={null}
          level={level}
          recordingStartedAt={voice.startedAt}
          onStart={() => void session.start(target)}
          onStop={() => void session.stop()}
          onCancel={() => session.cancel()}
          onSkipPostProcessing={() => session.skipPostProcessing()}
        />
      </div>
    </div>
  );
  return slot ? createPortal(indicator, slot) : indicator;
}
