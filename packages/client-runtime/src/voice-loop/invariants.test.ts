// Section 7 and 14.5: random event sequences through the reducer, checking
// I1–I16 after every step. Includes stale tags, stale releases, events in the
// wrong mode, forged routing results and profile/grant churn.

import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import { initialState, step, view } from "./loop.ts";
import { route } from "./route.ts";
import type {
  Effect,
  LoopConfig,
  LoopEvent,
  LoopState,
  RequestInfo,
  RouteAction,
  VoiceProfile,
} from "./types.ts";
import { DEFAULT_CONFIG, isGrant, LOCAL_PROFILE } from "./types.ts";
import { approval, ELEVEN, OPENAI, OTHER, OWNER, question } from "./testing/sim.ts";

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const PROFILES: VoiceProfile[] = [
  LOCAL_PROFILE,
  OPENAI,
  ELEVEN,
  { ...LOCAL_PROFILE, id: "Quiet", tts: null },
];
const REQUESTS: RequestInfo[] = [approval("a"), approval("b"), question("q", true)];
const UTTERANCES = [
  "yes",
  "no",
  "confirm",
  "stop",
  "cancel",
  "send",
  "send it",
  "never mind",
  "stop listening",
  "option 2",
  "one and three",
  "done",
  "what does it run?",
  "details",
  "say again",
  "read it back",
  "scratch that last bit",
  "what did you hear",
  "go to sleep",
  "wake up",
  "command mode",
  "dictation mode",
  "tell it to fix the test",
  "confirm 47",
  "approve for this session",
  "fix the test",
  "use OpenAI voice",
  "always allow",
  "don't approve",
  "maybe yes",
  // Revision 6: drill-down, skip, and T3's own words coming back.
  "tell me more",
  "which files?",
  "what failed?",
  "skip",
  "say approve or decline",
  "done changed three files tests pass",
];
/** Revision 6 (I15): answers full of things that must never be read aloud. */
const ANSWERS = [
  "It works now.",
  "Fixed. ```ts\nconst token = 1;\n``` See https://example.com/x and sk-abcdefghijklmnopqrstuvwxyz0123.",
  "Error: boom\n    at run (src/a.ts:1:2)\n\ndiff --git a/x b/x\n@@ -1 +1 @@\n-old\n+new",
  "Use `const value = compute(input, options) ?? fallback` and ghp_ABCDEFGHIJKLMNOPQRSTUVWX0123.",
];
const FORBIDDEN_SPOKEN = [
  "```",
  "https://",
  "sk-",
  "ghp_",
  "@@",
  "+new",
  "at run (",
  "const token",
];
const START_EFFECTS = new Set<Effect["type"]>(["startSession", "startRecording"]);
const RECORDER_EFFECTS = new Set<Effect["type"]>([
  "startSession",
  "startRecording",
  "stopRecording",
]);

/** What a well-behaved driver would raise next in this mode. */
/** Test 33: with server endpointing there is no too-short event, and speech-end can be lost. */
let serverEndpointing = false;

function naturalEvent(r: () => number, s: LoopState, now: number): LoopEvent | null {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  const tag = { owner: s.ownerKey ?? OWNER, rec: s.rec };
  switch (s.mode) {
    case "off":
    case "paused":
      return r() < 0.5
        ? {
            type: "enable",
            owner: OWNER,
            requests: REQUESTS.filter(() => r() < 0.4),
            grantedProfiles: ["Local", "OpenAI", ...(r() < 0.5 ? ["ElevenLabs", "Quiet"] : [])],
          }
        : null;
    case "arming":
      return s.recorder === "active"
        ? { type: "recorderPhase", phase: "recording", ...tag }
        : { type: "released", seq: s.releaseSeq };
    case "settling":
      return { type: "released", seq: s.releaseSeq };
    case "listening":
      // Now and then the recording is ended elsewhere (T25).
      if (r() < 0.05) return { type: "recorderPhase", phase: "idle", ...tag };
      return r() < 0.6 ? { type: "speechStarted", since: now, ...tag } : { type: "tick" };
    case "hearing":
      if (r() < 0.05) return { type: "recorderPhase", phase: "idle", ...tag };
      if (serverEndpointing) return r() < 0.5 ? { type: "speechEnded", ...tag } : { type: "tick" };
      return r() < 0.85 ? { type: "speechEnded", ...tag } : { type: "speechTooShort", ...tag };
    case "finishing": {
      const result = route(pick(UTTERANCES), s, PROFILES, now);
      if (result.kind === "consumed") return { type: "routed", result, heard: "words", ...tag };
      const start = s.held && r() < 0.6 ? s.held.start + s.held.text.length : Math.floor(r() * 40);
      return { type: "committed", start, text: " words", heard: "words", ...tag };
    }
    case "sending":
      return { type: "submitted" };
    case "playing":
      // Revision 6: a barge (heard only when armed), a skip, or the clip ends.
      if (r() < 0.15) return { type: "barged" };
      if (r() < 0.05) return { type: "skipSpeech" };
      return r() < 0.9 ? { type: "spoken" } : { type: "speakFailed" };
    case "echo-tail":
      return { type: "tick" };
  }
}

function randomEvent(r: () => number, s: LoopState, now: number): LoopEvent {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)]!;
  if (r() < 0.65) {
    const natural = naturalEvent(r, s, now);
    if (natural) return natural;
  }
  const fresh = r() < 0.85;
  const tag = {
    owner: fresh ? (s.ownerKey ?? OWNER) : pick([OWNER, OTHER]),
    rec: fresh ? s.rec : s.rec - 1 - Math.floor(r() * 2),
  };
  const roll = r();
  if (roll < 0.05)
    return {
      type: "enable",
      owner: pick([OWNER, OTHER]),
      requests: REQUESTS.filter(() => r() < 0.3),
      grantedProfiles: PROFILES.filter(() => r() < 0.7).map((p) => p.id),
    };
  if (roll < 0.07) return { type: "disable" };
  if (roll < 0.09) return { type: "pause" };
  if (roll < 0.17) return { type: "released", seq: r() < 0.8 ? s.releaseSeq : s.releaseSeq - 1 };
  if (roll < 0.21)
    return {
      type: "recorderPhase",
      phase: pick(["recording", "error", "transcribing", "idle"]),
      errorCode: pick(["no-speech", "stream-failed", "microphone-blocked", "unavailable"]),
      ...tag,
    };
  if (roll < 0.29) return { type: "speechStarted", since: now, ...tag };
  if (roll < 0.35) return { type: "speechEnded", ...tag };
  if (roll < 0.37) return { type: "speechTooShort", ...tag };
  if (roll < 0.38) return { type: "capReached", ...tag };
  if (roll < 0.46) {
    // Mostly what the driver would route; sometimes a forged action.
    if (r() < 0.7) {
      const result = route(pick(UTTERANCES), s, PROFILES, now);
      if (result.kind === "consumed") return { type: "routed", result, ...tag };
      return {
        type: "committed",
        start: s.held && r() < 0.5 ? s.held.start + s.held.text.length : Math.floor(r() * 40),
        text: " words",
        ...tag,
      };
    }
    const actions: RouteAction[] = [
      { kind: "confirm", requestId: pick(["a", "b", "q", "zz"]) },
      {
        kind: "grant-pending",
        requestId: pick(["a", "b"]),
        decision: pick(["accept", "acceptForSession", "acceptAlways"] as const),
        label: "Yes",
      },
      {
        kind: "answer",
        requestId: pick(["a", "b"]),
        decision: pick(["decline", "cancel"] as const),
      },
      { kind: "send" },
      { kind: "cancel" },
      { kind: "switch", profile: pick(PROFILES) },
      { kind: "echo" },
      { kind: "more" },
      { kind: "skip" },
    ];
    return { type: "routed", result: { kind: "consumed", action: pick(actions) }, ...tag };
  }
  if (roll < 0.52) return { type: "committed", start: Math.floor(r() * 40), text: " more", ...tag };
  if (roll < 0.55)
    return {
      type: "providerError",
      code: pick(["rate-limit", "missing-key", "unavailable"]),
      ...tag,
    };
  if (roll < 0.58) return { type: "draftEdited" };
  if (roll < 0.61) return { type: "manualSend" };
  if (roll < 0.66) return { type: "requestsChanged", list: REQUESTS.filter(() => r() < 0.35) };
  if (roll < 0.68) return { type: "turnStarted" };
  if (roll < 0.71)
    return {
      type: "turnEnded",
      outcome: pick(["completed", "failed", "stopped"]),
      answer: pick(ANSWERS),
      ...(r() < 0.5
        ? {
            facts: {
              changedFiles: ["src/a.ts", "src/b.ts"].filter(() => r() < 0.7),
              commands: [
                { command: pick(["npm test", "cargo test", "ls"]), exitCode: pick([0, 1, null]) },
              ],
            },
          }
        : {}),
    };
  if (roll < 0.75) return { type: "spoken" };
  if (roll < 0.76) return { type: "speakFailed" };
  if (roll < 0.79) return { type: "submitted" };
  if (roll < 0.9) return { type: "tick" };
  if (roll < 0.92)
    return {
      type: "ownerChanged",
      owner: pick([OWNER, OTHER]),
      requests: REQUESTS.filter(() => r() < 0.3),
    };
  if (roll < 0.96) return { type: "profileChanged", profile: pick(PROFILES) };
  if (roll < 0.975)
    return {
      type: "grantsChanged",
      grantedProfiles: PROFILES.filter(() => r() < 0.7).map((p) => p.id),
    };
  // Revision 6: output changes, skips and barges at any time.
  if (roll < 0.985)
    return { type: "outputChanged", route: pick(["headphones", "speakers"] as const) };
  if (roll < 0.99) return { type: "skipSpeech" };
  if (roll < 0.995) return { type: "barged" };
  return { type: "consentDismissed" };
}

const ACTIVE = new Set([
  "arming",
  "listening",
  "hearing",
  "finishing",
  "settling",
  "sending",
  "playing",
  "echo-tail",
]);

type Mic = "idle" | "active" | "releasing";
type Ctx = {
  lastAwait: number;
  /** The suite's own model of the microphone, from effects and accepted releases only. */
  mic: Mic;
  awaitOpen: boolean;
  /** A Send click is waiting for its release. */
  manualArmed: boolean;
  cloudFallback: boolean;
  /** Revision 6: the suite's own model of the barge meter, from effects only. */
  meter: boolean;
};

const CLOUD_PROFILES = new Set(["OpenAI", "ElevenLabs"]);

function checkStep(p: LoopState, e: LoopEvent, s: LoopState, fx: Effect[], ctx: Ctx, now: number) {
  const where = () =>
    `event ${JSON.stringify(e)} from ${p.mode} → ${s.mode}; effects ${JSON.stringify(fx)}`;

  // Shadow mic: a matching release frees a releasing mic; effects then move it.
  const micBefore = ctx.mic;
  let micAtStart = ctx.mic;
  if (e.type === "released" && ctx.awaitOpen && e.seq === ctx.lastAwait) {
    ctx.awaitOpen = false;
    if (ctx.mic === "releasing") ctx.mic = "idle";
    micAtStart = ctx.mic;
  }
  for (const f of fx) {
    if (f.type === "startSession" || f.type === "startRecording") {
      // I3: one recording at a time, started only with the mic released.
      NodeAssert.equal(
        ctx.mic,
        "idle",
        `I3 start while mic ${ctx.mic} (was ${micBefore}) ${where()}`,
      );
      ctx.mic = "active";
    }
    if ((f.type === "stopRecording" || f.type === "cancelRecording") && ctx.mic === "active")
      ctx.mic = "releasing";
    if (f.type === "awaitReleased") {
      ctx.lastAwait = f.seq;
      ctx.awaitOpen = true;
    }
  }
  void micAtStart;

  const manualBeforeStep = ctx.manualArmed;
  // I1: no automatic send while a request is open; a voice send needs a held message.
  if (fx.some((f) => f.type === "submitDraft")) {
    const manual = ctx.manualArmed;
    NodeAssert.ok(manual || (p.requests.size === 0 && p.held !== null), `I1/I5 ${where()}`);
  }
  if (e.type === "manualSend" && p.mode === "listening") ctx.manualArmed = true;
  if (fx.some((f) => f.type === "submitDraft") || s.mode !== "settling") ctx.manualArmed = false;

  // I2: nothing grants without "confirm" on that request's pending grant...
  for (const f of fx) {
    if (f.type === "respondApproval" && isGrant(f.decision)) {
      NodeAssert.ok(
        e.type === "routed" && e.result.kind === "consumed" && e.result.action.kind === "confirm",
        `I2 ${where()}`,
      );
      NodeAssert.equal(p.requests.get(f.requestId)?.pendingGrant, f.decision, `I2 ${where()}`);
      // Revision 5: a high-risk grant also needs its check code.
      const code = p.requests.get(f.requestId)?.checkCode ?? null;
      if (code !== null && e.type === "routed" && e.result.kind === "consumed") {
        const action = e.result.action;
        NodeAssert.equal(action.kind === "confirm" && action.code, code, `I2 code ${where()}`);
      }
    }
  }
  // ...and any other utterance drops every pending grant.
  const utterance =
    (e.type === "committed" || (e.type === "routed" && e.result.kind === "consumed")) &&
    "rec" in e &&
    e.owner === p.ownerKey &&
    e.rec === p.rec &&
    p.mode === "finishing";
  if (utterance) {
    const keep =
      e.type === "routed" &&
      e.result.kind === "consumed" &&
      (e.result.action.kind === "grant-pending" || e.result.action.kind === "confirm")
        ? e.result.action.requestId
        : null;
    // Revision 5: an inspection keeps the pending grant; nothing else does.
    const inspection =
      e.type === "routed" &&
      e.result.kind === "consumed" &&
      (((e.result.action.kind === "inspect" || e.result.action.kind === "heard") &&
        p.requests.size > 0) ||
        // Revision 6 (I16): an echo is not an utterance and keeps everything as it was.
        e.result.action.kind === "echo");
    for (const [id, request] of s.requests) {
      if (id !== keep && !inspection)
        NodeAssert.equal(request.pendingGrant, null, `I2 grant kept ${where()}`);
    }
  }
  // I14: asleep, nothing acts (a Send click still sends).
  if (p.listenMode === "asleep" && s.listenMode === "asleep") {
    for (const f of fx) {
      NodeAssert.ok(
        ![
          "respondApproval",
          "selectOption",
          "advanceQuestion",
          "removeDraftSpan",
          "speak",
        ].includes(f.type),
        `I14 ${f.type} ${where()}`,
      );
      if (f.type === "submitDraft") NodeAssert.ok(manualBeforeStep, `I14 send ${where()}`);
    }
  }
  // I4: half duplex, against the shadow mic.
  if (s.mode === "playing" || s.mode === "echo-tail") {
    NodeAssert.notEqual(ctx.mic, "active", `I4 ${where()}`);
    NodeAssert.ok(!fx.some((f) => RECORDER_EFFECTS.has(f.type)), `I4 ${where()}`);
  }
  // Revision 6 (I4 on headphones): only the level meter runs while T3 speaks, only on
  // headphones, and the recorder starts from playing only after the clip is stopped (T33).
  for (const f of fx) {
    if (f.type === "armBargeIn") {
      NodeAssert.ok(s.mode === "playing" && s.output === "headphones", `I4 meter ${where()}`);
      ctx.meter = true;
    }
    if (f.type === "disarmBargeIn") ctx.meter = false;
  }
  if (ctx.meter)
    NodeAssert.ok(s.mode === "playing" && s.output === "headphones", `I4 meter left on ${where()}`);
  if (p.mode === "playing" && fx.some((f) => START_EFFECTS.has(f.type))) {
    const stopAt = fx.findIndex((f) => f.type === "stopSpeaking");
    const startAt = fx.findIndex((f) => START_EFFECTS.has(f.type));
    // T34 (the clip ended), T35 (skipped) or T33 (barge); the last two stop the clip first.
    const spokenEnd = e.type === "spoken";
    NodeAssert.ok(spokenEnd || (stopAt !== -1 && stopAt < startAt), `I4 barge order ${where()}`);
    NodeAssert.ok(
      spokenEnd || e.type === "barged" || e.type === "skipSpeech",
      `I4 start from playing ${where()}`,
    );
  }
  for (const f of fx)
    if (f.type === "startRecording" && f.preRoll)
      NodeAssert.ok(e.type === "barged" && p.output === "headphones", `I4 pre-roll ${where()}`);
  // I15: never read code, diffs, stack traces, links or keys aloud.
  for (const f of fx)
    if (f.type === "speak")
      for (const bad of FORBIDDEN_SPOKEN)
        NodeAssert.ok(!f.text.includes(bad), `I15 spoke ${bad}: ${f.text} ${where()}`);
  // I16: an echo changes nothing: no answer, no grant change, nothing sent or said.
  if (
    utterance &&
    e.type === "routed" &&
    e.result.kind === "consumed" &&
    e.result.action.kind === "echo"
  ) {
    for (const f of fx)
      NodeAssert.ok(
        ["awaitReleased", "setEditorFrozen"].includes(f.type),
        `I16 echo acted: ${f.type} ${where()}`,
      );
    for (const [id, request] of p.requests)
      NodeAssert.equal(s.requests.get(id)?.pendingGrant, request.pendingGrant, `I16 ${where()}`);
  }
  for (const f of fx) if (f.type === "speak") NodeAssert.equal(s.mode, "playing", `I4 ${where()}`);
  // Revision 5: no earcon over our own speech.
  for (const f of fx)
    if (f.type === "earcon")
      NodeAssert.ok(s.mode !== "playing" && s.mode !== "echo-tail", `I4 earcon ${where()}`);
  if (p.mode === "echo-tail" && s.mode !== "echo-tail" && e.type === "tick") {
    NodeAssert.ok(p.echoUntil !== null && now >= p.echoUntil, `I4 echo tail cut short ${where()}`);
  }
  // I5: typing wins.
  if (e.type === "draftEdited") {
    NodeAssert.equal(s.held, null, `I5 ${where()}`);
    if (p.mode === "listening")
      NodeAssert.ok(s.mode === "settling" && s.after === "pause", `I5 pause ${where()}`);
  }
  // I6: one owner: stale recorder events change nothing; a thread switch sends nothing.
  if ("rec" in e && (e.owner !== p.ownerKey || e.rec !== p.rec)) {
    NodeAssert.equal(fx.length, 0, `I6 ${where()}`);
    NodeAssert.equal(s.mode, p.mode, `I6 ${where()}`);
  }
  if (e.type === "ownerChanged" && ACTIVE.has(p.mode)) {
    NodeAssert.equal(s.held, null, `I6 ${where()}`);
    NodeAssert.ok(!fx.some((f) => f.type === "submitDraft"), `I6 ${where()}`);
    NodeAssert.notEqual(ctx.mic, "active", `I6 recording kept ${where()}`);
    if (p.mode === "playing")
      NodeAssert.ok(
        fx.some((f) => f.type === "stopSpeaking"),
        `I6 ${where()}`,
      );
  }
  // I7: your speech beats TTS: never speak out of a recording mode; queue in priority order.
  if (fx.some((f) => f.type === "speak")) {
    NodeAssert.ok(
      !["listening", "hearing", "finishing", "arming"].includes(p.mode),
      `I7 ${where()}`,
    );
  }
  const rank = { request: 0, status: 1, summary: 2 } as const;
  for (let i = 1; i < s.speakQueue.length; i++) {
    NodeAssert.ok(
      rank[s.speakQueue[i - 1]!.priority] <= rank[s.speakQueue[i]!.priority],
      `I7 order ${where()}`,
    );
  }
  // I8: from off/paused only enable or a granted resume start the mic.
  const starts = fx.filter((f) => START_EFFECTS.has(f.type));
  if ((p.mode === "off" || p.mode === "paused") && starts.length > 0) {
    NodeAssert.ok(e.type === "enable" || e.type === "grantsChanged", `I8 ${where()}`);
  }
  if (e.type === "ownerChanged" && !ACTIVE.has(p.mode))
    NodeAssert.equal(starts.length, 0, `I8 ${where()}`);
  if (
    e.type === "grantsChanged" &&
    ACTIVE.has(p.mode) &&
    !e.grantedProfiles.includes(p.profile.id)
  ) {
    NodeAssert.equal(s.mode, "off", `I8 consent lost ${where()}`);
  }
  // I9: paused, off, playing and echo-tail never record (shadow mic).
  if (["off", "paused", "playing", "echo-tail"].includes(s.mode))
    NodeAssert.notEqual(ctx.mic, "active", `I9 ${where()}`);
  // I10: only granted destinations, for audio and for answer text; no fallback to a cloud profile.
  for (const f of fx) {
    if (f.type === "startSession" || f.type === "startRecording") {
      NodeAssert.ok(s.grantedProfiles.includes(f.profile.id), `I10 ${where()}`);
    }
    if (f.type === "speak") {
      NodeAssert.ok(
        s.grantedProfiles.includes(s.profile.id) && s.profile.tts?.providerId === f.tts.providerId,
        `I10 ${where()}`,
      );
    }
  }
  if (
    e.type === "providerError" &&
    ctx.cloudFallback &&
    s.pendingProfile &&
    s.pendingProfile !== p.pendingProfile
  ) {
    NodeAssert.ok(!CLOUD_PROFILES.has(s.pendingProfile.id), `I10 cloud fallback ${where()}`);
  }
  // I11: one utterance, one provider; a switch never cuts an utterance.
  // (Disabling or pausing cancels the utterance, so the profile may settle then.)
  if ((p.mode === "hearing" || p.mode === "finishing") && s.mode !== "off" && s.mode !== "paused") {
    NodeAssert.equal(s.profile, p.profile, `I11 ${where()}`);
    if (e.type === "profileChanged")
      NodeAssert.equal(s.mode, p.mode, `I11 switch cut the utterance ${where()}`);
  }
  // I13: the pill shows the active and the pending profile.
  const v = view(s, 0);
  NodeAssert.equal(v.profileId, s.profile.id);
  NodeAssert.equal(v.pendingProfileId, s.pendingProfile?.id ?? null);
  // Liveness: settling always waits for a release that was asked for.
  if (s.mode === "settling")
    NodeAssert.ok(
      ctx.awaitOpen && ctx.lastAwait === s.releaseSeq,
      `settling without awaitReleased ${where()}`,
    );
  // The held countdown runs only while listening with no request open.
  if (s.held?.deadline != null)
    NodeAssert.ok(s.mode === "listening" && s.requests.size === 0, `held ${where()}`);
}

function fuzz(seed: number, profile: VoiceProfile, config: LoopConfig, steps: number) {
  const r = rng(seed);
  let s = initialState(profile, 0);
  let now = 0;
  const ctx: Ctx = {
    lastAwait: 0,
    mic: "idle",
    awaitOpen: false,
    manualArmed: false,
    cloudFallback: config.fallback?.location === "cloud",
    meter: false,
  };
  for (let i = 0; i < steps; i++) {
    now += Math.floor(r() * (r() < 0.2 ? 6000 : 800));
    const e = randomEvent(r, s, now);
    const result = step(s, e, now, config);
    checkStep(s, e, result.state, result.effects, ctx, now);
    s = result.state;
  }
}

describe("invariants I1–I16 under random event sequences", () => {
  const configs: [string, LoopConfig][] = [
    ["default", DEFAULT_CONFIG],
    ["delay 0", { ...DEFAULT_CONFIG, sendDelayMs: 0 }],
    [
      "local fallback",
      { ...DEFAULT_CONFIG, fallback: { profile: LOCAL_PROFILE, location: "local" } },
    ],
    [
      "cloud fallback (must be ignored)",
      { ...DEFAULT_CONFIG, fallback: { profile: ELEVEN, location: "cloud" } },
    ],
    ["headphones echo tail 200 ms", { ...DEFAULT_CONFIG, echoTailHeadphonesMs: 200 }],
    ["barge-in off", { ...DEFAULT_CONFIG, bargeIn: false }],
  ];
  it.each(configs)("%s: Local profile", (_name, config) => {
    for (let seed = 1; seed <= 300; seed++) fuzz(seed, LOCAL_PROFILE, config, 300);
  });
  // I12 / test 33: same safety on every provider, including server endpointing,
  // where there is no too-short event and a speech-end can be lost.
  it.each(configs)("%s: OpenAI profile, server endpointing", (_name, config) => {
    serverEndpointing = true;
    try {
      for (let seed = 1001; seed <= 1300; seed++) fuzz(seed, OPENAI, config, 300);
    } finally {
      serverEndpointing = false;
    }
  });
});
