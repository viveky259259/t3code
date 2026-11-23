// Provider list as a client sees it (section 14.2, 14.4). Keys stay on the
// T3 server; a phone or remote browser gets only whether a key exists.

import type { ProviderCapabilities, VoiceProfile, VoiceProviderConfig } from "./types.ts";

export type PublicProvider = {
  id: string;
  label: string;
  adapter: VoiceProviderConfig["adapter"];
  model?: string;
  roles: VoiceProviderConfig["roles"];
  capabilities: ProviderCapabilities;
  hasKey: boolean;
  /** A provider without a key is listed but can't be chosen (local ones need none). */
  selectable: boolean;
};

/** What `GET /api/voice/providers` returns for providers: never a key or a key reference. */
export function publicProviders(
  configs: readonly VoiceProviderConfig[],
  capabilities: Readonly<Record<string, ProviderCapabilities>>,
): PublicProvider[] {
  return configs.map((config) => {
    const caps = capabilities[config.id] ?? { location: "cloud" };
    const hasKey = config.key !== undefined;
    const entry: PublicProvider = {
      id: config.id,
      label: config.label,
      adapter: config.adapter,
      roles: [...config.roles],
      capabilities: caps,
      hasKey,
      selectable: hasKey || caps.location === "local",
    };
    if (config.model !== undefined) entry.model = config.model;
    return entry;
  });
}

/** A profile can be chosen when every provider it uses is listed and selectable. */
export function profileSelectable(
  profile: VoiceProfile,
  providers: readonly PublicProvider[],
): boolean {
  const ok = (id: string, role: "stt" | "tts") =>
    providers.some((p) => p.id === id && p.selectable && p.roles.includes(role));
  return (
    ok(profile.stt.providerId, "stt") && (profile.tts === null || ok(profile.tts.providerId, "tts"))
  );
}
