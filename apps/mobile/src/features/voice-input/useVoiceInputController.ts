import { useFocusEffect } from "@react-navigation/native";
import { useCallback, useEffect, useRef } from "react";
import { voiceInputBlocksSubmission } from "@t3tools/client-runtime/voice-input";

import type { ComposerEditorSelection } from "../../components/ComposerEditor";
import { useGlobalVoiceInput } from "./VoiceInputProvider";
import { createVoiceInputTarget } from "./voiceInputSession";
import { useVoiceState } from "./useVoiceState";

export function useVoiceInputController(input: {
  readonly ownerKey: string | null;
  readonly label: string;
  /** The draft lives outside this component, so a recording may finish into it after unmount. */
  readonly persistent?: boolean;
  readonly readDraftMessage: () => string | null;
  readonly selection: ComposerEditorSelection;
  readonly disabled?: boolean;
  readonly onChangeDraftMessage: (value: string) => void;
  readonly onChangeSelection: (selection: ComposerEditorSelection) => void;
}) {
  const global = useGlobalVoiceInput();
  const { session } = global;
  const voice = useVoiceState(input.ownerKey);
  const latestInput = useRef(input);
  // oxlint-disable-next-line react/refs -- Transcription finishes asynchronously and must reach the composer's current selection setter, not the one captured at start.
  latestInput.current = input;
  const mounted = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- tracks mount so async transcription results skip a composer that has unmounted
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const { ownerKey, persistent = false } = input;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a draft held only by this component can't take a transcript once it unmounts or shows another draft
  useEffect(() => {
    if (!ownerKey || persistent) return;
    return () => session.cancel(ownerKey);
  }, [ownerKey, persistent, session]);

  useFocusEffect(
    useCallback(() => {
      if (!ownerKey) return;
      session.setOwnerFocused(ownerKey, true);
      return () => session.setOwnerFocused(ownerKey, false);
    }, [ownerKey, session]),
  );

  const start = useCallback(() => {
    const captured = latestInput.current;
    if (!captured.ownerKey || captured.disabled) return;
    void session.start({
      ...createVoiceInputTarget(
        captured.ownerKey,
        captured.readDraftMessage,
        (text, selection) => {
          captured.onChangeDraftMessage(text);
          if (mounted.current && latestInput.current.ownerKey === captured.ownerKey) {
            latestInput.current.onChangeSelection(selection);
          }
        },
        captured.selection,
      ),
      label: captured.label,
    });
  }, [session]);
  const isBusy = voiceInputBlocksSubmission(voice.state);
  return {
    isAvailable: global.isAvailable && !voice.busyElsewhere,
    state: voice.state,
    audioLevels: global.audioLevels,
    elapsedSeconds: global.elapsedSeconds,
    isBusy,
    freezesEditor: isBusy,
    blocksSubmission: isBusy,
    start,
    stop: () => session.stop(ownerKey),
    cancel: () => session.cancel(ownerKey),
  };
}
