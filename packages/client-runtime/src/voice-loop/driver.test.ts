// The driver end to end: mic levels → endpointer → reducer → effects, against
// a fake T3 that keeps the real controller's rules (see fakeT3.ts).

import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import { createDriver } from "./driver.ts";
import type { VoiceProfile } from "./types.ts";
import { LOCAL_PROFILE } from "./types.ts";
import { FakeWorld, flush } from "./testing/fakeT3.ts";
import { approval, ELEVEN, OPENAI, OTHER, OWNER, question } from "./testing/sim.ts";

async function start(
  world: FakeWorld,
  options: Parameters<typeof createDriver>[1] = {},
  granted = ["Local", "OpenAI"],
) {
  const driver = createDriver(world.ports(), options);
  driver.dispatch({ type: "enable", owner: OWNER, requests: [], grantedProfiles: granted });
  await flush();
  world.clock.advance(world.recorder.prepareMs);
  await flush();
  await world.quiet(600); // seed the noise floor
  return driver;
}

function clean(world: FakeWorld) {
  NodeAssert.deepEqual(world.recorder.violations, []);
  NodeAssert.equal(world.maxOverlapRecording, 0, "nothing played while recording");
}

describe("driver", () => {
  it("speaks, holds, sends once after 5 s, and listens again", async () => {
    const world = new FakeWorld();
    const driver = await start(world);
    NodeAssert.equal(driver.getState().mode, "listening");
    await world.say("fix the failing test");
    NodeAssert.equal(driver.getState().held?.text, "fix the failing test");
    await world.quiet(4000);
    NodeAssert.equal(world.sent.length, 0);
    await world.quiet(1500);
    NodeAssert.deepEqual(world.sentTexts(), ["fix the failing test"]);
    await flush();
    NodeAssert.equal(driver.getState().mode, "listening");
    NodeAssert.equal(world.recorder.mic, "recording");
    clean(world);
  });

  it("never starts a recording before the last one released the mic (I3)", async () => {
    const world = new FakeWorld();
    world.recorder.prepareMs = 200;
    const driver = await start(world);
    for (const text of ["one", "two", "send", "three", "never mind", "four"]) {
      await world.say(text);
      await world.quiet(300);
    }
    await world.quiet(6000);
    clean(world);
    NodeAssert.deepEqual(world.sentTexts(), ["one two", "four"]);
    driver.dispose();
  });

  it("approval by voice: 'yes' asks to confirm, 'confirm' approves; nothing is drafted", async () => {
    const world = new FakeWorld();
    const driver = await start(world);
    driver.dispatch({
      type: "requestsChanged",
      list: [approval("a", { summary: "Run npm test" })],
    });
    await flush();
    NodeAssert.equal(world.spoken.at(-1)?.text, "Run npm test? Say approve or decline.");
    NodeAssert.equal(world.recorder.mic, "idle", "the prompt plays with the mic off");
    await world.endClip();
    await world.quiet(400);
    await world.say("yes");
    NodeAssert.equal(world.answers.length, 0);
    NodeAssert.equal(world.spoken.at(-1)?.text, "Yes? Say confirm.");
    await world.endClip();
    await world.quiet(400);
    await world.say("confirm");
    NodeAssert.deepEqual(world.answers, [{ requestId: "a", decision: "accept" }]);
    NodeAssert.equal(world.draft, "");
    clean(world);
  });

  it("an old clip ending can't start the echo tail while a newer one plays (I4)", async () => {
    const world = new FakeWorld();
    const driver = await start(world);
    driver.dispatch({ type: "turnEnded", outcome: "completed", answer: "First answer." });
    await flush();
    NodeAssert.equal(driver.getState().mode, "playing");
    const first = world.clips[0]!;
    world.owner = OTHER;
    driver.dispatch({ type: "ownerChanged", owner: OTHER, requests: [] });
    await flush();
    driver.dispatch({ type: "requestsChanged", list: [approval("b")] });
    await flush();
    NodeAssert.equal(driver.getState().mode, "playing");
    NodeAssert.equal(world.audible(), 1);
    first.resolve(); // the stopped clip reports late
    await flush();
    world.clock.advance(1000);
    await flush();
    NodeAssert.equal(driver.getState().mode, "playing", "still playing the new prompt");
    NodeAssert.equal(world.recorder.mic, "idle");
    clean(world);
  });

  it("a transcript from before a thread switch reaches no draft (I6)", async () => {
    const world = new FakeWorld();
    const driver = await start(world);
    world.recorder.nextTranscript = "for the old thread";
    await world.levels(0.3, 600);
    // Quiet until speech ends, then switch thread while it is being transcribed.
    while (driver.getState().mode !== "finishing") {
      world.clock.advance(50);
      world.recorder.level(0.01);
      await flush(2);
    }
    NodeAssert.equal(world.recorder.mic, "transcribing");
    world.owner = OTHER;
    driver.dispatch({ type: "ownerChanged", owner: OTHER, requests: [] });
    await flush();
    await world.quiet(6000);
    NodeAssert.equal(world.draftOf(OWNER), "");
    NodeAssert.equal(world.draftOf(OTHER), "");
    NodeAssert.equal(world.sent.length, 0);
    NodeAssert.equal(world.recorder.starts.at(-1)?.owner, OTHER);
    NodeAssert.equal(world.recorder.mic, "recording", "the new thread is listening");
    clean(world);
  });

  it("a question opening and closing keeps the held message and listening goes on", async () => {
    const world = new FakeWorld();
    // The web loop has no text-to-speech yet: prompts are toasts and the mic stays on.
    const driver = await start(world, { initialProfile: { ...LOCAL_PROFILE, tts: null } });
    await world.say("fix the failing test");
    driver.dispatch({ type: "requestsChanged", list: [question("q")] });
    await world.quiet(300);
    NodeAssert.equal(world.recorder.mic, "recording");
    const starts = world.recorder.starts.length;
    // Closing the question cancels the recording it started, outside the loop.
    world.recorder.endFromOutside();
    driver.dispatch({ type: "requestsChanged", list: [] });
    await world.quiet(300);
    NodeAssert.equal(driver.getState().mode, "listening");
    NodeAssert.equal(world.recorder.mic, "recording", "a new recording, not a silent pill");
    NodeAssert.equal(world.recorder.starts.length, starts + 1);
    NodeAssert.equal(driver.getState().held?.text, "fix the failing test");
    NodeAssert.equal(world.sent.length, 0);
    await world.quiet(5500);
    NodeAssert.deepEqual(world.sentTexts(), ["fix the failing test"]);
    clean(world);
  });

  it("typing while listening pauses; nothing is sent", async () => {
    const world = new FakeWorld();
    const driver = await start(world);
    await world.say("draft words");
    driver.dispatch({ type: "draftEdited" });
    await flush();
    await world.quiet(8000);
    NodeAssert.equal(driver.getState().mode, "paused");
    NodeAssert.equal(world.sent.length, 0);
    NodeAssert.equal(world.recorder.mic, "idle");
    NodeAssert.ok(world.toasts.includes("Typing: hands-free paused"));
  });

  it("the editor is unfrozen while listening and frozen while you speak", async () => {
    const world = new FakeWorld();
    await start(world);
    NodeAssert.equal(world.frozen, false);
    world.recorder.nextTranscript = "hello";
    await world.levels(0.3, 300);
    NodeAssert.equal(world.frozen, true);
  });

  it("speech that fails to play: back to listening, one toast", async () => {
    const world = new FakeWorld();
    world.speechFails = true;
    const driver = await start(world);
    driver.dispatch({ type: "turnEnded", outcome: "completed", answer: "One." });
    await flush();
    driver.dispatch({ type: "turnEnded", outcome: "completed", answer: "Two." });
    await flush();
    await world.quiet(300);
    NodeAssert.equal(driver.getState().mode, "listening");
    NodeAssert.equal(world.toasts.filter((t) => t.startsWith("Couldn't play")).length, 1);
  });

  it("a speech port that throws counts as a failed clip", async () => {
    const world = new FakeWorld();
    world.speechThrows = true;
    const driver = await start(world);
    driver.dispatch({ type: "turnEnded", outcome: "completed", answer: "One." });
    await flush();
    await world.quiet(300);
    NodeAssert.equal(driver.getState().mode, "listening");
    NodeAssert.equal(world.recorder.mic, "recording");
  });

  it("switching profile while listening starts a new session on the new provider", async () => {
    const world = new FakeWorld();
    const driver = await start(world);
    driver.dispatch({ type: "profileChanged", profile: OPENAI });
    await flush();
    const last = world.recorder.starts.at(-1)!;
    NodeAssert.equal(last.profile.id, "OpenAI");
    NodeAssert.equal(last.newSession, true);
    clean(world);
  });

  it("server endpointing: the provider's events drive the loop, levels are ignored", async () => {
    const world = new FakeWorld();
    const driver = await start(world, {
      initialProfile: OPENAI,
      endpointing: (p: VoiceProfile) => (p.id === "OpenAI" ? "provider" : "level"),
    });
    await world.levels(0.5, 1000);
    NodeAssert.equal(driver.getState().mode, "listening", "levels don't start speech");
    world.recorder.nextTranscript = "from the provider";
    world.recorder.sink!.speechStarted();
    await flush();
    world.recorder.sink!.speechEnded();
    await flush();
    await world.quiet(100);
    NodeAssert.equal(driver.getState().held?.text, "from the provider");
  });

  it("a lost provider speech-end is ended at 60 s and transcribed", async () => {
    const world = new FakeWorld();
    const driver = await start(world, { initialProfile: OPENAI, endpointing: () => "provider" });
    world.recorder.nextTranscript = "long";
    world.recorder.sink!.speechStarted();
    await flush();
    NodeAssert.equal(driver.getState().mode, "hearing");
    world.clock.advance(60_000);
    await flush();
    await world.quiet(100);
    NodeAssert.equal(driver.getState().held?.text, "long");
    NodeAssert.equal(driver.getState().mode, "listening");
  });

  it("an ungranted switch asks for consent and sends nothing to that provider", async () => {
    const world = new FakeWorld();
    const driver = await start(world, {}, ["Local"]);
    driver.dispatch({ type: "profileChanged", profile: ELEVEN });
    await flush();
    NodeAssert.equal(driver.getState().mode, "paused");
    NodeAssert.deepEqual(world.consentAsked, ["ElevenLabs"]);
    NodeAssert.ok(!world.recorder.starts.some((s) => s.profile.id === "ElevenLabs"));
    driver.dispatch({ type: "grantsChanged", grantedProfiles: ["Local", "ElevenLabs"] });
    await flush();
    NodeAssert.equal(world.recorder.starts.at(-1)?.profile.id, "ElevenLabs");
  });

  it("the ticker runs only while something time-based is running", async () => {
    const world = new FakeWorld();
    const driver = await start(world, { initialProfile: LOCAL_PROFILE });
    NodeAssert.equal(world.clock.activeTimers, 0, "idle listening needs no ticks");
    world.recorder.nextTranscript = "hello";
    await world.levels(0.3, 300);
    NodeAssert.equal(driver.getState().mode, "hearing");
    NodeAssert.equal(world.clock.activeTimers, 1, "hearing ticks (60 s cap)");
    await world.quiet(900);
    await flush();
    NodeAssert.equal(world.clock.activeTimers, 1, "the countdown ticks");
    driver.dispatch({ type: "requestsChanged", list: [approval("a")] });
    await flush();
    NodeAssert.equal(driver.getState().mode, "playing");
    NodeAssert.equal(world.clock.activeTimers, 0, "frozen countdown, playing: no ticks");
    await world.endClip();
    NodeAssert.equal(world.clock.activeTimers, 1, "echo tail ticks");
    driver.dispatch({ type: "disable" });
    await flush();
    NodeAssert.equal(world.clock.activeTimers, 0);
  });

  it("dispose stops the mic, playback and ticks, and ignores late callbacks", async () => {
    const world = new FakeWorld();
    const driver = await start(world);
    const sink = world.recorder.sink!;
    driver.dispose();
    await flush();
    NodeAssert.equal(world.recorder.mic, "idle");
    NodeAssert.equal(world.frozen, false);
    sink.committed(0, "late");
    NodeAssert.equal(sink.routeTranscript("late"), "consumed");
    await flush();
    NodeAssert.equal(driver.getState().held, null);
    NodeAssert.equal(world.clock.activeTimers, 0);
  });

  it("dispose from inside a listener still turns everything off", async () => {
    const world = new FakeWorld();
    const driver = await start(world);
    driver.dispatch({ type: "turnEnded", outcome: "completed", answer: "Playing." });
    await flush();
    NodeAssert.equal(world.audible(), 1);
    driver.subscribe(() => driver.dispose());
    driver.dispatch({ type: "turnStarted" });
    await flush();
    NodeAssert.equal(world.audible(), 0, "playback stopped");
    NodeAssert.equal(world.recorder.mic, "idle");
    NodeAssert.equal(world.clock.activeTimers, 0);
  });
});

describe("driver against T3's sharp edges (agy driver review)", () => {
  it("1: a failed start is cancelled after its own clean-up, so the mic is released", async () => {
    const world = new FakeWorld();
    world.recorder.failNextStart = true;
    const driver = createDriver(world.ports());
    driver.dispatch({ type: "enable", owner: OWNER, requests: [], grantedProfiles: ["Local"] });
    await flush();
    NodeAssert.equal(driver.getState().mode, "off");
    NodeAssert.equal(world.recorder.mic, "idle");
    clean(world);
    driver.dispatch({ type: "enable", owner: OWNER, requests: [], grantedProfiles: ["Local"] });
    await flush();
    NodeAssert.equal(driver.getState().mode, "listening");
  });

  it("3: a start the recorder never answers times out instead of hanging", async () => {
    const world = new FakeWorld();
    const silent = world.ports();
    silent.recorder = {
      start: () => {},
      stop() {},
      cancel() {},
      released: () => Promise.resolve(),
    };
    const driver = createDriver(silent, { startTimeoutMs: 2000 });
    driver.dispatch({ type: "enable", owner: OWNER, requests: [], grantedProfiles: ["Local"] });
    await flush();
    NodeAssert.equal(driver.getState().mode, "arming");
    world.clock.advance(2250);
    await flush();
    NodeAssert.equal(driver.getState().mode, "off");
    NodeAssert.equal(world.frozen, false, "the editor isn't left frozen");
  });

  it("3: a start that rejects is a start error", async () => {
    const world = new FakeWorld();
    const ports = world.ports();
    ports.recorder = {
      start: () => Promise.reject(new Error("boom")),
      stop() {},
      cancel() {},
      released: () => Promise.resolve(),
    };
    const driver = createDriver(ports);
    driver.dispatch({ type: "enable", owner: OWNER, requests: [], grantedProfiles: ["Local"] });
    await flush();
    NodeAssert.equal(driver.getState().mode, "off");
  });

  it("4: a stored failed recording replayed at start reaches no draft", async () => {
    const world = new FakeWorld();
    world.recorder.storedRetry.set(OWNER, "old dictation");
    const driver = createDriver(world.ports(), { startTimeoutMs: 2000 });
    driver.dispatch({ type: "enable", owner: OWNER, requests: [], grantedProfiles: ["Local"] });
    await flush();
    NodeAssert.equal(world.draft, "");
    world.clock.advance(2250);
    await flush();
    await world.quiet(100);
    NodeAssert.notEqual(driver.getState().mode, "arming", "not stuck arming");
    NodeAssert.equal(world.draft, "");
  });

  it("5: speech still ends when repeated levels are dropped", async () => {
    const world = new FakeWorld();
    world.recorder.dedupeLevels = true;
    const driver = await start(world);
    await world.say("short note");
    await world.quiet(500);
    NodeAssert.equal(driver.getState().held?.text, "short note");
  });

  it("8: a slow start still seeds the noise floor from its first readings", async () => {
    const world = new FakeWorld();
    world.recorder.prepareMs = 1500;
    const driver = createDriver(world.ports());
    driver.dispatch({ type: "enable", owner: OWNER, requests: [], grantedProfiles: ["Local"] });
    await flush();
    world.clock.advance(1500);
    await flush();
    // A steady room level above the 0.04 default threshold.
    await world.levels(0.06, 3000);
    NodeAssert.equal(driver.getState().mode, "listening", "room noise isn't speech");
  });

  it("9: silence while a grant waits for 'confirm' doesn't drop the grant", async () => {
    const world = new FakeWorld();
    const driver = await start(world);
    driver.dispatch({ type: "requestsChanged", list: [approval("a")] });
    await flush();
    await world.endClip();
    await world.quiet(400);
    await world.say("yes");
    await world.endClip();
    await world.quiet(400);
    await world.say("   ");
    await world.quiet(400);
    NodeAssert.equal(driver.getState().requests.get("a")?.pendingGrant, "accept");
    await world.say("confirm");
    NodeAssert.deepEqual(world.answers, [{ requestId: "a", decision: "accept" }]);
  });

  it("10: a failed submit after dispose shows no toast", async () => {
    const world = new FakeWorld();
    const ports = world.ports();
    let reject: () => void = () => {};
    ports.composer = {
      ...ports.composer,
      submit: () => new Promise<void>((_, r) => (reject = () => r(new Error("x")))),
    };
    const driver = createDriver(ports);
    driver.dispatch({ type: "enable", owner: OWNER, requests: [], grantedProfiles: ["Local"] });
    await flush();
    driver.dispatch({ type: "manualSend" });
    await flush();
    NodeAssert.equal(driver.getState().mode, "sending");
    driver.dispose();
    reject();
    await flush();
    NodeAssert.ok(!world.toasts.includes("Couldn't send the message."));
  });

  it("revision 5: earcons reach the port, and command mode drafts only 'tell it' messages", async () => {
    const world = new FakeWorld();
    const driver = await start(world);
    NodeAssert.ok(world.earcons.includes("listening"));
    await world.say("command mode");
    await world.endClip();
    await world.quiet(600);
    NodeAssert.equal(driver.getState().listenMode, "command");
    await world.say("rename the module");
    await world.endClip();
    await world.quiet(600);
    NodeAssert.equal(world.draftOf(OWNER), "");
    NodeAssert.ok(world.earcons.includes("refused"));
    await world.say("tell it to rename the module");
    NodeAssert.equal(world.draftOf(OWNER), "rename the module");
    NodeAssert.ok(world.earcons.includes("heard"));
    driver.dispose();
    clean(world);
  });

  it("revision 5: 'what did you hear?' says the raw transcript", async () => {
    const world = new FakeWorld();
    const driver = await start(world);
    driver.dispatch({ type: "requestsChanged", list: [approval("a")] });
    await flush();
    await world.endClip();
    await world.quiet(600);
    await world.say("approve the migration later");
    await world.endClip();
    await world.quiet(600);
    await world.say("what did you hear");
    NodeAssert.equal(world.spoken.at(-1)?.text, "I heard: approve the migration later");
    driver.dispose();
    clean(world);
  });
});

describe("revision 6: barge-in on headphones, end to end", () => {
  it("speaking over a summary stops it, records with pre-roll, and the utterance is routed", async () => {
    const world = new FakeWorld();
    const driver = await start(world);
    driver.dispatch({ type: "outputChanged", route: "headphones" });
    driver.dispatch({ type: "turnEnded", outcome: "completed", answer: "One. Two. Three." });
    await flush();
    NodeAssert.equal(world.audible(), 1);
    NodeAssert.ok(world.meter, "meter armed with the clip");
    await world.meterLevels(0.01, 300); // the meter's floor
    await world.meterLevels(0.02, 200); // T3's voice leaking a little: no barge
    NodeAssert.equal(world.audible(), 1);
    await world.meterLevels(0.5, 350); // you speak
    NodeAssert.equal(world.audible(), 0, "clip stopped");
    NodeAssert.equal(world.meterHeld, 1, "the meter held the pre-roll");
    NodeAssert.equal(world.meter, null, "meter off");
    NodeAssert.equal(world.recorder.starts.at(-1)?.preRoll, true);
    NodeAssert.equal(driver.getState().mode, "hearing");
    world.recorder.nextTranscript = "tell me more";
    await world.levels(0.3, 200);
    await world.quiet(900);
    await flush();
    await flush();
    NodeAssert.equal(world.spoken.at(-1)?.text, "Two. Three.");
    clean(world);
  });

  it("on speakers the meter never runs and a clip can't be talked over", async () => {
    const world = new FakeWorld();
    const driver = await start(world);
    driver.dispatch({ type: "turnEnded", outcome: "completed", answer: "One." });
    await flush();
    NodeAssert.equal(world.meter, null);
    await world.meterLevels(0.5, 500);
    NodeAssert.equal(world.audible(), 1);
    NodeAssert.equal(driver.getState().mode, "playing");
    clean(world);
  });

  it("the echo guard drops T3's own words that come back after a clip", async () => {
    const world = new FakeWorld();
    const driver = await start(world);
    driver.dispatch({
      type: "requestsChanged",
      list: [approval("a", { summary: "Run npm test" })],
    });
    await flush();
    await world.endClip();
    await world.quiet(400); // the echo tail
    // The tail's last words, heard right after it (within 2 s of the clip's end).
    await world.say("say approve or decline", 250);
    NodeAssert.deepEqual(world.answers, []);
    NodeAssert.equal(driver.getState().requests.get("a")?.misses, 0);
    clean(world);
  });
});
