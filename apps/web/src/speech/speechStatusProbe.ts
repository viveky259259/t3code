import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { m } from "../i18n/messages";

/** How long a start waits for an environment to report its speech status. */
const SPEECH_STATUS_PROBE_LIMIT_MS = 15_000;

export class SpeechStatusProbeTimeout extends Schema.TaggedError<SpeechStatusProbeTimeout>()(
  "SpeechStatusProbeTimeout",
  { message: Schema.String },
) {}

function abortError(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("The status probe was cancelled.", "AbortError");
}

type SharedProbe<S> = {
  readonly result: Promise<S>;
  readonly abort: () => void;
  waiters: number;
  settled: boolean;
};

/**
 * Editors share one speech-status request per destination. Each caller waits with its own
 * signal, so an editor that gives up never fails another editor's wait. The request is aborted
 * once nobody waits for it, and after a time limit, so a stuck environment cannot hold every
 * editor's start. A failed or timed-out request is never reused; an answer is, until a refresh.
 */
export function createSpeechStatusProbes<K extends object, S>(options: {
  readonly run: (key: K, signal: AbortSignal) => Promise<S>;
  readonly limitMs?: number;
}) {
  const limitMs = options.limitMs ?? SPEECH_STATUS_PROBE_LIMIT_MS;
  const probes = new WeakMap<K, SharedProbe<S>>();

  function forget(key: K, probe: SharedProbe<S>): void {
    if (probes.get(key) === probe) probes.delete(key);
  }

  function begin(key: K): SharedProbe<S> {
    const controller = new AbortController();
    const result = new Promise<S>((resolve, reject) => {
      const timer = setTimeout(() => {
        controller.abort();
        reject(
          new SpeechStatusProbeTimeout({
            message: m(msg("The environment did not report its voice status in time. Try again.")),
          }),
        );
      }, limitMs);
      let request: Promise<S>;
      try {
        request = options.run(key, controller.signal);
      } catch (error) {
        request = Promise.reject(error);
      }
      request.then(resolve, reject).finally(() => clearTimeout(timer));
    });
    const probe: SharedProbe<S> = {
      result,
      abort: () => controller.abort(),
      waiters: 0,
      settled: false,
    };
    result.then(
      () => {
        probe.settled = true;
      },
      () => {
        probe.settled = true;
        forget(key, probe);
      },
    );
    probes.set(key, probe);
    return probe;
  }

  return function probeSpeechStatus(
    key: K,
    request: { readonly signal?: AbortSignal | undefined; readonly refresh?: boolean } = {},
  ): Promise<S> {
    const { signal } = request;
    if (signal?.aborted) return Promise.reject(abortError(signal));
    const shared = (request.refresh ? undefined : probes.get(key)) ?? begin(key);
    shared.waiters += 1;
    return new Promise<S>((resolve, reject) => {
      let waiting = true;
      const leave = () => {
        if (!waiting) return false;
        waiting = false;
        signal?.removeEventListener("abort", onAbort);
        shared.waiters -= 1;
        return true;
      };
      const onAbort = () => {
        if (!leave()) return;
        if (shared.waiters === 0 && !shared.settled) {
          forget(key, shared);
          shared.abort();
        }
        reject(abortError(signal!));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      shared.result.then(
        (value) => {
          if (leave()) resolve(value);
        },
        (error: unknown) => {
          if (leave()) reject(error);
        },
      );
    });
  };
}
