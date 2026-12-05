// @effect-diagnostics nodeBuiltinImport:off globalTimers:off - native synthesis runs in a killable child process outside the Effect runtime.
import * as NodeChildProcess from "node:child_process";
import * as NodeSea from "node:sea";

import { normalizeSpeechText } from "./speechText.ts";

// The worker evaluates this source; it loads sherpa-onnx-node from disk so Node SEA and Electron's
// unpacked ASAR can reach the native addon and its libraries.
const loaderEntry = `
  const { createRequire, findPackageJSON } = await import("node:module");
  const { dirname, join } = await import("node:path");
  const packagePath = findPackageJSON("sherpa-onnx-node", baseUrl);
  if (!packagePath) throw new Error("The voice package is unavailable.");
  const sherpa = createRequire(packagePath)(join(dirname(packagePath), "sherpa-onnx.js"));
`;

const workerEntry = `
const normalizeSpeechText = ${normalizeSpeechText.toString()};
const { readFileSync } = await import("node:fs");
let tts;
let known = new Set();
const reply = (message) => process.send({ type: "t3-voice-reply", ...message });
process.on("message", async (message) => {
  try {
    if (message.kind === "load") {
      tts = await sherpa.OfflineTts.createAsync({
        model: {
          kokoro: {
            model: message.model,
            voices: message.voices,
            tokens: message.tokens,
            lexicon: message.lexicons.join(","),
          },
          numThreads: message.threads,
          provider: "cpu",
          debug: 0,
        },
        maxNumSentences: 1,
      });
      known = new Set();
      for (const file of message.lexicons) {
        for (const line of readFileSync(file, "utf8").split("\\n")) {
          const space = line.indexOf(" ");
          if (space > 0) known.add(line.slice(0, space).toLowerCase());
        }
      }
      reply({ ok: true, sampleRate: tts.sampleRate });
    } else if (message.kind === "speak") {
      if (!tts) throw new Error("No voice is loaded.");
      const text = normalizeSpeechText(message.text, (word) => known.has(word));
      const audio = text
        ? // Electron's V8 forbids external buffers, so the engine must copy the audio out.
          await tts.generateAsync({ text, sid: message.sid, speed: message.speed, enableExternalBuffer: false })
        : { samples: new Float32Array(0), sampleRate: tts.sampleRate };
      reply({ ok: true, samples: audio.samples, sampleRate: audio.sampleRate });
    }
  } catch (error) {
    reply({ ok: false, error: error instanceof Error ? error.stack ?? error.message : String(error) });
  }
});
process.on("disconnect", () => process.kill(process.pid, "SIGKILL"));
`;

export async function runVoiceWorker() {
  if (!process.send) throw new Error("Voice workers require an IPC channel.");
  const run = new Function("baseUrl", `return (async () => {${loaderEntry}${workerEntry}})();`) as (
    baseUrl: string,
  ) => Promise<void>;
  await run(import.meta.url);
}

function voiceWorkerArgs() {
  if (NodeSea.isSea()) return ["__voice-worker"];
  return [
    "--input-type=module",
    "-e",
    `const baseUrl = ${JSON.stringify(import.meta.url)};${loaderEntry}${workerEntry}`,
  ];
}

type Reply = {
  readonly type: "t3-voice-reply";
  readonly ok: boolean;
  readonly error?: string;
  readonly sampleRate?: number;
  readonly samples?: Float32Array;
};

export type VoiceFiles = {
  readonly model: string;
  readonly voices: string;
  readonly tokens: string;
  readonly lexicons: readonly string[];
};

export type LoadedVoice = {
  readonly sampleRate: number;
  readonly speak: (
    text: string,
    sid: number,
    speed: number,
  ) => Promise<{ samples: Float32Array; sampleRate: number }>;
  readonly dispose: () => Promise<void>;
};

/** Loads a voice model in an isolated process; one request at a time. */
export async function loadVoice(
  files: VoiceFiles,
  signal: AbortSignal,
  threads = 4,
): Promise<LoadedVoice> {
  signal.throwIfAborted();
  const child = NodeChildProcess.spawn(process.execPath, voiceWorkerArgs(), {
    // The engine logs every word it skips; keep that out of the server log.
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    serialization: "advanced",
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  });
  let stopped = false;
  let pending: ReturnType<typeof Promise.withResolvers<Reply>> | undefined;
  const exited = Promise.withResolvers<void>();
  const fail = (error: Error) => {
    stopped = true;
    pending?.reject(error);
    pending = undefined;
  };
  child.on("error", (error) => {
    fail(error);
    exited.resolve();
  });
  child.on("exit", (code, exitSignal) => {
    fail(new Error(`Voice process exited (${exitSignal ?? code}).`));
    signal.removeEventListener("abort", stop);
    exited.resolve();
  });
  child.on("message", (message: unknown) => {
    if (
      typeof message !== "object" ||
      message === null ||
      !("type" in message) ||
      message.type !== "t3-voice-reply"
    )
      return;
    const reply = message as Reply;
    const request = pending;
    pending = undefined;
    if (reply.ok) request?.resolve(reply);
    else request?.reject(new Error(reply.error ?? "Voice synthesis failed."));
  });
  function stop() {
    fail(new Error("Voice process stopped."));
    child.kill("SIGKILL");
  }
  signal.addEventListener("abort", stop, { once: true });
  if (signal.aborted) stop();
  const send = (message: object) => {
    if (stopped) return Promise.reject(new Error("Voice process stopped."));
    if (pending) return Promise.reject(new Error("Voice process is busy."));
    const request = Promise.withResolvers<Reply>();
    pending = request;
    child.send(message, (error) => {
      if (error) {
        request.reject(error);
        if (pending === request) pending = undefined;
      }
    });
    return request.promise;
  };
  const dispose = async () => {
    stop();
    await exited.promise;
  };
  let loaded: Reply;
  try {
    loaded = await send({ kind: "load", ...files, threads });
  } catch (error) {
    await dispose();
    throw error;
  }
  return {
    sampleRate: loaded.sampleRate ?? 24_000,
    speak: async (text, sid, speed) => {
      const result = await send({ kind: "speak", text, sid, speed });
      if (!(result.samples instanceof Float32Array) || typeof result.sampleRate !== "number")
        throw new Error("Invalid voice process response.");
      return { samples: result.samples, sampleRate: result.sampleRate };
    },
    dispose,
  };
}
