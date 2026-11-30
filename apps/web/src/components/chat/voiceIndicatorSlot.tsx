import { useSyncExternalStore } from "react";

let slot: HTMLElement | null = null;
const listeners = new Set<() => void>();

function setSlot(element: HTMLElement | null) {
  slot = element;
  for (const listener of listeners) listener();
}

function registerSlot(element: HTMLDivElement) {
  setSlot(element);
  return () => {
    if (slot === element) setSlot(null);
  };
}

/** Where the voice indicator renders while a route modal makes the page behind it inert. */
export function VoiceIndicatorSlot() {
  return <div ref={registerSlot} className="contents" />;
}

export function useVoiceIndicatorSlot(): HTMLElement | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => slot,
  );
}
