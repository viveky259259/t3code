import { describe, expect, it, vi } from "vite-plus/test";

import {
  blockingOwner,
  createVoiceStore,
  ownerState,
  type VoiceRecordingReport,
} from "./voiceStore.ts";

const report = (
  ownerKey: string,
  phase: VoiceRecordingReport["phase"],
  extra: Partial<VoiceRecordingReport> = {},
): VoiceRecordingReport => ({
  ownerKey,
  phase,
  error: null,
  errorCode: null,
  errorAction: null,
  startedAt: null,
  label: null,
  ...extra,
});

describe("voice store", () => {
  it("keys recordings by owner and drops a source's owner when it goes idle or moves", () => {
    const store = createVoiceStore();
    const listener = vi.fn();
    store.subscribe(listener);
    const session = {};
    store.report(session, report("a", "recording", { startedAt: 5, label: "Thread A" }));
    expect(store.getSnapshot().recordings.get("a")).toMatchObject({
      phase: "recording",
      startedAt: 5,
      label: "Thread A",
      waiting: false,
    });

    store.report(session, report("b", "error", { error: "No speech", errorAction: "retry" }));
    expect([...store.getSnapshot().recordings.keys()]).toEqual(["b"]);

    store.report(session, report("b", "idle"));
    expect(store.getSnapshot().recordings.size).toBe(0);
    expect(listener).toHaveBeenCalledTimes(3);

    const before = store.getSnapshot();
    store.report(session, null);
    expect(store.getSnapshot()).toBe(before);
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("answers ownership, busy and start for each owner from one snapshot", () => {
    const store = createVoiceStore();
    store.report({}, report("a", "recording", { startedAt: 5 }));
    const snapshot = store.getSnapshot();
    expect(ownerState(snapshot, "a")).toMatchObject({
      phase: "recording",
      owns: true,
      busyElsewhere: false,
      canStart: false,
      startedAt: 5,
    });
    expect(ownerState(snapshot, "b")).toMatchObject({
      phase: "idle",
      owns: false,
      busyElsewhere: true,
      canStart: false,
      startedAt: null,
    });
    expect(ownerState(snapshot, null)).toMatchObject({ owns: false, busyElsewhere: true });
    expect(blockingOwner(snapshot)).toBe("a");
  });

  it("keeps an error with its owner without blocking anyone", () => {
    const store = createVoiceStore();
    store.report(
      {},
      report("a", "error", { error: "Failed", errorCode: "no-speech", errorAction: "retry" }),
    );
    const snapshot = store.getSnapshot();
    expect(ownerState(snapshot, "a")).toMatchObject({
      phase: "error",
      owns: true,
      canStart: true,
      error: "Failed",
      errorCode: "no-speech",
      errorAction: "retry",
    });
    expect(ownerState(snapshot, "b")).toMatchObject({ busyElsewhere: false, canStart: true });
    expect(blockingOwner(snapshot)).toBeNull();
  });

  it("shows a waiting owner as preparing to itself and busy to everyone else", () => {
    const store = createVoiceStore();
    store.report({}, report("a", "error", { error: "Failed", errorAction: "retry" }));
    const stopWaiting = store.markWaiting("a", "Thread A");
    expect(ownerState(store.getSnapshot(), "a")).toMatchObject({
      phase: "preparing",
      waiting: true,
      error: null,
      canStart: false,
    });
    expect(ownerState(store.getSnapshot(), "b")).toMatchObject({
      busyElsewhere: true,
      canStart: false,
    });
    expect(blockingOwner(store.getSnapshot())).toBe("a");

    stopWaiting();
    stopWaiting();
    expect(ownerState(store.getSnapshot(), "a")).toMatchObject({ phase: "error", waiting: false });

    const stopOther = store.markWaiting("b", null);
    expect(store.getSnapshot().recordings.get("b")).toMatchObject({ phase: "idle", waiting: true });
    stopOther();
    expect(store.getSnapshot().recordings.has("b")).toBe(false);
  });

  it("prefers a real recording over a waiting owner as the blocker", () => {
    const store = createVoiceStore();
    store.markWaiting("waiting", null);
    store.report({}, report("recording", "transcribing"));
    const snapshot = store.getSnapshot();
    expect(blockingOwner(snapshot)).toBe("recording");
    expect(ownerState(snapshot, "recording").busyElsewhere).toBe(true);
    expect(ownerState(snapshot, "waiting").busyElsewhere).toBe(true);
  });

  it("keeps one store per window when its module is evaluated again", async () => {
    vi.resetModules();
    const first = await import("./voiceStore.ts");
    vi.resetModules();
    const second = await import("./voiceStore.ts");
    expect(second.createVoiceStore).not.toBe(first.createVoiceStore);
    expect(second.voiceStore).toBe(first.voiceStore);
  });
});
