// @effect-diagnostics globalTimers:off globalConsole:off - Plain client code shared by web and native, outside an Effect runtime.
/** How long a takeover waits for the holder to release before releasing it by force. */
export const MICROPHONE_TAKEOVER_LIMIT_MS = 5_000;

export type MicrophonePurpose = "dictation" | "hands-free" | "mic-test";

export type MicrophoneHolder = {
  readonly owner: string;
  readonly purpose: MicrophonePurpose;
  /** The holder has stopped and is closing the microphone; a new request waits instead of failing. */
  readonly releasing: boolean;
};

export type MicrophoneRequest = {
  readonly owner: string;
  readonly purpose: MicrophonePurpose;
  /** Stops the holder's capture so a takeover can have the microphone. */
  readonly stop: () => void;
};

export interface MicrophoneLease {
  readonly owner: string;
  readonly purpose: MicrophonePurpose;
  /** Resolves once the lease is released, by its holder or by force. */
  readonly released: Promise<void>;
  release(): void;
  markReleasing(): void;
}

export type MicrophoneSnapshot = { readonly holder: MicrophoneHolder | null };

export interface Microphone {
  acquire(request: MicrophoneRequest): MicrophoneLease | { readonly busy: MicrophoneHolder };
  /** Stops the holder, waits a bounded time for its release, then releases it by force. */
  takeOver(): Promise<{ readonly forced: MicrophoneHolder | null }>;
  releaseAll(): void;
  subscribe(listener: () => void): () => void;
  getSnapshot(): MicrophoneSnapshot;
}

type Held = {
  readonly lease: MicrophoneLease;
  readonly stop: () => void;
  releasing: boolean;
};

function settlesWithin(promise: Promise<void>, limitMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), limitMs);
    void promise.then(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

export function createMicrophone(options: { readonly takeOverLimitMs?: number } = {}): Microphone {
  const takeOverLimitMs = options.takeOverLimitMs ?? MICROPHONE_TAKEOVER_LIMIT_MS;
  const listeners = new Set<() => void>();
  let held: Held | null = null;
  let snapshot: MicrophoneSnapshot = { holder: null };

  const publish = () => {
    snapshot = {
      holder: held
        ? { owner: held.lease.owner, purpose: held.lease.purpose, releasing: held.releasing }
        : null,
    };
    for (const listener of listeners) listener();
  };

  const acquire: Microphone["acquire"] = (request) => {
    if (snapshot.holder) return { busy: snapshot.holder };
    let resolveReleased!: () => void;
    const released = new Promise<void>((resolve) => {
      resolveReleased = resolve;
    });
    let done = false;
    const lease: MicrophoneLease = {
      owner: request.owner,
      purpose: request.purpose,
      released,
      release() {
        if (done) return;
        done = true;
        resolveReleased();
        if (held?.lease !== lease) return;
        held = null;
        publish();
      },
      markReleasing() {
        if (held?.lease !== lease || held.releasing) return;
        held.releasing = true;
        publish();
      },
    };
    held = { lease, stop: request.stop, releasing: false };
    publish();
    return lease;
  };

  return {
    acquire,
    async takeOver() {
      const target = held;
      if (!target) return { forced: null };
      if (!target.releasing) {
        target.lease.markReleasing();
        try {
          target.stop();
        } catch {}
      }
      if (await settlesWithin(target.lease.released, takeOverLimitMs)) return { forced: null };
      const forced = { owner: target.lease.owner, purpose: target.lease.purpose, releasing: true };
      console.warn(
        `[voice-input] ${forced.owner} (${forced.purpose}) did not release the microphone within ${takeOverLimitMs} ms; released it by force.`,
      );
      target.lease.release();
      return { forced };
    },
    releaseAll() {
      held?.lease.release();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => snapshot,
  };
}

const STORE_KEY = Symbol.for("t3code.voice-input.microphone");

function windowMicrophone(): Microphone {
  const scope = globalThis as typeof globalThis & { [STORE_KEY]?: Microphone };
  const existing = scope[STORE_KEY];
  if (existing) return existing;
  const created = createMicrophone();
  // React Native defines `window` without DOM events.
  if (typeof window !== "undefined" && typeof window.addEventListener === "function")
    window.addEventListener("pagehide", () => created.releaseAll());
  scope[STORE_KEY] = created;
  return created;
}

/** The one microphone of this window; a hot-reloaded module finds the same store. */
export const microphone: Microphone = windowMicrophone();
