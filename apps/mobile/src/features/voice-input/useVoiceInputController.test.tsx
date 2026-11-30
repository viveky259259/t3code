import {
  ownerState,
  voiceStore,
  type PreparedVoiceTranscription,
} from "@t3tools/client-runtime/voice-input";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { resetVoiceInputGlobalsForTests } from "../../../../../packages/client-runtime/src/voice-input/controller";
import type { VoiceInputSession } from "./voiceInputSession";

const fixture = vi.hoisted(() => ({ session: null as VoiceInputSession | null }));
vi.mock("@react-navigation/native", () => ({ useFocusEffect: () => {} }));
vi.mock("./VoiceInputProvider", () => ({
  useGlobalVoiceInput: () => ({
    session: fixture.session,
    audioLevels: null,
    elapsedSeconds: 0,
    focusedOwners: new Set(),
    isAvailable: true,
  }),
}));

import { useVoiceInputController } from "./useVoiceInputController";
import { VoiceInputSession as Session } from "./voiceInputSession";

function setup() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  resetVoiceInputGlobalsForTests();
  const recorder = {
    uri: "file:///voice.m4a",
    prepareToRecordAsync: vi.fn(async () => {}),
    record: vi.fn(),
    stop: vi.fn(async () => {}),
  };
  const session = new Session({
    recorder,
    getTranscriber: () => ({
      prepare: async (): Promise<PreparedVoiceTranscription> => ({
        locale: "en-US",
        transcribe: async () => "spoken text",
      }),
    }),
    requestPermission: async () => ({ granted: true, canAskAgain: true }),
    configureRecording: async () => {},
    releaseRecording: async () => {},
    deleteRecording: () => {},
    sampleRecording: () => null,
    publishAudioLevels: () => {},
    keepAwake: () => () => {},
  });
  fixture.session = session;
  return { session, recorder };
}

it.each([
  { draftLives: "in a store", persistent: true, expected: "hello spoken text" },
  { draftLives: "only in the composer", persistent: false, expected: "hello" },
])(
  "a recording whose draft lives $draftLives ends as its composer unmounts with $expected",
  async ({ persistent, expected }) => {
    const { session, recorder } = setup();
    let draft = "hello";
    function Composer() {
      const { start } = useVoiceInputController({
        ownerKey: "first",
        label: "First",
        persistent,
        readDraftMessage: () => draft,
        selection: { start: 5, end: 5 },
        onChangeDraftMessage: (text) => {
          draft = text;
        },
        onChangeSelection: () => {},
      });
      return <button onClick={start}>Dictate</button>;
    }
    const container = document.createElement("div");
    const root = createRoot(container);
    await act(async () => root.render(<Composer />));
    const recording = Promise.withResolvers<void>();
    const unsubscribe = voiceStore.subscribe(() => {
      if (ownerState(voiceStore.getSnapshot(), "first").phase === "recording") recording.resolve();
    });
    container.querySelector("button")?.click();
    await recording.promise;
    unsubscribe();

    await act(async () => root.unmount());
    await session.stop("first");
    await session.controller.released();
    expect(draft).toBe(expected);
    expect(recorder.stop).toHaveBeenCalledOnce();
    expect(ownerState(voiceStore.getSnapshot(), "first").owns).toBe(false);
    session.dispose();
  },
);
