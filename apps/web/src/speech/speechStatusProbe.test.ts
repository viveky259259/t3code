import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createSpeechStatusProbes, SpeechStatusProbeTimeout } from "./speechStatusProbe";

type Key = { readonly id: string };

function deferredRun() {
  const calls: Array<{
    readonly key: Key;
    readonly signal: AbortSignal;
    readonly resolve: (value: string) => void;
    readonly reject: (error: unknown) => void;
  }> = [];
  const run = (key: Key, signal: AbortSignal) =>
    new Promise<string>((resolve, reject) => {
      calls.push({ key, signal, resolve, reject });
    });
  return { run, calls };
}

function abortedWith(signal: AbortSignal) {
  const controller = new AbortController();
  controller.abort();
  return { signal, aborted: controller.signal };
}

describe("createSpeechStatusProbes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shares one request between waiters and reuses its answer", async () => {
    const { run, calls } = deferredRun();
    const probe = createSpeechStatusProbes({ run, limitMs: 1_000 });
    const key = { id: "a" };

    const first = probe(key);
    const second = probe(key);
    expect(calls).toHaveLength(1);
    calls[0]!.resolve("ready");

    await expect(first).resolves.toBe("ready");
    await expect(second).resolves.toBe("ready");
    await expect(probe(key)).resolves.toBe("ready");
    expect(calls).toHaveLength(1);
  });

  it("starts a new request on refresh", async () => {
    const { run, calls } = deferredRun();
    const probe = createSpeechStatusProbes({ run, limitMs: 1_000 });
    const key = { id: "a" };

    const first = probe(key);
    calls[0]!.resolve("old");
    await first;
    const refreshed = probe(key, { refresh: true });
    expect(calls).toHaveLength(2);
    calls[1]!.resolve("new");

    await expect(refreshed).resolves.toBe("new");
    await expect(probe(key)).resolves.toBe("new");
  });

  it("lets one waiter give up without failing the others", async () => {
    const { run, calls } = deferredRun();
    const probe = createSpeechStatusProbes({ run, limitMs: 1_000 });
    const key = { id: "a" };
    const leaving = new AbortController();

    const gone = probe(key, { signal: leaving.signal });
    const staying = probe(key);
    leaving.abort();

    await expect(gone).rejects.toMatchObject({ name: "AbortError" });
    expect(calls[0]!.signal.aborted).toBe(false);
    calls[0]!.resolve("ready");
    await expect(staying).resolves.toBe("ready");
  });

  it("aborts the request once its last waiter gives up, and the next caller starts afresh", async () => {
    const { run, calls } = deferredRun();
    const probe = createSpeechStatusProbes({ run, limitMs: 1_000 });
    const key = { id: "a" };
    const first = new AbortController();
    const second = new AbortController();

    const a = probe(key, { signal: first.signal });
    const b = probe(key, { signal: second.signal });
    first.abort();
    expect(calls[0]!.signal.aborted).toBe(false);
    second.abort();

    await expect(a).rejects.toMatchObject({ name: "AbortError" });
    await expect(b).rejects.toMatchObject({ name: "AbortError" });
    expect(calls[0]!.signal.aborted).toBe(true);
    void probe(key);
    expect(calls).toHaveLength(2);
  });

  it("gives up on a request that never answers, and does not reuse it", async () => {
    const { run, calls } = deferredRun();
    const probe = createSpeechStatusProbes({ run, limitMs: 1_000 });
    const key = { id: "a" };

    const waiting = probe(key);
    const settled = expect(waiting).rejects.toBeInstanceOf(SpeechStatusProbeTimeout);
    await vi.advanceTimersByTimeAsync(1_000);
    await settled;
    expect(calls[0]!.signal.aborted).toBe(true);

    void probe(key);
    expect(calls).toHaveLength(2);
  });

  it("does not reuse a failed request", async () => {
    const { run, calls } = deferredRun();
    const probe = createSpeechStatusProbes({ run, limitMs: 1_000 });
    const key = { id: "a" };

    const waiting = probe(key);
    calls[0]!.reject(new Error("offline"));
    await expect(waiting).rejects.toThrow("offline");

    void probe(key);
    expect(calls).toHaveLength(2);
  });

  it("rejects at once for a signal that is already aborted, without a request", async () => {
    const { run, calls } = deferredRun();
    const probe = createSpeechStatusProbes({ run, limitMs: 1_000 });
    const { aborted } = abortedWith(new AbortController().signal);

    await expect(probe({ id: "a" }, { signal: aborted })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(calls).toHaveLength(0);
  });

  it("keeps a settled answer when its waiter aborts later", async () => {
    const { run, calls } = deferredRun();
    const probe = createSpeechStatusProbes({ run, limitMs: 1_000 });
    const key = { id: "a" };
    const controller = new AbortController();

    const waiting = probe(key, { signal: controller.signal });
    calls[0]!.resolve("ready");
    await expect(waiting).resolves.toBe("ready");
    controller.abort();

    await expect(probe(key)).resolves.toBe("ready");
    expect(calls).toHaveLength(1);
  });
});
