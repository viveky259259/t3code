import type { RecorderSink } from "@t3tools/client-runtime/voice-loop";
import type { VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { describe, expect, it, vi } from "vite-plus/test";

import { createHandsFreeRecorder } from "./handsFreeRecorder";
import type { VoiceInputSessionSnapshot, VoiceInputTarget } from "./voiceInputSession";

function target(ownerKey: string): VoiceInputTarget {
  return {
    ownerKey,
    label: null,
    persistent: true,
    open: null,
    readDraft: () => ({ text: "", selection: { start: 0, end: 0 } }),
    commitDraft: () => undefined,
    readContext: () => {
      throw new Error("not used");
    },
  };
}

function fakeSession() {
  const listeners = new Set<() => void>();
  let snapshot: VoiceInputSessionSnapshot = {
    state: { phase: "idle", error: null, errorAction: null },
    target: null,
    recordingStartedAt: null,
  };
  const session = {
    get state() {
      return snapshot.state;
    },
    get ownerKey() {
      return snapshot.target?.ownerKey ?? null;
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
    start: vi.fn(async (next: VoiceInputTarget) => {
      started = next;
      publish({ phase: "preparing", error: null, errorAction: null }, next);
    }),
    stop: vi.fn(async () => undefined),
    cancel: vi.fn(),
    released: vi.fn(async () => undefined),
  };
  let started: VoiceInputTarget | null = null;
  const publish = (state: VoiceInputState, next: VoiceInputTarget | null = snapshot.target) => {
    snapshot = { ...snapshot, state, target: next };
    for (const listener of listeners) listener();
  };
  return { session, publish, started: () => started, listeners };
}

function sink(): RecorderSink & { phases: Array<[string, string | undefined]> } {
  const phases: Array<[string, string | undefined]> = [];
  return {
    phases,
    phase: (phase, code) => phases.push([phase, code]),
    level: vi.fn(),
    preview: vi.fn(),
    durationLimit: vi.fn(),
    routeTranscript: vi.fn(() => "consumed" as const),
    committed: vi.fn(),
    providerError: vi.fn(),
    speechStarted: vi.fn(),
    speechEnded: vi.fn(),
  };
}

describe("createHandsFreeRecorder", () => {
  it("reports this recording's phases once each and wires the hands-free hooks", async () => {
    const fake = fakeSession();
    const recorder = createHandsFreeRecorder({ getSession: () => fake.session, targetFor: target });
    const events = sink();
    await recorder.start(
      {
        owner: "thread-1",
        profile: { id: "Local", stt: { providerId: "local" }, tts: null },
        newSession: false,
      },
      events,
    );
    fake.publish({ phase: "preparing", error: null, errorAction: null });
    fake.publish({ phase: "recording", error: null, errorAction: null });
    const hooks = fake.started()!.handsFree!;
    hooks.onLevel(0.3);
    hooks.onCommitted({ start: 4, text: " more" });
    expect(hooks.routeTranscript("yes")).toBe("consumed");
    fake.publish({ phase: "idle", error: null, errorAction: null });
    fake.publish({ phase: "recording", error: null, errorAction: null }, target("thread-1"));
    expect(events.phases).toEqual([
      ["preparing", undefined],
      ["recording", undefined],
      ["idle", undefined],
    ]);
    expect(events.level).toHaveBeenCalledWith(0.3);
    expect(events.committed).toHaveBeenCalledWith(4, " more");
    expect(fake.listeners.size).toBe(0);
  });

  it("refuses at once while another draft holds the microphone", async () => {
    const fake = fakeSession();
    fake.publish({ phase: "recording", error: null, errorAction: null }, target("thread-2"));
    const recorder = createHandsFreeRecorder({ getSession: () => fake.session, targetFor: target });
    const events = sink();
    await recorder.start(
      {
        owner: "thread-1",
        profile: { id: "Local", stt: { providerId: "local" }, tts: null },
        newSession: false,
      },
      events,
    );
    expect(events.phases).toEqual([["error", "already-recording"]]);
    expect(fake.session.start).not.toHaveBeenCalled();
  });

  it("cancels before a new session so a stored failed recording isn't replayed", async () => {
    const fake = fakeSession();
    const recorder = createHandsFreeRecorder({ getSession: () => fake.session, targetFor: target });
    await recorder.start(
      {
        owner: "thread-1",
        profile: { id: "Local", stt: { providerId: "local" }, tts: null },
        newSession: true,
      },
      sink(),
    );
    expect(fake.session.cancel.mock.invocationCallOrder[0]).toBeLessThan(
      fake.session.start.mock.invocationCallOrder[0]!,
    );
  });
});
