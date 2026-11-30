// Section 11 tests 1–25 and section 14.6 tests 28–34 on the reducer, plus
// rows of the transition tables that the scenarios don't reach.

import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import { view } from "./loop.ts";
import { LOCAL_PROFILE } from "./types.ts";
import { approval, ELEVEN, OPENAI, OTHER, OWNER, question, Sim } from "./testing/sim.ts";

describe("basic loop (tests 1–6)", () => {
  it("1: say a message, stay quiet: one send, after release, then listening", () => {
    const sim = new Sim();
    sim.enable();
    NodeAssert.equal(sim.state.mode, "listening");
    sim.utter("fix the failing test");
    NodeAssert.equal(sim.state.held?.text, "fix the failing test");
    sim.tickFor(4750);
    NodeAssert.equal(sim.sent.length, 0);
    sim.tickFor(250);
    NodeAssert.ok(sim.has("cancelRecording"));
    NodeAssert.equal(sim.state.mode, "settling");
    NodeAssert.equal(sim.sent.length, 0, "no send before release");
    sim.release();
    NodeAssert.deepEqual(sim.sent, ["fix the failing test"]);
    NodeAssert.equal(sim.state.mode, "sending");
    sim.send({ type: "submitted" });
    NodeAssert.equal(sim.state.mode, "listening");
    NodeAssert.ok(sim.has("startRecording"));
    sim.tickFor(10_000);
    NodeAssert.equal(sim.sent.length, 1);
  });

  it("2: 'send' sends at once; with nothing held it does nothing", () => {
    const sim = new Sim();
    sim.enable();
    sim.utter("send");
    NodeAssert.equal(sim.sent.length, 0);
    NodeAssert.equal(sim.draft, "");
    sim.utter("rename the module");
    sim.advance(1000);
    sim.utter("send it");
    NodeAssert.deepEqual(sim.sent, ["rename the module"]);
  });

  it("3: 'never mind' after a two-part message removes both parts", () => {
    const sim = new Sim();
    sim.enable();
    sim.utter("first part");
    sim.advance(1000);
    sim.utter("second part");
    NodeAssert.equal(sim.state.held?.text, "first part second part");
    sim.utter("never mind");
    NodeAssert.equal(sim.draft, "");
    NodeAssert.equal(sim.state.held, null);
    sim.tickFor(10_000);
    NodeAssert.equal(sim.sent.length, 0);
  });

  it("4: keep talking at 3 s: the countdown freezes, the part joins, a fresh 5 s starts", () => {
    const sim = new Sim();
    sim.enable();
    sim.utter("first");
    sim.tickFor(3000);
    sim.send({ type: "speechStarted", since: sim.now, ...sim.tag() });
    NodeAssert.equal(sim.state.held?.deadline, null);
    sim.tickFor(3000);
    sim.send({ type: "speechEnded", ...sim.tag() });
    sim.send({ type: "committed", start: sim.draft.length, text: " second", ...sim.tag() });
    sim.draft += " second";
    sim.release();
    NodeAssert.equal(sim.state.held?.text, "first second");
    NodeAssert.equal(sim.state.held?.deadline, sim.now + 5000);
    sim.tickFor(4750);
    NodeAssert.equal(sim.sent.length, 0);
  });

  it("5: a cough while held resets the countdown; it doesn't stay frozen", () => {
    const sim = new Sim();
    sim.enable();
    sim.utter("hello");
    sim.tickFor(3000);
    sim.send({ type: "speechStarted", since: sim.now, ...sim.tag() });
    sim.send({ type: "speechTooShort", ...sim.tag() });
    NodeAssert.equal(sim.state.mode, "listening");
    NodeAssert.equal(sim.state.held?.deadline, sim.now + 5000);
  });

  it("6: delay 0 sends right after commit, but not with a request open", () => {
    const sim = new Sim({ sendDelayMs: 0 });
    sim.enable();
    sim.utter("ship it");
    NodeAssert.deepEqual(sim.sent, ["ship it"]);

    const blocked = new Sim({ sendDelayMs: 0 });
    blocked.enable();
    blocked.speakAndStop();
    blocked.send({ type: "requestsChanged", list: [approval("a")] });
    blocked.send({ type: "committed", start: 0, text: "ship it", ...blocked.tag() });
    blocked.release();
    blocked.finishPlayback(); // the approval prompt
    NodeAssert.equal(blocked.state.mode, "listening");
    NodeAssert.equal(blocked.state.requests.size, 1);
    blocked.tickFor(10_000);
    NodeAssert.equal(blocked.sent.length, 0);
  });
});

describe("typing and sending by hand (tests 7–9)", () => {
  it("7: typing while listening: editor unfrozen, the loop pauses, nothing is sent", () => {
    const sim = new Sim();
    sim.enable();
    NodeAssert.equal(sim.state.editorFrozen, false);
    sim.utter("draft text");
    sim.send({ type: "draftEdited" });
    NodeAssert.equal(sim.state.held, null);
    NodeAssert.ok(sim.has("cancelRecording"));
    sim.release();
    NodeAssert.equal(sim.state.mode, "paused");
    sim.tickFor(10_000);
    NodeAssert.equal(sim.sent.length, 0);
  });

  it("8: typing while hearing or playing clears held; listening again never sends it", () => {
    for (const where of ["hearing", "playing"] as const) {
      const sim = new Sim();
      sim.enable();
      sim.utter("held text");
      if (where === "hearing") {
        sim.send({ type: "speechStarted", since: sim.now, ...sim.tag() });
        sim.send({ type: "draftEdited" });
        sim.send({ type: "speechTooShort", ...sim.tag() });
      } else {
        sim.send({ type: "turnEnded", outcome: "completed", answer: "Done." });
        sim.release();
        NodeAssert.equal(sim.state.mode, "playing");
        sim.send({ type: "draftEdited" });
        sim.finishPlayback();
      }
      NodeAssert.equal(sim.state.mode, "listening", where);
      NodeAssert.equal(sim.state.held, null);
      sim.tickFor(10_000);
      NodeAssert.equal(sim.sent.length, 0, where);
    }
  });

  it("9: Send clicked while listening cancels the idle recording and sends once", () => {
    const sim = new Sim();
    sim.enable();
    sim.draft = "typed by hand";
    sim.send({ type: "manualSend" });
    NodeAssert.ok(sim.has("cancelRecording"));
    sim.release();
    NodeAssert.deepEqual(sim.sent, ["typed by hand"]);
    sim.send({ type: "submitted" });
    NodeAssert.equal(sim.state.mode, "listening");
    NodeAssert.equal(sim.log.filter((e) => e.type === "submitDraft").length, 1);
  });

  it("T11: a click sends even with a request open (locked decision 1)", () => {
    const sim = new Sim();
    sim.enable([approval("a")]);
    sim.draft = "do it differently";
    sim.send({ type: "manualSend" });
    sim.release();
    NodeAssert.deepEqual(sim.sent, ["do it differently"]);
  });
});

describe("requests (tests 10–16)", () => {
  it("10: an approval opens while finishing: frozen until it closes, then 5 s more", () => {
    const sim = new Sim();
    sim.enable();
    sim.speakAndStop();
    sim.send({ type: "requestsChanged", list: [approval("a")] });
    sim.send({ type: "committed", start: 0, text: "next step", ...sim.tag() });
    sim.draft = "next step";
    sim.release();
    // The prompt plays first.
    NodeAssert.equal(sim.state.mode, "playing");
    sim.finishPlayback();
    sim.tickFor(20_000);
    NodeAssert.equal(sim.sent.length, 0);
    NodeAssert.equal(sim.state.held?.deadline, null);
    sim.send({ type: "requestsChanged", list: [] });
    NodeAssert.equal(sim.state.held?.deadline, sim.now + 5000);
    sim.tickFor(5000);
    sim.release();
    NodeAssert.deepEqual(sim.sent, ["next step"]);
  });

  it("11: two approvals open, the first closes: still frozen", () => {
    const sim = new Sim();
    sim.enable();
    sim.utter("held message");
    sim.send({ type: "requestsChanged", list: [approval("a"), approval("b")] });
    sim.release();
    sim.finishPlayback();
    sim.finishPlayback();
    NodeAssert.equal(sim.state.mode, "listening");
    sim.send({ type: "requestsChanged", list: [approval("b")] });
    NodeAssert.equal(sim.state.held?.deadline, null);
    sim.tickFor(10_000);
    NodeAssert.equal(sim.sent.length, 0);
    sim.send({ type: "requestsChanged", list: [] });
    sim.tickFor(5000);
    sim.release();
    NodeAssert.deepEqual(sim.sent, ["held message"]);
  });

  it("12: a request already open at enable or thread switch is tracked from the start", () => {
    const sim = new Sim();
    sim.enable([approval("a")]);
    NodeAssert.ok(sim.state.requests.has("a"));
    sim.send({ type: "ownerChanged", owner: OTHER, requests: [question("q")] });
    NodeAssert.ok(sim.state.requests.has("q"));
    NodeAssert.ok(!sim.state.requests.has("a"));
  });

  it("13: countdown ends, then a request opens before release: nothing sent (S3)", () => {
    const sim = new Sim();
    sim.enable();
    sim.utter("deploy");
    sim.tickFor(5000);
    NodeAssert.equal(sim.state.after, "send");
    sim.send({ type: "requestsChanged", list: [approval("a")] });
    sim.release();
    NodeAssert.equal(sim.sent.length, 0);
    NodeAssert.notEqual(sim.state.mode, "sending");
  });

  it("14: yes → confirm approves; yes → other speech refuses and drops; no declines at once", () => {
    const sim = new Sim();
    sim.enable([approval("a")]);
    sim.utter("yes");
    NodeAssert.equal(sim.state.requests.get("a")?.pendingGrant, "accept");
    NodeAssert.ok(!sim.log.some((e) => e.type === "respondApproval"));
    NodeAssert.equal(sim.state.mode, "playing"); // "Yes? Say confirm."
    sim.finishPlayback();
    sim.utter("confirm");
    NodeAssert.deepEqual(sim.find("respondApproval", sim.log), {
      type: "respondApproval",
      requestId: "a",
      decision: "accept",
    });

    const drop = new Sim();
    drop.enable([approval("a")]);
    drop.utter("yes");
    drop.finishPlayback();
    drop.utter("what does it run?");
    NodeAssert.equal(drop.state.requests.get("a")?.pendingGrant, null);
    drop.finishPlayback();
    drop.utter("confirm");
    NodeAssert.ok(!drop.log.some((e) => e.type === "respondApproval"));

    const no = new Sim();
    no.enable([approval("a")]);
    no.utter("no");
    NodeAssert.deepEqual(no.find("respondApproval", no.log), {
      type: "respondApproval",
      requestId: "a",
      decision: "decline",
    });
  });

  it("15: 'Say confirm.' plays with the recorder off, so its echo can't be heard", () => {
    const sim = new Sim();
    sim.enable([approval("a")]);
    sim.utter("yes");
    NodeAssert.equal(sim.state.recorder, "idle");
    NodeAssert.equal(sim.find("speak")?.text, "Yes? Say confirm.");
    sim.send({ type: "spoken" });
    NodeAssert.equal(sim.state.mode, "echo-tail");
    // An echo of "confirm" can't be routed: no recording is running.
    const before = sim.state;
    sim.send({
      type: "routed",
      result: { kind: "consumed", action: { kind: "confirm", requestId: "a" } },
      ...sim.tag(),
    });
    NodeAssert.equal(sim.fx.length, 0);
    NodeAssert.equal(
      sim.state.requests.get("a")?.pendingGrant,
      before.requests.get("a")?.pendingGrant,
    );
  });

  it("I2: a forged 'confirm' with no pending grant grants nothing", () => {
    const sim = new Sim();
    sim.enable([approval("a")]);
    sim.speakAndStop();
    sim.send({
      type: "routed",
      result: { kind: "consumed", action: { kind: "confirm", requestId: "a" } },
      ...sim.tag(),
    });
    NodeAssert.ok(!sim.has("respondApproval"));
  });

  it("16: multi-select 'one and three', then 'done'", () => {
    const sim = new Sim();
    sim.enable([question("q", true)]);
    sim.utter("one and three");
    const picks = sim.log.filter((e) => e.type === "selectOption");
    NodeAssert.deepEqual(picks, [
      { type: "selectOption", questionId: "q", value: "pg" },
      { type: "selectOption", questionId: "q", value: "files" },
    ]);
    sim.utter("done");
    NodeAssert.ok(sim.has("advanceQuestion", sim.log));
  });

  it("unmatched speech while a request is open is refused, not drafted", () => {
    const sim = new Sim();
    sim.enable([approval("a")]);
    sim.utter("what does it run?");
    NodeAssert.equal(sim.draft, "");
    NodeAssert.equal(sim.find("speak")?.text, "Not sent: say approve or decline.");
  });
});

describe("playback (tests 17–19)", () => {
  it("17: a turn ends while you speak: the summary waits, then plays from listening", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "turnStarted" });
    sim.send({ type: "speechStarted", since: sim.now, ...sim.tag() });
    sim.send({
      type: "turnEnded",
      outcome: "completed",
      answer: "I fixed the test. It passes now.",
    });
    NodeAssert.equal(sim.state.mode, "hearing");
    NodeAssert.ok(!sim.has("speak", sim.log));
    sim.send({ type: "speechEnded", ...sim.tag() });
    sim.send({ type: "committed", start: 0, text: "thanks", ...sim.tag() });
    sim.release();
    NodeAssert.equal(sim.state.mode, "playing");
    NodeAssert.equal(sim.state.recorder, "idle");
    sim.send({ type: "spoken" });
    NodeAssert.equal(sim.state.recorder, "idle");
    sim.advance(399);
    sim.send({ type: "tick" });
    NodeAssert.equal(sim.state.mode, "echo-tail");
    sim.advance(1);
    sim.send({ type: "tick" });
    NodeAssert.equal(sim.state.mode, "listening");
    NodeAssert.ok(sim.has("startRecording"));
  });

  it("18: a turn ends while held: frozen during playback, 5 s again after", () => {
    const sim = new Sim();
    sim.enable();
    sim.utter("next");
    sim.tickFor(2000);
    sim.send({ type: "turnEnded", outcome: "completed", answer: "Done." });
    sim.release();
    NodeAssert.equal(sim.state.mode, "playing");
    NodeAssert.equal(sim.state.held?.deadline, null);
    sim.advance(10_000);
    sim.finishPlayback();
    NodeAssert.equal(sim.state.held?.deadline, sim.now + 5000);
    NodeAssert.equal(sim.sent.length, 0);
  });

  it("19: Kokoro down: speakFailed, back to listening, one toast", () => {
    const sim = new Sim();
    sim.enable();
    for (let i = 0; i < 2; i++) {
      sim.send({ type: "turnEnded", outcome: "completed", answer: `Answer ${i}.` });
      sim.release();
      NodeAssert.equal(sim.state.mode, "playing");
      sim.send({ type: "speakFailed" });
      sim.release();
      NodeAssert.equal(sim.state.mode, "listening");
    }
    NodeAssert.equal(sim.log.filter((e) => e.type === "toast").length, 1);
  });

  it("a failed turn is spoken as a failure (T14)", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "turnEnded", outcome: "failed" });
    sim.release();
    NodeAssert.equal(sim.find("speak")?.text, "The turn failed. Details are on screen.");
  });

  it("request prompts play before summaries (I7)", () => {
    const sim = new Sim();
    sim.enable();
    sim.speakAndStop();
    sim.send({ type: "turnEnded", outcome: "completed", answer: "Summary." });
    sim.send({ type: "requestsChanged", list: [approval("a", { summary: "Run npm test" })] });
    sim.send({ type: "committed", start: 0, text: "hi", ...sim.tag() });
    sim.release();
    NodeAssert.equal(sim.find("speak")?.text, "Run npm test. Say approve or decline.");
  });

  it("a profile without TTS shows prompts instead of playing them", () => {
    const sim = new Sim({}, { ...LOCAL_PROFILE, tts: null });
    sim.enable([]);
    sim.send({ type: "requestsChanged", list: [approval("a")] });
    NodeAssert.equal(sim.state.mode, "listening");
    NodeAssert.ok(sim.has("toast"));
    NodeAssert.ok(!sim.has("cancelRecording"));
  });
});

describe("owner, errors, limits (tests 20–25)", () => {
  it("20: switch thread while finishing: the old transcript is dropped", () => {
    const sim = new Sim();
    sim.enable();
    sim.speakAndStop();
    const oldTag = sim.tag();
    sim.send({ type: "ownerChanged", owner: OTHER, requests: [] });
    NodeAssert.ok(sim.has("cancelRecording"));
    sim.send({ type: "committed", start: 0, text: "for the old thread", ...oldTag });
    NodeAssert.equal(sim.state.held, null);
    sim.release();
    NodeAssert.equal(sim.find("startSession")?.owner, OTHER);
    sim.tickFor(10_000);
    NodeAssert.equal(sim.sent.length, 0);
  });

  it("21: switch thread while off: the mic stays off", () => {
    const sim = new Sim();
    sim.send({ type: "ownerChanged", owner: OTHER, requests: [] });
    NodeAssert.equal(sim.fx.length, 0);
    NodeAssert.equal(sim.state.mode, "off");
  });

  it("22: a transient error, then a good utterance resets the counter; two in a row: off", () => {
    const sim = new Sim();
    sim.enable();
    sim.speakAndStop();
    sim.send({ type: "recorderPhase", phase: "error", errorCode: "stream-failed", ...sim.tag() });
    NodeAssert.equal(sim.state.consecutiveErrors, 1);
    sim.release();
    sim.utter("hello");
    NodeAssert.equal(sim.state.consecutiveErrors, 0);
    for (let i = 0; i < 2; i++) {
      sim.speakAndStop();
      sim.send({ type: "recorderPhase", phase: "error", errorCode: "stream-failed", ...sim.tag() });
      sim.release();
    }
    NodeAssert.equal(sim.state.mode, "off");
  });

  it("23: after a transcription failure the restart doesn't replay old audio", () => {
    const sim = new Sim();
    sim.enable();
    sim.speakAndStop();
    sim.send({
      type: "recorderPhase",
      phase: "error",
      errorCode: "transcription-failed",
      ...sim.tag(),
    });
    sim.release();
    const cancel = sim.log.findLastIndex((e) => e.type === "cancelRecording");
    const restart = sim.log.findLastIndex((e) => e.type === "startRecording");
    NodeAssert.ok(cancel >= 0 && cancel < restart, "the stored retry is cleared before restarting");
  });

  it("24: five minutes of silence: cancelled, not transcribed; paused only if no turn ran", () => {
    const idle = new Sim();
    idle.enable();
    idle.advance(5 * 60_000);
    idle.send({ type: "capReached", ...idle.tag() });
    NodeAssert.ok(idle.has("cancelRecording"));
    NodeAssert.ok(!idle.has("stopRecording"));
    idle.release();
    NodeAssert.equal(idle.state.mode, "paused");

    const busy = new Sim();
    busy.enable();
    busy.send({ type: "turnStarted" });
    busy.advance(5 * 60_000);
    busy.send({ type: "capReached", ...busy.tag() });
    busy.release();
    NodeAssert.equal(busy.state.mode, "listening");
  });

  it("25: speech ongoing at the cap is transcribed as usual", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "speechStarted", since: sim.now, ...sim.tag() });
    sim.send({ type: "capReached", ...sim.tag() });
    NodeAssert.ok(sim.has("stopRecording"));
    NodeAssert.equal(sim.state.mode, "finishing");
  });

  it("fatal mic errors turn the loop off at once (T23)", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({
      type: "recorderPhase",
      phase: "error",
      errorCode: "microphone-blocked",
      message: "Allow the microphone.",
      ...sim.tag(),
    });
    NodeAssert.equal(sim.state.mode, "off");
    NodeAssert.deepEqual(sim.find("toast"), { type: "toast", message: "Allow the microphone." });
  });

  it("a hearing utterance is ended at 60 s whatever ends speech", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "speechStarted", since: sim.now, ...sim.tag() });
    sim.tickFor(60_000);
    NodeAssert.equal(sim.state.mode, "finishing");
  });
});

describe("switching voice providers (tests 28–34)", () => {
  it("28: switch while listening: cancelled; the next utterance goes to the new destination", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "profileChanged", profile: OPENAI });
    NodeAssert.ok(sim.has("cancelRecording"));
    NodeAssert.equal(view(sim.state, sim.now).pendingProfileId, "OpenAI"); // I13
    sim.release();
    NodeAssert.equal(sim.state.profile.id, "OpenAI");
    NodeAssert.equal(sim.find("startSession")?.profile.id, "OpenAI");
  });

  it("29: switch while hearing: this utterance on the old provider, the next on the new", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "speechStarted", since: sim.now, ...sim.tag() });
    sim.send({ type: "profileChanged", profile: OPENAI });
    NodeAssert.ok(!sim.has("cancelRecording"));
    NodeAssert.equal(sim.state.profile.id, "Local");
    sim.advance(500);
    sim.send({ type: "speechEnded", ...sim.tag() });
    sim.send({ type: "committed", start: 0, text: "old provider", ...sim.tag() });
    sim.release();
    NodeAssert.equal(sim.state.profile.id, "OpenAI");
    NodeAssert.equal(sim.find("startSession")?.profile.id, "OpenAI");
  });

  it("30: switch while a summary plays: the clip finishes; the next clip uses the new voice", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "turnEnded", outcome: "completed", answer: "First." });
    sim.send({ type: "requestsChanged", list: [approval("a")] });
    sim.release();
    NodeAssert.equal(sim.find("speak")?.tts.providerId, "kokoro-local");
    sim.send({ type: "profileChanged", profile: OPENAI });
    NodeAssert.ok(!sim.has("stopSpeaking"));
    sim.finishPlayback();
    NodeAssert.equal(sim.find("speak")?.tts.providerId, "openai");
  });

  it("31: switch to a provider with no grant: paused, consent asked, nothing sent first", () => {
    const sim = new Sim();
    sim.enable();
    sim.utter("held message");
    sim.send({ type: "profileChanged", profile: ELEVEN });
    sim.release();
    NodeAssert.equal(sim.state.mode, "paused");
    NodeAssert.ok(sim.has("requestConsent"));
    NodeAssert.ok(
      !sim.log.some(
        (e) =>
          (e.type === "startSession" || e.type === "startRecording") &&
          e.profile.id === "ElevenLabs",
      ),
    );
    sim.tickFor(10_000);
    NodeAssert.equal(sim.sent.length, 0);
    sim.send({ type: "grantsChanged", grantedProfiles: ["Local", "OpenAI", "ElevenLabs"] });
    NodeAssert.equal(sim.state.mode, "listening");
    NodeAssert.equal(sim.find("startSession")?.profile.id, "ElevenLabs");
  });

  it("31b: dismissing consent drops the waiting profile; it is never used later", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "profileChanged", profile: ELEVEN });
    sim.release();
    sim.send({ type: "consentDismissed" });
    NodeAssert.equal(sim.state.pendingProfile, null);
    sim.send({ type: "enable", owner: OWNER, requests: [], grantedProfiles: ["Local", "OpenAI"] });
    sim.send({ type: "recorderPhase", phase: "recording", ...sim.tag() });
    sim.utter("hi");
    NodeAssert.ok(
      !sim.log.some(
        (e) => "profile" in e && e.profile.id === "ElevenLabs" && e.type !== "requestConsent",
      ),
    );
  });

  it("31c: an ungranted switch while hearing lets the utterance finish first", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "speechStarted", since: sim.now, ...sim.tag() });
    sim.send({ type: "profileChanged", profile: ELEVEN });
    NodeAssert.equal(sim.state.mode, "hearing");
    sim.send({ type: "speechEnded", ...sim.tag() });
    sim.send({ type: "committed", start: 0, text: "finished", ...sim.tag() });
    sim.release();
    NodeAssert.equal(sim.state.mode, "paused");
    NodeAssert.equal(sim.state.profile.id, "Local");
  });

  it("32: provider fails twice: fallback to Local only when marked; never another cloud", () => {
    const fallsBack = new Sim({ fallback: { profile: LOCAL_PROFILE, location: "local" } }, OPENAI);
    fallsBack.enable();
    for (let i = 0; i < 2; i++) {
      fallsBack.speakAndStop();
      fallsBack.send({ type: "providerError", code: "rate-limit", ...fallsBack.tag() });
      fallsBack.release();
    }
    NodeAssert.equal(fallsBack.state.profile.id, "Local");
    NodeAssert.equal(fallsBack.state.mode, "listening");

    const cloudFallback = new Sim({ fallback: { profile: ELEVEN, location: "cloud" } }, OPENAI);
    cloudFallback.enable([], ["Local", "OpenAI", "ElevenLabs"]);
    for (let i = 0; i < 2; i++) {
      cloudFallback.speakAndStop();
      cloudFallback.send({ type: "providerError", code: "unavailable", ...cloudFallback.tag() });
      cloudFallback.release();
    }
    NodeAssert.equal(cloudFallback.state.mode, "off");
    NodeAssert.equal(cloudFallback.state.profile.id, "OpenAI");

    const ungranted = new Sim({ fallback: { profile: LOCAL_PROFILE, location: "local" } }, OPENAI);
    ungranted.enable([], ["OpenAI"]);
    for (let i = 0; i < 2; i++) {
      ungranted.speakAndStop();
      ungranted.send({ type: "providerError", code: "rate-limit", ...ungranted.tag() });
      ungranted.release();
    }
    NodeAssert.equal(ungranted.state.mode, "off", "an ungranted fallback is never used");

    const none = new Sim({}, OPENAI);
    none.enable();
    for (let i = 0; i < 2; i++) {
      none.speakAndStop();
      none.send({ type: "providerError", code: "missing-key", ...none.tag() });
      none.release();
    }
    NodeAssert.equal(none.state.mode, "off");
  });

  it("33: provider speech events after a switch are dropped by the recording tag", () => {
    const sim = new Sim();
    sim.enable();
    const oldTag = sim.tag();
    sim.send({ type: "profileChanged", profile: OPENAI });
    sim.release();
    sim.send({ type: "speechStarted", since: sim.now, ...oldTag });
    NodeAssert.equal(sim.state.mode, "listening");
    sim.send({ type: "speechStarted", since: sim.now, ...sim.tag() });
    NodeAssert.equal(sim.state.mode, "hearing");
  });

  it("34: a held 3 s countdown when you switch restarts after the switch; nothing sent twice", () => {
    const sim = new Sim();
    sim.enable();
    sim.utter("held");
    sim.tickFor(2000);
    sim.send({ type: "profileChanged", profile: OPENAI });
    sim.tickFor(5000); // a slow release: settling must not let it expire
    sim.release();
    NodeAssert.equal(sim.state.held?.deadline, sim.now + 5000);
    sim.tickFor(5000);
    sim.release();
    sim.send({ type: "submitted" });
    sim.tickFor(10_000);
    NodeAssert.deepEqual(sim.sent, ["held"]);
  });

  it("A → B → A before settling cancels the pending switch", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "speechStarted", since: sim.now, ...sim.tag() });
    sim.send({ type: "profileChanged", profile: OPENAI });
    sim.send({ type: "profileChanged", profile: LOCAL_PROFILE });
    NodeAssert.equal(sim.state.pendingProfile, null);
  });

  it("a second switch while settling replaces the first", () => {
    const sim = new Sim();
    sim.enable([], ["Local", "OpenAI", "ElevenLabs"]);
    sim.send({ type: "profileChanged", profile: OPENAI });
    sim.send({ type: "profileChanged", profile: ELEVEN });
    sim.release();
    NodeAssert.equal(sim.state.profile.id, "ElevenLabs");
  });

  it("spoken switching goes only to a granted profile", () => {
    const sim = new Sim();
    sim.enable();
    sim.utter("use OpenAI voice", [OPENAI, ELEVEN]);
    NodeAssert.equal(sim.state.profile.id, "OpenAI");
    sim.utter("use ElevenLabs voice", [OPENAI, ELEVEN]);
    NodeAssert.equal(sim.state.profile.id, "OpenAI");
    NodeAssert.equal(sim.draft, "");
  });
});

describe("other rows", () => {
  it("T1 needs consent; T3 arming error turns off", () => {
    const sim = new Sim();
    sim.send({ type: "enable", owner: OWNER, requests: [], grantedProfiles: [] });
    NodeAssert.equal(sim.state.mode, "off");
    NodeAssert.ok(sim.has("requestConsent"));
    NodeAssert.ok(!sim.has("startSession"));
    sim.send({ type: "enable", owner: OWNER, requests: [], grantedProfiles: ["Local"] });
    NodeAssert.equal(sim.state.mode, "arming");
    NodeAssert.ok(sim.has("unlockAudio"));
    sim.send({
      type: "recorderPhase",
      phase: "error",
      errorCode: "microphone-blocked",
      ...sim.tag(),
    });
    NodeAssert.equal(sim.state.mode, "off");
  });

  it("T18: disable keeps the draft; re-enabling waits for the mic's release", () => {
    const sim = new Sim();
    sim.enable();
    sim.utter("keep me");
    sim.send({ type: "disable" });
    NodeAssert.equal(sim.state.mode, "off");
    NodeAssert.equal(sim.draft, "keep me");
    sim.send({ type: "enable", owner: OWNER, requests: [], grantedProfiles: ["Local"] });
    NodeAssert.ok(!sim.has("startRecording") && !sim.has("startSession"), "waits for release");
    sim.release();
    NodeAssert.ok(sim.has("startRecording") || sim.has("startSession"));
  });

  it("T18: losing consent turns the loop off", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "grantsChanged", grantedProfiles: [] });
    NodeAssert.equal(sim.state.mode, "off");
    NodeAssert.ok(sim.has("cancelRecording"));
  });

  it("T20: switching thread while playing stops playback and drops the queue", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "turnEnded", outcome: "completed", answer: "A." });
    sim.send({ type: "turnEnded", outcome: "completed", answer: "B." });
    sim.release();
    sim.send({ type: "ownerChanged", owner: OTHER, requests: [] });
    NodeAssert.ok(sim.has("stopSpeaking"));
    NodeAssert.equal(sim.state.speakQueue.length, 0);
  });

  it("T20 settles even though the old owner's release arrives after the switch", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "ownerChanged", owner: OTHER, requests: [] });
    sim.release();
    NodeAssert.equal(sim.state.mode, "listening");
  });

  it("'stop listening' pauses (T7)", () => {
    const sim = new Sim();
    sim.enable();
    sim.utter("stop listening");
    NodeAssert.equal(sim.state.mode, "paused");
  });

  it("a recording that ends with nothing committed doesn't leave the loop finishing", () => {
    const sim = new Sim();
    sim.enable();
    sim.utter("held message");
    sim.speakAndStop();
    sim.send({ type: "recorderPhase", phase: "idle", ...sim.tag() });
    NodeAssert.equal(sim.state.mode, "settling");
    sim.release();
    NodeAssert.equal(sim.state.mode, "listening");
    NodeAssert.equal(sim.state.held?.text, "held message");
  });

  it("a recording ended elsewhere while arming, listening or hearing: released, listening again", () => {
    for (const mode of ["arming", "listening", "hearing"] as const) {
      const sim = new Sim();
      if (mode === "arming") {
        sim.send({ type: "enable", owner: OWNER, requests: [], grantedProfiles: ["Local"] });
      } else {
        sim.enable();
        sim.utter("held message");
      }
      if (mode === "hearing") sim.send({ type: "speechStarted", since: sim.now, ...sim.tag() });
      NodeAssert.equal(sim.state.mode, mode);
      const ended = sim.tag();
      sim.send({ type: "recorderPhase", phase: "idle", ...ended });
      NodeAssert.equal(sim.state.mode, "settling", mode);
      NodeAssert.equal(sim.state.after, "listen", mode);
      NodeAssert.ok(sim.has("cancelRecording") && sim.has("awaitReleased"), mode);
      NodeAssert.ok(!sim.has("startRecording") && !sim.has("startSession"), `${mode}: I3`);
      sim.release();
      NodeAssert.equal(sim.state.mode, "listening", mode);
      NodeAssert.ok(sim.has("startRecording"), mode);
      NodeAssert.notEqual(sim.state.rec, ended.rec, mode);
      NodeAssert.deepEqual(sim.sent, [], mode);
      NodeAssert.equal(sim.state.held?.text, mode === "arming" ? undefined : "held message");
      NodeAssert.equal(sim.state.consecutiveErrors, 0, mode);
    }
  });

  it("T9: no speech re-listens silently", () => {
    const sim = new Sim();
    sim.enable();
    sim.speakAndStop();
    sim.send({ type: "recorderPhase", phase: "error", errorCode: "no-speech", ...sim.tag() });
    sim.release();
    NodeAssert.equal(sim.state.mode, "listening");
    NodeAssert.equal(sim.state.consecutiveErrors, 0);
    NodeAssert.ok(!sim.log.some((e) => e.type === "toast"));
  });

  it("the editor is frozen only while arming, hearing and finishing", () => {
    const sim = new Sim();
    const seen = new Map<string, boolean>();
    const note = () => seen.set(sim.state.mode, sim.state.editorFrozen);
    sim.send({ type: "enable", owner: OWNER, requests: [], grantedProfiles: ["Local"] });
    note();
    sim.send({ type: "recorderPhase", phase: "recording", ...sim.tag() });
    note();
    sim.send({ type: "speechStarted", since: 0, ...sim.tag() });
    note();
    sim.send({ type: "speechEnded", ...sim.tag() });
    note();
    sim.send({ type: "committed", start: 0, text: "hi", ...sim.tag() });
    note();
    sim.send({ type: "turnEnded", outcome: "completed", answer: "Done." });
    sim.release();
    note();
    sim.send({ type: "spoken" });
    note();
    sim.advance(400);
    sim.send({ type: "tick" });
    sim.tickFor(5000);
    note();
    sim.release();
    note();
    sim.send({ type: "submitted" });
    sim.send({ type: "pause" });
    note();
    sim.release();
    note();
    sim.send({ type: "disable" });
    note();
    NodeAssert.deepEqual(Object.fromEntries(seen), {
      arming: true,
      listening: false,
      hearing: true,
      finishing: true,
      settling: false,
      playing: false,
      "echo-tail": false,
      sending: false,
      paused: false,
      off: false,
    });
  });

  it("a duplicate release can't mark a live mic idle", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "released", seq: sim.state.releaseSeq });
    NodeAssert.equal(sim.state.recorder, "active");
    sim.send({ type: "pause" });
    NodeAssert.ok(sim.has("cancelRecording"));
  });
});

describe("agy code review regressions (reducer)", () => {
  it("1: a late event from a cancelled recording can't arm a restarted loop", () => {
    const sim = new Sim();
    sim.send({ type: "enable", owner: OWNER, requests: [], grantedProfiles: ["Local"] });
    const old = sim.tag();
    sim.send({ type: "disable" });
    sim.send({ type: "enable", owner: OWNER, requests: [], grantedProfiles: ["Local"] });
    sim.send({ type: "recorderPhase", phase: "recording", ...old });
    NodeAssert.equal(sim.state.mode, "arming");
    sim.release();
    NodeAssert.ok(sim.has("startSession") || sim.has("startRecording"));
    sim.send({ type: "recorderPhase", phase: "recording", ...sim.tag() });
    NodeAssert.equal(sim.state.mode, "listening");
    NodeAssert.equal(sim.state.recorder, "active");
  });

  it("2: typing while hearing: the utterance is committed but never held or sent", () => {
    for (const delay of [5000, 0]) {
      const sim = new Sim({ sendDelayMs: delay });
      sim.enable();
      sim.send({ type: "speechStarted", since: sim.now, ...sim.tag() });
      sim.send({ type: "draftEdited" });
      sim.send({ type: "speechEnded", ...sim.tag() });
      sim.send({ type: "committed", start: 12, text: " ok", ...sim.tag() });
      sim.release();
      NodeAssert.equal(sim.state.held, null);
      NodeAssert.equal(sim.state.mode, "paused");
      sim.tickFor(10_000);
      NodeAssert.equal(sim.sent.length, 0, `delay ${delay}`);
    }
  });

  it("3: typing after a Send click, before release, sends nothing (S3)", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "manualSend" });
    sim.send({ type: "draftEdited" });
    sim.release();
    NodeAssert.equal(sim.sent.length, 0);
    NodeAssert.notEqual(sim.state.mode, "sending");
  });

  it("4: speech queued for one thread never plays on another", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "speechStarted", since: sim.now, ...sim.tag() });
    sim.send({ type: "turnEnded", outcome: "completed", answer: "Thread one answer." });
    sim.send({ type: "profileChanged", profile: ELEVEN });
    sim.send({ type: "speechEnded", ...sim.tag() });
    sim.send({ type: "committed", start: 0, text: "hi", ...sim.tag() });
    sim.release();
    NodeAssert.equal(sim.state.mode, "paused");
    sim.send({ type: "ownerChanged", owner: OTHER, requests: [] });
    sim.send({ type: "grantsChanged", grantedProfiles: ["Local", "OpenAI", "ElevenLabs"] });
    NodeAssert.ok(!sim.log.some((e) => e.type === "speak" && e.text.includes("Thread one")));
  });

  it("5: a provider error while arming is a transient error, with fallback", () => {
    const sim = new Sim({ fallback: { profile: LOCAL_PROFILE, location: "local" } }, OPENAI);
    sim.send({ type: "enable", owner: OWNER, requests: [], grantedProfiles: ["Local", "OpenAI"] });
    for (let i = 0; i < 2; i++) {
      sim.send({ type: "providerError", code: "rate-limit", ...sim.tag() });
      sim.release();
    }
    NodeAssert.equal(sim.state.profile.id, "Local");
    NodeAssert.equal(sim.state.mode, "listening");
  });

  it("6: a thread switch doesn't revive a loop settling to off or pause", () => {
    for (const how of ["errors", "typing"] as const) {
      const sim = new Sim();
      sim.enable();
      if (how === "errors") {
        sim.state = { ...sim.state, consecutiveErrors: 1 };
        sim.send({
          type: "recorderPhase",
          phase: "error",
          errorCode: "stream-failed",
          ...sim.tag(),
        });
      } else {
        sim.send({ type: "draftEdited" });
      }
      sim.send({ type: "ownerChanged", owner: OTHER, requests: [] });
      sim.release();
      NodeAssert.equal(sim.state.mode, how === "errors" ? "off" : "paused", how);
      NodeAssert.equal(sim.state.recorder, "idle");
    }
  });

  it("7: disabling drops an ungranted waiting profile; re-enabling uses the profile", () => {
    const sim = new Sim();
    sim.enable([], ["Local"]);
    sim.send({ type: "profileChanged", profile: ELEVEN });
    sim.release();
    NodeAssert.equal(sim.state.awaitingConsent, true);
    sim.send({ type: "disable" });
    NodeAssert.equal(sim.state.pendingProfile, null);
    NodeAssert.equal(sim.state.awaitingConsent, false);
    sim.send({ type: "enable", owner: OWNER, requests: [], grantedProfiles: ["Local"] });
    NodeAssert.equal(sim.state.mode, "arming");
    NodeAssert.equal(sim.state.profile.id, "Local");
  });

  it("8: granting consent asked for at enable starts the loop", () => {
    const sim = new Sim({}, ELEVEN);
    sim.send({ type: "enable", owner: OWNER, requests: [], grantedProfiles: ["Local"] });
    NodeAssert.equal(sim.state.mode, "off");
    NodeAssert.equal(sim.state.awaitingConsent, true);
    sim.send({ type: "grantsChanged", grantedProfiles: ["Local", "ElevenLabs"] });
    NodeAssert.equal(sim.state.awaitingConsent, false);
    NodeAssert.equal(sim.state.mode, "arming");
    NodeAssert.equal(sim.find("startSession")?.profile.id, "ElevenLabs");
  });

  it("9: a running turn doesn't carry over to another thread", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "turnStarted" });
    sim.send({ type: "ownerChanged", owner: OTHER, requests: [] });
    sim.release();
    NodeAssert.equal(sim.state.turnRunning, false);
    sim.advance(5 * 60_000);
    sim.send({ type: "capReached", ...sim.tag() });
    sim.release();
    NodeAssert.equal(sim.state.mode, "paused");
  });

  it("10: after an arming error, re-enabling starts a new session", () => {
    const sim = new Sim();
    sim.send({ type: "enable", owner: OWNER, requests: [], grantedProfiles: ["Local"] });
    sim.send({
      type: "recorderPhase",
      phase: "error",
      errorCode: "microphone-blocked",
      ...sim.tag(),
    });
    sim.release();
    sim.send({ type: "enable", owner: OWNER, requests: [], grantedProfiles: ["Local"] });
    NodeAssert.ok(sim.has("startSession"));
  });

  it("11: changing only the voice is a switch", () => {
    const sim = new Sim({}, OPENAI);
    sim.enable([], ["OpenAI"]);
    const nova = { ...OPENAI, tts: { providerId: "openai", voice: "nova" } };
    sim.send({ type: "profileChanged", profile: nova });
    sim.release();
    NodeAssert.equal(sim.state.profile.tts?.voice, "nova");
  });

  it("12: pause drops a waiting send; losing consent while paused turns off", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "manualSend" });
    sim.send({ type: "pause" });
    sim.release();
    NodeAssert.equal(sim.state.mode, "paused");
    NodeAssert.equal(sim.state.sendReason, null);
    NodeAssert.equal(sim.sent.length, 0);
    sim.send({ type: "grantsChanged", grantedProfiles: [] });
    NodeAssert.equal(sim.state.mode, "off");
  });
});
