// @effect-diagnostics nodeBuiltinImport:off - builds a real bzip2 tar fixture with the system tar.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeCrypto from "node:crypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as VoiceModelStore from "./VoiceModelStore.ts";
import { RECOMMENDED_VOICE_MODEL, resolveVoice, type VoiceModel } from "./voices.ts";

/** A small archive laid out like a sherpa-onnx Kokoro release. */
function makeArchive() {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "voice-fixture-"));
  const folder = NodePath.join(root, "fixture-voice");
  NodeFS.mkdirSync(folder);
  for (const name of [
    "model.int8.onnx",
    "voices.bin",
    "tokens.txt",
    "lexicon-us-en.txt",
    "lexicon-zh.txt",
  ])
    NodeFS.writeFileSync(NodePath.join(folder, name), `fixture ${name}\n`);
  const archive = NodePath.join(root, "fixture.tar.bz2");
  NodeChildProcess.execFileSync("tar", ["-cjf", archive, "-C", root, "fixture-voice"]);
  const bytes = new Uint8Array(NodeFS.readFileSync(archive));
  NodeFS.rmSync(root, { recursive: true, force: true });
  return bytes;
}

const archive = makeArchive();
const fixtureModel = (sha256: string): VoiceModel => ({
  ...RECOMMENDED_VOICE_MODEL,
  id: "fixture-voice",
  url: "https://voices.test/fixture.tar.bz2",
  size: archive.byteLength,
  sha256,
  directory: "fixture-voice",
  model: "model.int8.onnx",
});
const realSha = NodeCrypto.createHash("sha256").update(archive).digest("hex");

const harness = Effect.gen(function* () {
  const requests: HttpClientRequest.HttpClientRequest[] = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push(request);
      return HttpClientResponse.fromWeb(
        request,
        new Response(archive, {
          status: 200,
          headers: { "content-length": String(archive.byteLength) },
        }),
      );
    }),
  );
  const store = yield* VoiceModelStore.VoiceModelStore.pipe(
    Effect.provide(
      VoiceModelStore.layer.pipe(
        Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
        Layer.provide(ProcessRunner.layer),
      ),
    ),
  );
  const config = yield* ServerConfig.ServerConfig;
  const path = yield* Path.Path;
  return {
    store,
    requests,
    fs: yield* FileSystem.FileSystem,
    voicesDirectory: path.join(config.stateDir, "speech", "voices"),
  };
});

const dependencies = ServerConfig.layerTest("/tmp", { prefix: "voice-model-store-" }).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer)),
);

it.effect("downloads, verifies and unpacks a voice, then removes it", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    const model = fixtureModel(realSha);
    const voice = resolveVoice(model, "");
    expect(yield* h.store.isInstalled(model)).toBe(false);
    expect(yield* h.store.files(model, voice)).toBeUndefined();

    const progress: number[] = [];
    yield* h.store.download(model, { onProgress: (downloaded) => progress.push(downloaded) });
    expect(h.requests.map((request) => request.url)).toEqual([model.url]);
    expect(progress.at(-1)).toBe(archive.byteLength);
    expect(yield* h.store.isInstalled(model)).toBe(true);
    const files = yield* h.store.files(model, voice);
    expect(files?.model).toMatch(/fixture-voice[/\\]model\.int8\.onnx$/);
    expect(files?.lexicons.map((file) => file.split(/[/\\]/).at(-1))).toEqual([
      "lexicon-us-en.txt",
      "lexicon-zh.txt",
    ]);
    // Nothing temporary is left beside the installed voice.
    expect(yield* h.fs.readDirectory(h.voicesDirectory)).toEqual(["fixture-voice"]);

    // Installed voices are not fetched again.
    yield* h.store.download(model);
    expect(h.requests).toHaveLength(1);

    yield* h.store.remove(model);
    expect(yield* h.store.isInstalled(model)).toBe(false);
  }).pipe(Effect.provide(dependencies)),
);

it.effect("refuses an archive whose hash doesn't match and keeps nothing", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    const model = fixtureModel("0".repeat(64));
    const error = yield* Effect.flip(h.store.download(model));
    expect(error).toMatchObject({ _tag: "VoiceModelDownloadError", reason: "verification" });
    expect(yield* h.store.isInstalled(model)).toBe(false);
    expect(yield* h.fs.readDirectory(h.voicesDirectory)).toEqual([]);
  }).pipe(Effect.provide(dependencies)),
);

it.effect("reports an archive that unpacks to an unexpected folder", () =>
  Effect.gen(function* () {
    const h = yield* harness;
    const model = { ...fixtureModel(realSha), directory: "somewhere-else" };
    const error = yield* Effect.flip(h.store.download(model));
    expect(error).toMatchObject({ _tag: "VoiceModelDownloadError", reason: "layout" });
    expect(yield* h.fs.readDirectory(h.voicesDirectory)).toEqual([]);
  }).pipe(Effect.provide(dependencies)),
);
