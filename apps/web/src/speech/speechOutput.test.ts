import { EnvironmentId, SpeechOutputError } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  prepared: {} as object | null,
  speechOutput: { source: "local", cloudProvider: "openai", customBaseUrl: "" } as Record<
    string,
    unknown
  >,
  grant: null as Record<string, unknown> | null,
  run: vi.fn(),
  speak: vi.fn((_prepared: unknown, text: string) => ({ text })),
}));

vi.mock("../state/session", () => ({
  readPreparedConnection: () => mocks.prepared,
  usePreparedConnection: () => ({ _tag: "None" }),
}));
vi.mock("../state/environments", () => ({
  readEnvironment: () => ({ serverConfig: { settings: { speechOutput: mocks.speechOutput } } }),
  useEnvironment: () => null,
}));
vi.mock("./voiceConsent", () => ({
  readSpeechOutputGrant: () => mocks.grant,
  useSpeechOutputGrant: () => mocks.grant,
}));
vi.mock("./runEnvironmentSpeech", () => ({ runEnvironmentSpeech: mocks.run }));
vi.mock("@t3tools/client-runtime/voice-input", () => ({
  speakEnvironmentText: mocks.speak,
  getEnvironmentVoiceModels: vi.fn(),
}));
vi.mock("../hooks/useSettings", () => ({ useClientSettings: () => ({}) }));
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));

const { synthesizeSpeech, SpeechOutputFailure } = await import("./speechOutput");

const environmentId = EnvironmentId.make("env-1");
const speak = (text = "Tests pass.", signal = new AbortController().signal) =>
  synthesizeSpeech({ environmentId, text, signal });

beforeEach(() => {
  mocks.prepared = {};
  mocks.speechOutput = { source: "local", cloudProvider: "openai", customBaseUrl: "" };
  mocks.grant = null;
  mocks.run.mockReset();
  mocks.speak.mockClear();
});

describe("synthesizeSpeech", () => {
  it("returns the environment's WAV as its own ArrayBuffer", async () => {
    const wav = Uint8Array.from([82, 73, 70, 70]);
    mocks.run.mockResolvedValue(wav);
    const result = await speak("Run npm test?");
    expect(result.mimeType).toBe("audio/wav");
    expect([...new Uint8Array(result.audio)]).toEqual([...wav]);
    expect(mocks.speak.mock.calls[0]?.[1]).toBe("Run npm test?");
  });

  it("fails without a connection", async () => {
    mocks.prepared = null;
    await expect(speak()).rejects.toMatchObject({ reason: "no-connection" });
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it("sends nothing to a cloud voice this device hasn't allowed", async () => {
    mocks.speechOutput = { source: "cloud", cloudProvider: "custom", customBaseUrl: "http://a/v1" };
    await expect(speak()).rejects.toMatchObject({ reason: "consent" });
    // A grant for another service doesn't count.
    mocks.grant = { environmentId, provider: "custom", baseUrl: "http://b/v1" };
    await expect(speak()).rejects.toMatchObject({ reason: "consent" });
    expect(mocks.run).not.toHaveBeenCalled();
    mocks.grant = { environmentId, provider: "custom", baseUrl: "http://a/v1" };
    mocks.run.mockResolvedValue(new Uint8Array(4));
    await expect(speak()).resolves.toMatchObject({ mimeType: "audio/wav" });
  });

  it("keeps the server's reason", async () => {
    mocks.run.mockRejectedValue(new SpeechOutputError({ reason: "missing-voice" }));
    const error = await speak().catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(SpeechOutputFailure);
    expect(error).toMatchObject({ reason: "missing-voice" });
    mocks.run.mockRejectedValue(new Error("socket closed"));
    await expect(speak()).rejects.toMatchObject({ reason: "unavailable" });
  });

  it("rejects with the abort reason once aborted", async () => {
    const controller = new AbortController();
    const reason = new Error("barged in");
    mocks.run.mockImplementation(async () => {
      controller.abort(reason);
      throw new Error("interrupted");
    });
    await expect(speak("hi", controller.signal)).rejects.toBe(reason);
    await expect(speak("hi", controller.signal)).rejects.toBe(reason);
    expect(mocks.run).toHaveBeenCalledTimes(1);
  });
});
