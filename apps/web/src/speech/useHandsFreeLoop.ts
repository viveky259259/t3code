import {
  createDriver,
  LOCAL_PROFILE,
  view,
  type Driver,
  type RequestInfo,
  type VoiceProfile,
} from "@t3tools/client-runtime/voice-loop";
import type { EnvironmentId, ProviderApprovalDecision, ScopedThreadRef } from "@t3tools/contracts";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { environmentThreadDetails } from "../state/threads";
import { bargeMeter } from "./bargeMeter";
import { createEarconPlayer } from "./earcons";
import { finishedTurnReport } from "./handsFreeTurn";
import { watchOutputRoute } from "./outputRoute";
import { synthesizeSpeech, useSpeechOutputSettings } from "./speechOutput";
import { createSpeechPlayer } from "./speechPlayer";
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
  /** Revision 6: the thread on screen, read when a turn ends for the spoken headline. */
  readonly threadRef: ScopedThreadRef | null;
  /** Revision 6: the environment whose voice speaks (Settings › Voice › Speech output). */
  readonly environmentId: EnvironmentId | null;
  /** Sends the draft as a Send click would, without going through hands-free again. */
  readonly submitRef: { readonly current: () => void };
  readonly removeSpan: (start: number, text: string) => void;
  readonly respondApproval: (requestId: string, decision: ProviderApprovalDecision) => void;
  readonly selectOption: (questionId: string, value: string) => void;
  readonly advance: (questionId: string) => void;
};

// Revision 6: with a voice ready in Settings › Voice › Speech output, prompts and answers
// are spoken; without one they show as toasts. Same id, so the same grant covers both.
const SPOKEN_PROFILE: VoiceProfile = { ...LOCAL_PROFILE, tts: { providerId: "t3-speech-output" } };
const SILENT_PROFILE: VoiceProfile = { ...LOCAL_PROFILE, tts: null };

// One set of speakers, so one earcon player and one speech player for every composer.
const earcons = createEarconPlayer();
const speechPlayer = createSpeechPlayer();
/** The voice request in flight, so stopping speech also cancels its synthesis. */
let speaking: AbortController | null = null;

/** The thread's items, read once when its turn ends (no subscription to streamed text). */
function readFinishedTurn(ref: ScopedThreadRef | null) {
  if (ref === null) return null;
  const items = appAtomRegistry.get(environmentThreadDetails.visibleTurnItemsAtom(ref));
  return finishedTurnReport(items as unknown as Parameters<typeof finishedTurnReport>[0]);
}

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
        speak: async (text) => {
          const environmentId = read()?.environmentId ?? null;
          if (environmentId === null) throw new Error("No environment speaks.");
          speaking?.abort();
          const controller = new AbortController();
          speaking = controller;
          const { audio } = await synthesizeSpeech({
            environmentId,
            text,
            signal: controller.signal,
          });
          if (controller.signal.aborted) return;
          await speechPlayer.play(audio);
        },
        stop: () => {
          speaking?.abort();
          speaking = null;
          speechPlayer.stop();
        },
        unlock: () => {
          earcons.unlock();
          speechPlayer.unlock();
        },
        earcon: (kind) => earcons.play(kind),
      },
      bargeMeter: {
        arm: (onLevel) => bargeMeter.arm(onLevel),
        disarm: () => bargeMeter.disarm(),
        hold: () => bargeMeter.hold(),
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
    { initialProfile: SILENT_PROFILE, config: { resolve: m, speakAnswers: true } },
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the idle pause needs to know whether a turn runs on this thread, and a finished turn is spoken (T36)
  useEffect(() => {
    if (lastTurnRunning.current === input.turnRunning) return;
    lastTurnRunning.current = input.turnRunning;
    if (input.turnRunning) {
      driver.dispatch({ type: "turnStarted" });
      return;
    }
    const report = readFinishedTurn(box.get()?.threadRef ?? null);
    driver.dispatch({
      type: "turnEnded",
      outcome: "completed",
      ...(report?.answer === undefined ? {} : { answer: report.answer }),
      ...(report ? { facts: report.facts } : {}),
    });
  }, [box, driver, input.turnRunning]);

  // Revision 6: speak when a voice is ready; otherwise prompts show as toasts.
  const speechOutput = useSpeechOutputSettings(input.environmentId);
  const speaks = speechOutput.enabled && speechOutput.ready;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the loop's profile follows whether a voice is ready
  useEffect(() => {
    driver.dispatch({ type: "profileChanged", profile: speaks ? SPOKEN_PROFILE : SILENT_PROFILE });
  }, [driver, speaks]);

  // T38: where the voice plays decides whether you can talk over it.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- follows the output device and the output setting
  useEffect(
    () =>
      watchOutputRoute(speechOutput.route, (route) =>
        driver.dispatch({ type: "outputChanged", route }),
      ),
    [driver, speechOutput.route],
  );

  // T35: Escape while T3 speaks skips the clip (and only then).
  const playing = snapshot.state.mode === "playing";
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a key listener only while T3 speaks
  useEffect(() => {
    if (!playing) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || driver.getState().mode !== "playing") return;
      event.preventDefault();
      event.stopPropagation();
      driver.dispatch({ type: "skipSpeech" });
    };
    window.addEventListener("keydown", onKey, { capture: true });
    return () => window.removeEventListener("keydown", onKey, { capture: true });
  }, [driver, playing]);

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
        grantedProfiles: [SPOKEN_PROFILE.id],
      });
    },
    manualSend: () => driver.dispatch({ type: "manualSend" }),
    /** T35: stop what T3 is saying (the pill while speaking, or Escape). */
    skipSpeech: () => driver.dispatch({ type: "skipSpeech" }),
    draftEdited: () => driver.dispatch({ type: "draftEdited" }),
  };
}
