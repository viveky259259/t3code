import {
  createDriver,
  LOCAL_PROFILE,
  view,
  type Driver,
  type RequestInfo,
} from "@t3tools/client-runtime/voice-loop";
import type { ProviderApprovalDecision } from "@t3tools/contracts";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import { createEarconPlayer } from "./earcons";
import { createHandsFreeRecorder, type HandsFreeRecorder } from "./handsFreeRecorder";
import type { VoiceInputSession, VoiceInputTarget } from "./voiceInputSession";

type HandsFreeInput = {
  readonly session: VoiceInputSession | null;
  readonly createTarget: () => VoiceInputTarget;
  /** The thread draft; an open question doesn't change it. */
  readonly ownerKey: string;
  /** A voice session exists, the thread can be operated and the composer is on screen. */
  readonly available: boolean;
  readonly requests: readonly RequestInfo[];
  readonly turnRunning: boolean;
  /** Sends the draft as a Send click would, without going through hands-free again. */
  readonly submitRef: { readonly current: () => void };
  readonly removeSpan: (start: number, text: string) => void;
  readonly respondApproval: (requestId: string, decision: ProviderApprovalDecision) => void;
  readonly selectOption: (questionId: string, value: string) => void;
  readonly advance: (questionId: string) => void;
};

// Spoken answers need text-to-speech, which comes later; until then prompts show as toasts.
const PROFILE = { ...LOCAL_PROFILE, tts: null };

// One set of speakers, so one earcon player for every composer.
const earcons = createEarconPlayer();

function inputBox() {
  let current: HandsFreeInput | null = null;
  return {
    get: () => current,
    set: (next: HandsFreeInput) => {
      current = next;
    },
  };
}

function createHandsFreeDriver(
  read: () => HandsFreeInput | null,
  recorder: HandsFreeRecorder,
): Driver {
  return createDriver(
    {
      recorder,
      composer: {
        submit: async () => read()?.submitRef.current(),
        removeSpan: (start, text) => read()?.removeSpan(start, text),
        setFrozen: () => undefined,
      },
      requests: {
        respondApproval: (requestId, decision) => read()?.respondApproval(requestId, decision),
        selectOption: (questionId, value) => read()?.selectOption(questionId, value),
        advance: (questionId) => read()?.advance(questionId),
      },
      speech: {
        speak: () => Promise.reject(new Error("text-to-speech is not available")),
        stop: () => undefined,
        unlock: () => earcons.unlock(),
        earcon: (kind) => earcons.play(kind),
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

/** The loop itself; call it before the speech input so dictation knows hands-free is on. */
export function useHandsFreeDriver() {
  const [bundle] = useState(() => {
    const box = inputBox();
    const recorder = createHandsFreeRecorder({
      getSession: () => box.get()?.session ?? null,
      createTarget: () => box.get()?.createTarget() ?? null,
    });
    return { box, recorder, driver: createHandsFreeDriver(box.get, recorder) };
  });
  const snapshot = useSyncExternalStore(bundle.driver.subscribe, bundle.driver.getSnapshot);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- turns the microphone off on unmount; a remount (StrictMode) can enable it again
  useEffect(() => () => bundle.driver.dispatch({ type: "disable" }), [bundle]);
  return { ...bundle, snapshot, on: snapshot.state.mode !== "off" };
}

type HandsFreeDriver = ReturnType<typeof useHandsFreeDriver>;

export function useHandsFreeLoop(loop: HandsFreeDriver, input: HandsFreeInput) {
  const { box, recorder, driver, snapshot } = loop;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the driver's ports read committed props from async callbacks
  useLayoutEffect(() => {
    box.set(input);
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a replaced or disposed voice session publishes nothing more, so its recording ends for the loop here
  useEffect(() => {
    recorder.sessionChanged(input.session);
  }, [recorder, input.session]);

  const lastRequestKey = useRef<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- switching thread cancels the recording for the old draft and seeds the new one's state
  useEffect(() => {
    const current = box.get();
    if (!current) return;
    lastRequestKey.current = JSON.stringify(current.requests);
    driver.dispatch({
      type: "ownerChanged",
      owner: input.ownerKey,
      requests: [...current.requests],
    });
    if (current.turnRunning) driver.dispatch({ type: "turnStarted" });
  }, [box, driver, input.ownerKey]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the loop must see open requests in every mode; dispatches only when they change
  useEffect(() => {
    const current = box.get();
    if (!current) return;
    const key = JSON.stringify(current.requests);
    if (key === lastRequestKey.current) return;
    lastRequestKey.current = key;
    driver.dispatch({ type: "requestsChanged", list: [...current.requests] });
  });

  const lastTurnRunning = useRef(input.turnRunning);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the idle pause needs to know whether a turn runs on this thread
  useEffect(() => {
    if (lastTurnRunning.current === input.turnRunning) return;
    lastTurnRunning.current = input.turnRunning;
    driver.dispatch(
      input.turnRunning ? { type: "turnStarted" } : { type: "turnEnded", outcome: "completed" },
    );
  }, [driver, input.turnRunning]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- losing the audio destination or the composer leaving the screen turns the microphone off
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
    /** The mode right now, not as last rendered; event handlers that race the loop read this. */
    liveMode: () => driver.getState().mode,
    toggle: () => {
      const mode = driver.getState().mode;
      if (mode !== "off" && mode !== "paused") {
        driver.dispatch({ type: "disable" });
        return;
      }
      const current = box.get();
      if (!current?.available) return;
      driver.dispatch({
        type: "enable",
        owner: current.ownerKey,
        requests: [...current.requests],
        grantedProfiles: [PROFILE.id],
      });
    },
    manualSend: () => driver.dispatch({ type: "manualSend" }),
    draftEdited: () => driver.dispatch({ type: "draftEdited" }),
  };
}
