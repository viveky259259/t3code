import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createMicrophone, type MicrophoneRequest } from "./microphone.ts";

function request(overrides: Partial<MicrophoneRequest> = {}): MicrophoneRequest {
  return { owner: "environment:thread", purpose: "dictation", stop: vi.fn(), ...overrides };
}

const STORE_KEY = Symbol.for("t3code.voice-input.microphone");

describe("microphone leases", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("lends the microphone to one holder at a time and publishes who holds it", async () => {
    const microphone = createMicrophone();
    const listener = vi.fn();
    const unsubscribe = microphone.subscribe(listener);

    const lease = microphone.acquire(request({ purpose: "mic-test", owner: "settings" }));
    if ("busy" in lease) throw new Error("expected a lease");
    expect(microphone.getSnapshot().holder).toEqual({
      owner: "settings",
      purpose: "mic-test",
      releasing: false,
    });
    expect(microphone.acquire(request())).toEqual({
      busy: { owner: "settings", purpose: "mic-test", releasing: false },
    });

    lease.release();
    lease.release();
    await lease.released;
    expect(microphone.getSnapshot().holder).toBeNull();
    expect(listener).toHaveBeenCalledTimes(2);
    unsubscribe();
    expect("busy" in microphone.acquire(request())).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("takes the microphone over by stopping its holder", async () => {
    const microphone = createMicrophone();
    const holder = microphone.acquire(request({ stop: () => holderLease().release() }));
    const holderLease = () => {
      if ("busy" in holder) throw new Error("expected a lease");
      return holder;
    };

    await expect(microphone.takeOver()).resolves.toEqual({ forced: null });
    expect(microphone.getSnapshot().holder).toBeNull();
  });

  it("waits for a releasing holder without stopping it again", async () => {
    const microphone = createMicrophone();
    const stop = vi.fn();
    const lease = microphone.acquire(request({ stop }));
    if ("busy" in lease) throw new Error("expected a lease");
    lease.markReleasing();
    expect(microphone.getSnapshot().holder?.releasing).toBe(true);

    const takingOver = microphone.takeOver();
    lease.release();
    await expect(takingOver).resolves.toEqual({ forced: null });
    expect(stop).not.toHaveBeenCalled();
  });

  it("force-releases a holder that never releases, and its late release frees nothing", async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const microphone = createMicrophone({ takeOverLimitMs: 2_000 });
    const stuck = microphone.acquire(request({ owner: "stuck" }));
    if ("busy" in stuck) throw new Error("expected a lease");

    const takingOver = microphone.takeOver();
    await vi.advanceTimersByTimeAsync(1_999);
    expect(microphone.getSnapshot().holder?.owner).toBe("stuck");
    await vi.advanceTimersByTimeAsync(1);
    await expect(takingOver).resolves.toEqual({
      forced: { owner: "stuck", purpose: "dictation", releasing: true },
    });
    expect(warn).toHaveBeenCalledOnce();
    await stuck.released;

    const next = microphone.acquire(request({ owner: "next" }));
    stuck.release();
    expect("busy" in next).toBe(false);
    expect(microphone.getSnapshot().holder?.owner).toBe("next");
    warn.mockRestore();
  });

  it("keeps one window store across module re-evaluation and releases it on pagehide", async () => {
    const window = new EventTarget();
    vi.stubGlobal("window", window);
    Reflect.deleteProperty(globalThis, STORE_KEY);
    try {
      vi.resetModules();
      const first = await import("./microphone.ts");
      const lease = first.microphone.acquire(request({ owner: "before reload" }));
      vi.resetModules();
      const second = await import("./microphone.ts");
      expect(second.microphone).toBe(first.microphone);
      expect(second.microphone.acquire(request())).toEqual({
        busy: { owner: "before reload", purpose: "dictation", releasing: false },
      });

      window.dispatchEvent(new Event("pagehide"));
      expect(second.microphone.getSnapshot().holder).toBeNull();
      if ("busy" in lease) throw new Error("expected a lease");
      await lease.released;
    } finally {
      Reflect.deleteProperty(globalThis, STORE_KEY);
    }
  });

  it("works without a window, as on mobile", async () => {
    Reflect.deleteProperty(globalThis, STORE_KEY);
    try {
      vi.resetModules();
      const { microphone } = await import("./microphone.ts");
      const lease = microphone.acquire(request());
      expect("busy" in lease).toBe(false);
      microphone.releaseAll();
      expect(microphone.getSnapshot().holder).toBeNull();
    } finally {
      Reflect.deleteProperty(globalThis, STORE_KEY);
    }
  });
});
