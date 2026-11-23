// Test 35: a remote client sees key status from the server; no key reaches it.

import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import { profileSelectable, publicProviders } from "./providers.ts";
import type { VoiceProviderConfig } from "./types.ts";
import { LOCAL_PROFILE } from "./types.ts";
import { OPENAI } from "./testing/sim.ts";

const configs: VoiceProviderConfig[] = [
  { id: "local", label: "This Mac", adapter: "local", roles: ["stt"] },
  {
    id: "kokoro-local",
    label: "Kokoro",
    adapter: "openai-compatible",
    baseUrl: "http://127.0.0.1:8880",
    roles: ["tts"],
  },
  {
    id: "openai",
    label: "OpenAI",
    adapter: "openai-compatible",
    model: "gpt-transcribe",
    key: { secretRef: "vault:openai" },
    roles: ["stt", "tts"],
  },
  { id: "groq", label: "Groq", adapter: "openai-compatible", roles: ["stt"] },
];
const caps = {
  local: {
    location: "local" as const,
    stt: { mode: "streaming" as const, endpointing: "client" as const, languages: "any" as const },
  },
  "kokoro-local": { location: "local" as const },
  openai: { location: "cloud" as const },
  groq: { location: "cloud" as const },
};

describe("provider list for clients (test 35)", () => {
  it("shows whether a key exists, never the key or its reference", () => {
    const list = publicProviders(configs, caps);
    const json = JSON.stringify(list);
    NodeAssert.ok(!json.includes("vault:openai"));
    NodeAssert.ok(!json.includes("secretRef"));
    NodeAssert.ok(!json.includes("baseUrl"));
    NodeAssert.deepEqual(
      list.map((p) => [p.id, p.hasKey, p.selectable]),
      [
        ["local", false, true],
        ["kokoro-local", false, true],
        ["openai", true, true],
        ["groq", false, false],
      ],
    );
  });

  it("a provider without a key is listed but can't be chosen", () => {
    const list = publicProviders(configs, caps);
    NodeAssert.ok(profileSelectable(LOCAL_PROFILE, list));
    NodeAssert.ok(profileSelectable(OPENAI, list));
    NodeAssert.ok(!profileSelectable({ id: "Groq", stt: { providerId: "groq" }, tts: null }, list));
  });
});
