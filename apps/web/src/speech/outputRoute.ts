// Revision 6 (section 14.8, T38): where T3's voice plays. Auto reads the output
// device's name; anything it can't recognise counts as speakers, so barge-in stays
// off unless we're fairly sure the sound is in your ears (I4).

import type { OutputRoute } from "@t3tools/client-runtime/voice-loop";

export type OutputRouteSetting = "auto" | "headphones" | "speakers";

const HEADPHONE_NAMES =
  /\b(?:head ?phones?|headset|ear ?phones?|ear ?buds?|airpods|buds\d?|beats|bose qc\w*|pixel buds|galaxy buds\w*|jabra|sennheiser momentum)\b|\b(?:wh|wf)-1000xm\d/i;

/** The route for a setting and the current default output device's name. */
export function resolveOutputRoute(
  setting: OutputRouteSetting,
  deviceLabel: string | null,
): OutputRoute {
  if (setting === "headphones") return "headphones";
  if (setting === "speakers") return "speakers";
  return deviceLabel !== null && HEADPHONE_NAMES.test(deviceLabel) ? "headphones" : "speakers";
}

/** The default output device's name, when the browser tells us (labels need mic permission). */
async function defaultOutputLabel(): Promise<string | null> {
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const outputs = devices.filter((device) => device.kind === "audiooutput");
    const chosen = outputs.find((device) => device.deviceId === "default") ?? outputs[0];
    return chosen?.label ? chosen.label : null;
  } catch {
    return null;
  }
}

/** Calls `onRoute` now and whenever the devices change; returns a stop function. */
export function watchOutputRoute(
  setting: OutputRouteSetting,
  onRoute: (route: OutputRoute) => void,
): () => void {
  let stopped = false;
  const check = () => {
    void defaultOutputLabel().then((label) => {
      if (!stopped) onRoute(resolveOutputRoute(setting, label));
    });
  };
  check();
  const media = typeof navigator === "undefined" ? undefined : navigator.mediaDevices;
  media?.addEventListener?.("devicechange", check);
  return () => {
    stopped = true;
    media?.removeEventListener?.("devicechange", check);
  };
}
