import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  cancelEnvironmentVoiceModelDownload,
  downloadEnvironmentVoiceModel,
  getEnvironmentVoiceModels,
  getSpeechOutputKeys,
  removeEnvironmentVoiceModel,
  setSpeechOutputCustomKey,
} from "@t3tools/client-runtime/voice-input";
import {
  AuthSettingsWriteScope,
  type EnvironmentVoiceModel,
  type EnvironmentVoiceModels,
  SPEECH_OUTPUT_OPENAI_MODELS,
  SPEECH_OUTPUT_OPENAI_VOICES,
  type SpeechOutputRoute,
  type SpeechOutputSettings as SpeechOutputSettingsValue,
} from "@t3tools/contracts";
import { DownloadIcon, PlayIcon, Trash2Icon, XIcon } from "lucide-react";
import { T, useGT } from "gt-react";
import * as Option from "effect/Option";
import { useEffect, useState } from "react";

import { updateClientSettings, useClientSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { runEnvironmentSpeech } from "../../speech/runEnvironmentSpeech";
import { notifySpeechOutputChanged, synthesizeSpeech } from "../../speech/speechOutput";
import { chooseSpeechOutputGrant, useSpeechOutputGrant } from "../../speech/voiceConsent";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useOptionalSettingsScope } from "./SettingsScopeContext";
import { useScopedSettings, useUpdateScopedSettings } from "./useScopedSettings";

type Choice = "off" | "local" | "openai" | "custom";
const SPEEDS = [0.75, 1, 1.25, 1.5] as const;
const PREVIEW_TEXT = "Done. Changed three files. Tests pass.";
const formatSize = (bytes: number) => `${Math.round(bytes / 1024 / 1024)} MB`;

const choiceOf = (output: SpeechOutputSettingsValue): Choice =>
  output.source === "cloud" ? output.cloudProvider : output.source;

/** Settings › Voice › Speech output (T3-VOICE-LOOP.md revision 6, section 14.8). */
export function SpeechOutputSettings() {
  const gt = useGT();
  const scope = useOptionalSettingsScope();
  const environmentId = scope?.environment?.environmentId ?? null;
  const settings = useScopedSettings();
  const update = useUpdateScopedSettings();
  const client = useClientSettings();
  const output = settings.speechOutput;
  const choice = choiceOf(output);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const connection = Option.getOrNull(usePreparedConnection(environmentId));
  const grant = useSpeechOutputGrant();
  const [catalog, setCatalog] = useState<EnvironmentVoiceModels | null>(null);
  const [keys, setKeys] = useState<{ openai: boolean; custom: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [keyDraft, setKeyDraft] = useState("");

  const setOutput = (patch: Partial<SpeechOutputSettingsValue>) => {
    update({ speechOutput: { ...output, ...patch } });
    queueMicrotask(notifySpeechOutputChanged);
  };

  const refresh = useStableCallback(async () => {
    if (!connection) return;
    try {
      const [voices, savedKeys] = await Promise.all([
        runEnvironmentSpeech(getEnvironmentVoiceModels(connection)),
        runEnvironmentSpeech(getSpeechOutputKeys(connection)),
      ]);
      setCatalog(voices);
      setKeys(savedKeys);
    } catch {
      setCatalog(null);
    }
  });
  const outputKey = JSON.stringify(output);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the environment's voices when the environment or its speech settings change
  useEffect(() => {
    if (!connection || !outputKey) return;
    queueMicrotask(() => void refresh());
  }, [refresh, connection, outputKey]);
  // Download progress is read by polling, as transcription models are.
  const downloading = catalog?.models.some((model) => model.state === "downloading") ?? false;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls download progress while a voice downloads
  useEffect(() => {
    if (!downloading) return;
    const timer = setInterval(() => void refresh(), 1000);
    return () => clearInterval(timer);
  }, [downloading, refresh]);

  const act = async (id: string, run: () => Promise<EnvironmentVoiceModels>, failure: string) => {
    setBusy(id);
    try {
      setCatalog(await run());
      notifySpeechOutputChanged();
    } catch (error) {
      toastManager.add({ type: "error", title: failure, description: thrownErrorMessage(error) });
      void refresh();
    } finally {
      setBusy(null);
    }
  };
  const download = (model: EnvironmentVoiceModel) => {
    if (!connection) return;
    // The request returns when the download ends; progress shows meanwhile through polling.
    queueMicrotask(() => void refresh());
    void act(
      model.id,
      () => runEnvironmentSpeech(downloadEnvironmentVoiceModel(connection, model.id)),
      gt("Voice not downloaded"),
    );
  };

  const preview = async () => {
    if (!environmentId) return;
    setPreviewing(true);
    const controller = new AbortController();
    try {
      const { audio, mimeType } = await synthesizeSpeech({
        environmentId,
        // Not translated: local voices speak only the languages their lexicons hold.
        text: PREVIEW_TEXT,
        signal: controller.signal,
      });
      const url = URL.createObjectURL(new Blob([audio], { type: mimeType }));
      const player = new Audio(url);
      player.addEventListener("ended", () => URL.revokeObjectURL(url), { once: true });
      await player.play();
    } catch (error) {
      toastManager.add({
        type: "error",
        title: gt("Couldn’t play the preview"),
        description: thrownErrorMessage(error),
      });
    } finally {
      setPreviewing(false);
    }
  };

  const cloudGranted =
    grant !== null &&
    grant.environmentId === environmentId &&
    grant.provider === output.cloudProvider &&
    (output.cloudProvider !== "custom" || grant.baseUrl === output.customBaseUrl);
  const activeModel = catalog?.models.find((model) => model.active);
  const choiceLabels: Record<Choice, string> = {
    off: gt("Off"),
    local: gt("Voice on this computer"),
    openai: gt("OpenAI"),
    custom: gt("OpenAI-compatible service"),
  };
  const routeLabels: Record<SpeechOutputRoute, string> = {
    auto: gt("Detect headphones"),
    headphones: gt("Headphones"),
    speakers: gt("Speakers"),
  };

  if (!environmentId)
    return (
      <SettingsSection id="voice-speech-output" title={gt("Speech output")}>
        <SettingsRow
          title={gt("Speak with")}
          control={
            <span className="text-sm text-muted-foreground">
              <T>Connect an environment first.</T>
            </span>
          }
        />
      </SettingsSection>
    );

  return (
    <SettingsSection id="voice-speech-output" title={gt("Speech output")}>
      <SettingsRow
        serverScoped
        settingKeys={["speechOutput"]}
        title={gt("Speak with")}
        description={gt(
          "Hands-free mode reads prompts and short answers aloud. Never code, links or keys.",
        )}
        control={
          <Select
            value={choice}
            disabled={!canWrite}
            onValueChange={(value) => {
              if (!value) return;
              const next = value as Choice;
              setOutput(
                next === "openai" || next === "custom"
                  ? { source: "cloud", cloudProvider: next }
                  : { source: next },
              );
            }}
          >
            <SelectTrigger size="sm" aria-label={gt("Speak with")}>
              <SelectValue>{choiceLabels[choice]}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {(Object.keys(choiceLabels) as Choice[]).map((option) => (
                <SelectItem key={option} value={option}>
                  {choiceLabels[option]}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        }
      />

      {choice === "local" ? (
        catalog && !catalog.localSupported ? (
          <SettingsRow
            title={gt("Voices")}
            description={gt("Voices on this computer aren’t available on this platform.")}
          />
        ) : (
          <>
            {(catalog?.models ?? []).map((model) => (
              <SettingsRow
                key={model.id}
                title={
                  <span className="flex items-center gap-2">
                    {model.name}
                    {model.recommended ? (
                      <span className="text-xs text-muted-foreground">
                        <T>Recommended</T>
                      </span>
                    ) : null}
                  </span>
                }
                description={`${model.description} ${formatSize(model.size)}.`}
                control={
                  <div className="flex items-center gap-2">
                    {model.state === "installed" ? (
                      <>
                        {model.active ? (
                          <span className="text-sm text-muted-foreground">
                            <T>In use</T>
                          </span>
                        ) : (
                          <Button
                            size="sm"
                            variant="outline"
                            disabled={!canWrite}
                            onClick={() => setOutput({ localModelId: model.id, localVoice: "" })}
                          >
                            <T>Use</T>
                          </Button>
                        )}
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          disabled={!canWrite || busy === model.id}
                          aria-label={gt("Delete {name}", { name: model.name })}
                          onClick={() =>
                            connection &&
                            void act(
                              model.id,
                              () =>
                                runEnvironmentSpeech(
                                  removeEnvironmentVoiceModel(connection, model.id),
                                ),
                              gt("Voice not deleted"),
                            )
                          }
                        >
                          <Trash2Icon />
                        </Button>
                      </>
                    ) : model.state === "downloading" ? (
                      <>
                        <span className="text-sm text-muted-foreground tabular-nums">
                          {gt("{percent}% downloaded", {
                            percent: Math.round(((model.downloaded ?? 0) / model.size) * 100),
                          })}
                        </span>
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          aria-label={gt("Cancel {name} download", { name: model.name })}
                          onClick={() =>
                            connection &&
                            void runEnvironmentSpeech(
                              cancelEnvironmentVoiceModelDownload(connection, model.id),
                            ).then(setCatalog)
                          }
                        >
                          <XIcon />
                        </Button>
                      </>
                    ) : (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={!canWrite || busy !== null}
                        onClick={() => download(model)}
                      >
                        <DownloadIcon />
                        <T>Download</T>
                      </Button>
                    )}
                  </div>
                }
              />
            ))}
            {activeModel?.state === "installed" ? (
              <SettingsRow
                serverScoped
                settingKeys={["speechOutput"]}
                title={gt("Voice")}
                control={
                  <Select
                    value={output.localVoice || activeModel.defaultVoice}
                    disabled={!canWrite}
                    onValueChange={(value) => value && setOutput({ localVoice: value })}
                  >
                    <SelectTrigger size="sm" aria-label={gt("Voice")}>
                      <SelectValue>
                        {activeModel.voices.find(
                          (voice) => voice.id === (output.localVoice || activeModel.defaultVoice),
                        )?.name ?? output.localVoice}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {activeModel.voices.map((voice) => (
                        <SelectItem key={voice.id} value={voice.id}>
                          {`${voice.name} (${voice.language})`}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                }
              />
            ) : null}
          </>
        )
      ) : null}

      {choice === "openai" || choice === "custom" ? (
        <>
          {choice === "custom" ? (
            <SettingsRow
              serverScoped
              settingKeys={["speechOutput"]}
              title={gt("Service URL")}
              description={gt("Any service with /audio/speech, such as a local Kokoro server.")}
              control={
                <Input
                  className="w-72"
                  disabled={!canWrite}
                  placeholder="http://127.0.0.1:8880/v1"
                  aria-label={gt("Service URL")}
                  defaultValue={output.customBaseUrl}
                  onBlur={(event) => {
                    const value = event.currentTarget.value.trim();
                    if (value === "" || /^https?:\/\/\S+$/i.test(value))
                      setOutput({ customBaseUrl: value });
                  }}
                />
              }
            />
          ) : null}
          <SettingsRow
            serverScoped
            settingKeys={["speechOutput"]}
            title={gt("Model and voice")}
            control={
              choice === "openai" ? (
                <div className="flex gap-2">
                  <Select
                    value={output.cloudModel}
                    disabled={!canWrite}
                    onValueChange={(value) => value && setOutput({ cloudModel: value })}
                  >
                    <SelectTrigger size="sm" aria-label={gt("Model")}>
                      <SelectValue>{output.cloudModel}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {SPEECH_OUTPUT_OPENAI_MODELS.map((model) => (
                        <SelectItem key={model} value={model}>
                          {model}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                  <Select
                    value={output.cloudVoice}
                    disabled={!canWrite}
                    onValueChange={(value) => value && setOutput({ cloudVoice: value })}
                  >
                    <SelectTrigger size="sm" aria-label={gt("Voice")}>
                      <SelectValue>{output.cloudVoice}</SelectValue>
                    </SelectTrigger>
                    <SelectPopup align="end" alignItemWithTrigger={false}>
                      {SPEECH_OUTPUT_OPENAI_VOICES.map((voice) => (
                        <SelectItem key={voice} value={voice}>
                          {voice}
                        </SelectItem>
                      ))}
                    </SelectPopup>
                  </Select>
                </div>
              ) : (
                <div className="flex gap-2">
                  <Input
                    className="w-40"
                    disabled={!canWrite}
                    aria-label={gt("Model")}
                    defaultValue={output.cloudModel}
                    onBlur={(event) => setOutput({ cloudModel: event.currentTarget.value.trim() })}
                  />
                  <Input
                    className="w-32"
                    disabled={!canWrite}
                    aria-label={gt("Voice")}
                    defaultValue={output.cloudVoice}
                    onBlur={(event) => setOutput({ cloudVoice: event.currentTarget.value.trim() })}
                  />
                </div>
              )
            }
          />
          <SettingsRow
            title={gt("API key")}
            description={
              choice === "openai"
                ? keys?.openai
                  ? gt("Uses the OpenAI key saved for transcription.")
                  : gt("Add an OpenAI key under Transcription first.")
                : keys?.custom
                  ? gt("A key is saved on this environment.")
                  : gt("Optional. Local services usually need none.")
            }
            control={
              choice === "custom" && canWrite && connection ? (
                <div className="flex gap-2">
                  <Input
                    className="w-48"
                    type="password"
                    autoComplete="off"
                    aria-label={gt("API key")}
                    value={keyDraft}
                    onChange={(event) => setKeyDraft(event.currentTarget.value)}
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={async () => {
                      await runEnvironmentSpeech(
                        setSpeechOutputCustomKey(connection, keyDraft.trim() || null),
                      );
                      setKeyDraft("");
                      void refresh();
                    }}
                  >
                    {keyDraft.trim() ? <T>Save</T> : <T>Clear</T>}
                  </Button>
                </div>
              ) : null
            }
          />
          <SettingsRow
            title={gt("Send answers to this voice")}
            description={gt(
              "Prompts and short answers from your agents are sent to this service to be spoken. This device only.",
            )}
            control={
              <Switch
                aria-label={gt("Send answers to this voice")}
                checked={cloudGranted}
                onCheckedChange={(checked) =>
                  chooseSpeechOutputGrant(
                    checked
                      ? {
                          environmentId,
                          provider: output.cloudProvider,
                          baseUrl: output.cloudProvider === "custom" ? output.customBaseUrl : "",
                        }
                      : null,
                  )
                }
              />
            }
          />
        </>
      ) : null}

      {choice !== "off" ? (
        <>
          <SettingsRow
            serverScoped
            settingKeys={["speechOutput"]}
            title={gt("Speed")}
            control={
              <div className="flex items-center gap-2">
                <Select
                  value={String(output.speed)}
                  disabled={!canWrite}
                  onValueChange={(value) => value && setOutput({ speed: Number(value) })}
                >
                  <SelectTrigger size="sm" aria-label={gt("Speed")}>
                    <SelectValue>{`${output.speed}×`}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="end" alignItemWithTrigger={false}>
                    {SPEEDS.map((speed) => (
                      <SelectItem key={speed} value={String(speed)}>
                        {`${speed}×`}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={previewing || catalog?.ready !== true}
                  onClick={() => void preview()}
                >
                  <PlayIcon />
                  <T>Preview</T>
                </Button>
              </div>
            }
          />
          <SettingsRow
            title={gt("Output")}
            description={gt(
              "With headphones, you can talk over T3 to interrupt it. On speakers, use Escape or the pill.",
            )}
            control={
              <Select
                value={client.speechOutputRoute}
                onValueChange={(value) =>
                  value &&
                  void updateClientSettings({ speechOutputRoute: value as SpeechOutputRoute })
                }
              >
                <SelectTrigger size="sm" aria-label={gt("Output")}>
                  <SelectValue>{routeLabels[client.speechOutputRoute]}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {(Object.keys(routeLabels) as SpeechOutputRoute[]).map((route) => (
                    <SelectItem key={route} value={route}>
                      {routeLabels[route]}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            }
          />
        </>
      ) : null}
    </SettingsSection>
  );
}
