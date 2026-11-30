import type { RecorderSink } from "@t3tools/client-runtime/voice-loop";
import type { VoiceInputState } from "@t3tools/client-runtime/voice-input";
import { describe, expect, it, vi } from "vite-plus/test";

import { createHandsFreeRecorder } from "./handsFreeRecorder";
import type { VoiceInputSessionSnapshot, VoiceInputTarget } from "./voiceInputSession";

const PROFILE = { id: "Local", stt: { providerId: "local" }, tts: null };
const IDLE: VoiceInputState = { phase: "idle", error: null, errorAction: null };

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

// Mirrors VoiceInputSession.start(): it publishes the new target with the unchanged state
// before the controller moves, then the controller's own transitions follow.
function fakeSession(options: { silent?: boolean } = {}) {
  const listeners = new Set<() => void>();
  let snapshot: VoiceInputSessionSnapshot = { state: IDLE, target: null, recordingStartedAt: null };
  const publish = (state: VoiceInputState, next: VoiceInputTarget | null = snapshot.target) => {
    snapshot = { ...snapshot, state, target: next };
    for (const listener of listeners) listener();
  };
  let started: VoiceInputTarget | null = null;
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
      publish(snapshot.state, next);
      if (options.silent) return;
      publish({ phase: "preparing", error: null, errorAction: null });
      publish({ phase: "recording", error: null, errorAction: null });
    }),
    stop: vi.fn(async () => undefined),
    cancel: vi.fn(() => publish(IDLE)),
    released: vi.fn(async () => undefined),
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
  it("reports this recording's own transitions, not start()'s first publish", async () => {
    const fake = fakeSession();
    const recorder = createHandsFreeRecorder({
      getSession: () => fake.session,
      createTarget: () => target("thread-1"),
    });
    const events = sink();
    await recorder.start({ owner: "thread-1", profile: PROFILE, newSession: false }, events);
    const hooks = fake.started()!.handsFree!;
    hooks.onLevel(0.3);
    hooks.onCommitted({ start: 4, text: " more" });
    expect(hooks.routeTranscript("yes")).toBe("consumed");
    fake.publish(IDLE);
    expect(events.phases).toEqual([
      ["preparing", undefined],
      ["recording", undefined],
      ["idle", undefined],
    ]);
    expect(events.level).toHaveBeenCalledWith(0.3);
    expect(events.committed).toHaveBeenCalledWith(4, " more");
    expect(fake.listeners.size).toBe(0);
  });

  it("reports a start that changes nothing as a failed start", async () => {
    const fake = fakeSession({ silent: true });
    const recorder = createHandsFreeRecorder({
      getSession: () => fake.session,
      createTarget: () => target("thread-1"),
    });
    const events = sink();
    await recorder.start({ owner: "thread-1", profile: PROFILE, newSession: false }, events);
    expect(events.phases).toEqual([["error", "start-failed"]]);
    expect(fake.listeners.size).toBe(0);
  });

  it("refuses at once while any recording holds the microphone", async () => {
    const fake = fakeSession();
    fake.publish({ phase: "recording", error: null, errorAction: null }, target("thread-1"));
    const recorder = createHandsFreeRecorder({
      getSession: () => fake.session,
      createTarget: () => target("thread-1"),
    });
    const events = sink();
    await recorder.start({ owner: "thread-1", profile: PROFILE, newSession: false }, events);
    expect(events.phases).toEqual([["error", "already-recording"]]);
    expect(fake.session.start).not.toHaveBeenCalled();
    // The loop then cancels its own failed start; the other draft keeps recording.
    recorder.stop();
    recorder.cancel();
    expect(fake.session.stop).not.toHaveBeenCalled();
    expect(fake.session.cancel).not.toHaveBeenCalled();
  });

  it("stops and cancels only its own recording, even after its editor remounts", async () => {
    const fake = fakeSession();
    const recorder = createHandsFreeRecorder({
      getSession: () => fake.session,
      createTarget: () => target("thread-1"),
    });
    await recorder.start({ owner: "thread-1", profile: PROFILE, newSession: false }, sink());
    // adopt(): a remounted editor's target keeps the recording's hands-free hooks.
    const handsFree = fake.started()!.handsFree!;
    fake.publish(fake.session.state, { ...target("thread-1"), handsFree });
    recorder.stop();
    expect(fake.session.stop).toHaveBeenCalledOnce();
    // Esc ends it; then another draft dictates on the same session.
    fake.publish(IDLE);
    fake.publish({ phase: "recording", error: null, errorAction: null }, target("thread-2"));
    recorder.stop();
    recorder.cancel();
    expect(fake.session.stop).toHaveBeenCalledOnce();
    expect(fake.session.cancel).not.toHaveBeenCalled();
  });

  it("a cancelled start that returns late can't detach the next recording", async () => {
    const fake = fakeSession();
    let finishFirst!: () => void;
    fake.session.start.mockImplementationOnce(
      (next: VoiceInputTarget) =>
        new Promise<void>((resolve) => {
          fake.publish(fake.session.state, next);
          finishFirst = resolve;
        }),
    );
    const recorder = createHandsFreeRecorder({
      getSession: () => fake.session,
      createTarget: () => target("thread-1"),
    });
    const first = recorder.start(
      { owner: "thread-1", profile: PROFILE, newSession: false },
      sink(),
    );
    recorder.cancel();
    const events = sink();
    await recorder.start({ owner: "thread-1", profile: PROFILE, newSession: false }, events);
    finishFirst();
    await first;
    fake.publish(IDLE);
    expect(events.phases.at(-1)).toEqual(["idle", undefined]);
  });

  it("a replaced session ends its recording for the loop", async () => {
    const old = fakeSession();
    const next = fakeSession();
    let current = old;
    const recorder = createHandsFreeRecorder({
      getSession: () => current.session,
      createTarget: () => target("thread-1"),
    });
    const events = sink();
    await recorder.start({ owner: "thread-1", profile: PROFILE, newSession: false }, events);
    current = next;
    recorder.sessionChanged(next.session);
    expect(old.session.cancel).toHaveBeenCalledOnce();
    expect(events.phases.at(-1)).toEqual(["idle", undefined]);
    recorder.cancel();
    expect(next.session.cancel).not.toHaveBeenCalled();
  });

  it("clears a stored failed recording before starting so it isn't replayed", async () => {
    const fake = fakeSession();
    fake.publish({ phase: "error", error: "failed", errorAction: "retry" }, target("thread-1"));
    const recorder = createHandsFreeRecorder({
      getSession: () => fake.session,
      createTarget: () => target("thread-1"),
    });
    await recorder.start({ owner: "thread-1", profile: PROFILE, newSession: false }, sink());
    expect(fake.session.cancel.mock.invocationCallOrder[0]).toBeLessThan(
      fake.session.start.mock.invocationCallOrder[0]!,
    );
  });
});
