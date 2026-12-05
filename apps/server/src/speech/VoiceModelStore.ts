// @effect-diagnostics nodeBuiltinImport:off - Effect has no incremental digest.
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type { HttpClientError } from "effect/http";
import { HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type { PlatformError } from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import type { VoiceFiles } from "./voiceNative.ts";
import { lexiconsFor, type CatalogVoice, type VoiceModel } from "./voices.ts";

export class VoiceModelDownloadError extends Schema.TaggedError<VoiceModelDownloadError>()(
  "VoiceModelDownloadError",
  {
    modelId: Schema.String,
    reason: Schema.Literals(["status", "range", "size", "verification", "extract", "layout"]),
    status: Schema.optional(Schema.Number),
  },
) {
  override get message(): string {
    return `Voice download failed: ${this.reason}${this.status === undefined ? "" : ` ${this.status}`}.`;
  }
}

type VoiceModelDownloadProgress = {
  readonly onProgress?: (downloaded: number) => void;
  readonly onVerificationStart?: () => void;
};

export class VoiceModelStore extends Context.Service<
  VoiceModelStore,
  {
    /** Cheap: reads the marker written after the archive's SHA-256 matched and it unpacked. */
    readonly isInstalled: (model: VoiceModel) => Effect.Effect<boolean>;
    /** Paths the voice worker loads for this voice, once the model is installed. */
    readonly files: (
      model: VoiceModel,
      voice: CatalogVoice,
    ) => Effect.Effect<VoiceFiles | undefined>;
    readonly download: (
      model: VoiceModel,
      progress?: VoiceModelDownloadProgress,
    ) => Effect.Effect<
      void,
      | VoiceModelDownloadError
      | PlatformError
      | HttpClientError.HttpClientError
      | ProcessRunner.ProcessRunError
    >;
    readonly remove: (model: VoiceModel) => Effect.Effect<void, PlatformError>;
  }
>()("t3/speech/VoiceModelStore") {}

const DOWNLOAD_ATTEMPTS = 3;
const MARKER = ".t3-verified";
const LEFTOVER = /\.(part|staging)$/;

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const http = yield* HttpClient.HttpClient;
  const random = yield* SecureRandom.SecureRandom;
  const processes = yield* ProcessRunner.ProcessRunner;
  const config = yield* ServerConfig.ServerConfig;
  const directory = path.join(config.stateDir, "speech", "voices");
  // The server owns this folder; no download can be running before the store opens.
  for (const name of yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))) {
    if (LEFTOVER.test(name))
      yield* fs
        .remove(path.join(directory, name), { recursive: true, force: true })
        .pipe(Effect.ignore);
  }
  const modelDirectory = (model: VoiceModel) => path.join(directory, model.id);
  const statFile = (file: string) => fs.stat(file).pipe(Effect.orElseSucceed(() => undefined));

  const isInstalled = (model: VoiceModel) =>
    fs.readFileString(path.join(modelDirectory(model), MARKER)).pipe(
      Effect.map((marker) => marker.trim() === model.sha256),
      Effect.orElseSucceed(() => false),
    );

  const digestMatches = Effect.fn("VoiceModelStore.digest")(
    function* (model: VoiceModel, file: string) {
      const hash = NodeCrypto.createHash("sha256");
      yield* fs
        .stream(file)
        .pipe(Stream.runForEach((chunk) => Effect.sync(() => void hash.update(chunk))));
      return hash.digest("hex") === model.sha256;
    },
    Effect.orElseSucceed(() => false),
  );

  const fetchInto = Effect.fn("VoiceModelStore.fetch")(function* (
    model: VoiceModel,
    partialPath: string,
    offset: number,
    onProgress?: (downloaded: number) => void,
  ) {
    const request = HttpClientRequest.get(model.url).pipe(
      offset > 0 ? HttpClientRequest.setHeader("Range", `bytes=${offset}-`) : (r) => r,
    );
    const response = yield* http.execute(request);
    const resumed = offset > 0 && response.status === 206;
    if (!resumed && response.status !== 200)
      return yield* new VoiceModelDownloadError({
        modelId: model.id,
        reason: "status",
        status: response.status,
      });
    if (resumed) {
      const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers["content-range"] ?? "");
      if (
        !range ||
        Number(range[1]) !== offset ||
        Number(range[2]) !== model.size - 1 ||
        Number(range[3]) !== model.size
      )
        return yield* new VoiceModelDownloadError({ modelId: model.id, reason: "range" });
    }
    const start = resumed ? offset : 0;
    const contentLength = response.headers["content-length"];
    if (
      contentLength !== undefined &&
      Number.isFinite(Number(contentLength)) &&
      Number(contentLength) !== model.size - start
    )
      return yield* new VoiceModelDownloadError({ modelId: model.id, reason: "size" });
    let downloaded = start;
    onProgress?.(downloaded);
    yield* response.stream.pipe(
      Stream.tap((chunk) => {
        downloaded += chunk.byteLength;
        if (downloaded > model.size)
          return Effect.fail(new VoiceModelDownloadError({ modelId: model.id, reason: "size" }));
        onProgress?.(downloaded);
        return Effect.void;
      }),
      Stream.run(fs.sink(partialPath, { flag: resumed ? "a" : "w", mode: 0o600 })),
    );
    return downloaded;
  });

  const unpack = Effect.fn("VoiceModelStore.unpack")(function* (
    model: VoiceModel,
    archive: string,
    staging: string,
  ) {
    yield* fs.makeDirectory(staging, { recursive: true });
    // bsdtar on macOS and Windows and GNU tar on Linux all read bzip2 archives.
    const result = yield* processes.run({
      command: "tar",
      args: ["-xjf", archive, "-C", staging],
      timeout: "10 minutes",
    });
    if (result.code !== 0)
      return yield* new VoiceModelDownloadError({ modelId: model.id, reason: "extract" });
    const unpacked = path.join(staging, model.directory);
    if ((yield* statFile(unpacked))?.type !== "Directory")
      return yield* new VoiceModelDownloadError({ modelId: model.id, reason: "layout" });
    return unpacked;
  });

  const download: VoiceModelStore["Service"]["download"] = Effect.fn("VoiceModelStore.download")(
    function* (model, progress = {}) {
      yield* Effect.annotateCurrentSpan({ modelId: model.id });
      if (yield* isInstalled(model)) return;
      yield* fs.makeDirectory(directory, { recursive: true });
      const id = yield* random.uuidV4();
      const partialPath = path.join(directory, `${model.id}.${id}.part`);
      const staging = path.join(directory, `${model.id}.${id}.staging`);
      yield* Effect.gen(function* () {
        for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
          const offset = Number((yield* statFile(partialPath))?.size ?? 0);
          if (offset === model.size) break;
          // Transport and disk failures resume from the partial file; a bad response does not.
          const downloaded = yield* fetchInto(model, partialPath, offset, progress.onProgress).pipe(
            Effect.catchIf(
              (error) => attempt < DOWNLOAD_ATTEMPTS && error._tag !== "VoiceModelDownloadError",
              () => Effect.succeed(-1),
            ),
          );
          if (downloaded === model.size) break;
        }
        progress.onVerificationStart?.();
        const info = yield* statFile(partialPath);
        if (Number(info?.size) !== model.size || !(yield* digestMatches(model, partialPath)))
          return yield* new VoiceModelDownloadError({ modelId: model.id, reason: "verification" });
        const unpacked = yield* unpack(model, partialPath, staging);
        const finalDirectory = modelDirectory(model);
        yield* fs.remove(finalDirectory, { recursive: true, force: true });
        yield* fs.rename(unpacked, finalDirectory);
        yield* fs.writeFileString(path.join(finalDirectory, MARKER), model.sha256, {
          mode: 0o600,
        });
      }).pipe(
        // The archive and the staging folder are temporary whether or not the install worked.
        Effect.ensuring(
          Effect.all([
            fs.remove(partialPath, { force: true }),
            fs.remove(staging, { recursive: true, force: true }),
          ]).pipe(Effect.ignore),
        ),
      );
    },
  );

  const files: VoiceModelStore["Service"]["files"] = Effect.fn("VoiceModelStore.files")(
    function* (model, voice) {
      if (!(yield* isInstalled(model))) return undefined;
      const root = modelDirectory(model);
      const entries: readonly string[] = yield* fs
        .readDirectory(root)
        .pipe(Effect.orElseSucceed(() => []));
      const onnx = entries.includes(model.model)
        ? model.model
        : entries.find((name) => name.endsWith(".onnx"));
      const lexicons = lexiconsFor(model, voice).filter((file) => entries.includes(file));
      if (!onnx || lexicons.length === 0 || !entries.includes("voices.bin")) return undefined;
      return {
        model: path.join(root, onnx),
        voices: path.join(root, "voices.bin"),
        tokens: path.join(root, "tokens.txt"),
        lexicons: lexicons.map((file) => path.join(root, file)),
      };
    },
  );

  return VoiceModelStore.of({
    isInstalled,
    files,
    download,
    remove: Effect.fn("VoiceModelStore.remove")((model) =>
      fs.remove(modelDirectory(model), { recursive: true, force: true }),
    ),
  });
});

export const layer = Layer.effect(VoiceModelStore, make);
