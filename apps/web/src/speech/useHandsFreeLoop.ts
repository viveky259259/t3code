import {
  createDriver,
  LOCAL_PROFILE,
  view,
  type Driver,
  type RequestInfo,
} from "@t3tools/client-runtime/voice-loop";
import type { ProviderApprovalDecision } from "@t3tools/contracts";
import { useEffect, useRef, useState, useSyncExternalStore, type RefObject } from "react";

import { toastManager } from "../components/ui/toast";
import { useStableCallback } from "../hooks/useStableCallback";
import { m } from "../i18n/messages";
import { createHandsFreeRecorder } from "./handsFreeRecorder";
import type { VoiceInputSession, VoiceInputTarget } from "./voiceInputSession";

type HandsFreeInput = {
  readonly session: VoiceInputSession | null;
  readonly createTarget: () => VoiceInputTarget;
  readonly ownerKey: string;
  /** The chosen audio destination is ready; hands-free uses the same consent as dictation. */
  readonly available: boolean;
  readonly requests: readonly RequestInfo[];
  readonly turnRunning: boolean;
  readonly submitRef: RefObject<() => void>;
  readonly removeSpan: (start: number, text: string) => void;
  readonly respondApproval: (requestId: string, decision: ProviderApprovalDecision) => void;
  readonly selectOption: (questionId: string, value: string) => void;
  readonly advance: () => void;
};

// Spoken answers need text-to-speech, which comes later; until then prompts show as toasts.
const PROFILE = { ...LOCAL_PROFILE, tts: null };

function createHandsFreeDriver(read: () => HandsFreeInput): Driver {
  return createDriver(
    {
      recorder: createHandsFreeRecorder({
        getSession: () => read().session,
        targetFor: (ownerKey) => (read().ownerKey === ownerKey ? read().createTarget() : null),
      }),
      composer: {
        submit: async () => read().submitRef.current(),
        removeSpan: (start, text) => read().removeSpan(start, text),
        setFrozen: () => undefined,
      },
      requests: {
        respondApproval: (requestId, decision) => read().respondApproval(requestId, decision),
        selectOption: (questionId, value) => read().selectOption(questionId, value),
        advance: () => read().advance(),
      },
      speech: {
        speak: () => Promise.reject(new Error("text-to-speech is not available")),
        stop: () => undefined,
        unlock: () => undefined,
      },
      ui: {
        toast: (title) => toastManager.add({ type: "info", title }),
        requestConsent: () => undefined,
      },
      clock: {
        now: () => Date.now(),
        setInterval: (fn, ms) => window.setInterval(fn, ms),
        clearInterval: (handle) => window.clearInterval(handle as number),
      },
    },
    { initialProfile: PROFILE, config: { resolve: m, speakAnswers: false } },
  );
}

export function useHandsFreeLoop(input: HandsFreeInput) {
  const read = useStableCallback(() => input);
  const [driver] = useState(() => createHandsFreeDriver(read));
  const snapshot = useSyncExternalStore(driver.subscribe, driver.getSnapshot);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops the microphone when the composer unmounts
  useEffect(() => () => driver.dispose(), [driver]);

  const lastRequestKey = useRef("");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the loop must see open requests in every mode; dispatches only when they change
  useEffect(() => {
    const requests = read().requests;
    const key = requests.map((request) => `${request.kind}:${request.id}`).join("|");
    if (key === lastRequestKey.current) return;
    lastRequestKey.current = key;
    driver.dispatch({ type: "requestsChanged", list: [...requests] });
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- switching thread cancels the recording for the old draft
  useEffect(() => {
    driver.dispatch({
      type: "ownerChanged",
      owner: input.ownerKey,
      requests: [...read().requests],
    });
  }, [driver, input.ownerKey, read]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the idle pause needs to know whether a turn runs
  useEffect(() => {
    driver.dispatch(
      input.turnRunning ? { type: "turnStarted" } : { type: "turnEnded", outcome: "completed" },
    );
  }, [driver, input.turnRunning]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- losing the audio destination is losing consent
  useEffect(() => {
    if (!input.available) driver.dispatch({ type: "disable" });
  }, [driver, input.available]);

  const { state, at } = snapshot;
  const on = state.mode !== "off";
  return {
    on,
    view: view(state, at),
    /** While listening with nobody speaking, typing stays possible. */
    keepsEditorOpen: state.mode === "listening",
    toggle: () => {
      if (on && state.mode !== "paused") {
        driver.dispatch({ type: "disable" });
        return;
      }
      driver.dispatch({
        type: "enable",
        owner: read().ownerKey,
        requests: [...read().requests],
        grantedProfiles: read().available ? [PROFILE.id] : [],
      });
    },
    manualSend: () => driver.dispatch({ type: "manualSend" }),
    draftEdited: () => driver.dispatch({ type: "draftEdited" }),
  };
}
