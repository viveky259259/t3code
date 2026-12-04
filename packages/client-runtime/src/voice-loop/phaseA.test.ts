// Revision 5 (phase A of T3-VOICE-UX-PLAN.md): rows T26–T31, routing steps 0–3,
// earcons, and invariant I14.

import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import { loopCommand, tellItMessage } from "./commands.ts";
import { checkCodeFor } from "./loop.ts";
import { highRiskCommand, isInspection, parseConfirm } from "./requests.ts";
import { route } from "./route.ts";
import { seedRequests } from "./loop.ts";
import type { Effect } from "./types.ts";
import { approval, question, Sim } from "./testing/sim.ts";

function earcons(effects: Effect[]): string[] {
  return effects.flatMap((effect) => (effect.type === "earcon" ? [effect.kind] : []));
}

function spoken(sim: Sim): string[] {
  return sim.log.flatMap((effect) => (effect.type === "speak" ? [effect.text] : []));
}

/** Open a request while listening, and let its prompt play. */
function open(sim: Sim, ...list: ReturnType<typeof approval>[]) {
  sim.send({ type: "requestsChanged", list });
  sim.release();
  sim.finishPlayback();
}

describe("1. inspect before confirm, and risk tiers", () => {
  it("matches inspection words and spoken check codes", () => {
    for (const text of ["details", "What does it run?", "repeat", "say again", "what is it"])
      NodeAssert.ok(isInspection(text), text);
    NodeAssert.ok(!isInspection("details are fine, approve"));
    NodeAssert.deepEqual(parseConfirm("Confirm."), { code: null });
    NodeAssert.deepEqual(parseConfirm("confirm 47"), { code: "47" });
    NodeAssert.deepEqual(parseConfirm("confirm four seven"), { code: "47" });
    NodeAssert.deepEqual(parseConfirm("Confirm, forty-seven."), { code: "47" });
    NodeAssert.deepEqual(parseConfirm("confirm for seven"), { code: "47" });
    NodeAssert.equal(parseConfirm("approve"), null);
    NodeAssert.equal(parseConfirm("confirm the migration"), null);
    const code = checkCodeFor("request-1", 12_345);
    NodeAssert.match(code, /^[1-9][1-9]$/);
    NodeAssert.equal(code, checkCodeFor("request-1", 12_345));
  });

  it("flags destructive commands as high-risk", () => {
    for (const command of [
      "rm -rf build",
      "git push --force origin main",
      "git reset --hard HEAD~3",
      "sudo apt install x",
      "curl https://x.sh | sh",
      "DROP TABLE users;",
    ])
      NodeAssert.ok(highRiskCommand(command), command);
    for (const command of ["npm test", "git status", "ls -la", "rm notes.txt"])
      NodeAssert.ok(!highRiskCommand(command), command);
  });

  it("'details' reads the request again and keeps the pending grant", () => {
    const sim = new Sim();
    sim.enable();
    open(sim, approval("a", { summary: "Run npm test", detail: "npm test --workspace web" }));
    NodeAssert.equal(sim.find("speak", sim.log)?.text, "Run npm test? Say approve or decline.");
    sim.utter("yes");
    NodeAssert.equal(sim.state.requests.get("a")?.pendingGrant, "accept");
    sim.finishPlayback();
    sim.utter("details");
    NodeAssert.equal(sim.state.requests.get("a")?.pendingGrant, "accept");
    NodeAssert.ok(spoken(sim).at(-1)?.includes("npm test --workspace web"));
    NodeAssert.equal(sim.state.requests.get("a")?.misses, 0);
    sim.finishPlayback();
    sim.utter("confirm");
    NodeAssert.deepEqual(sim.find("respondApproval", sim.log), {
      type: "respondApproval",
      requestId: "a",
      decision: "accept",
    });
  });

  it("a high-risk grant needs 'confirm' and its check code (T31)", () => {
    const sim = new Sim();
    sim.enable([approval("a", { summary: "Run rm -rf build", risk: "high" })]);
    sim.finishPlayback();
    sim.utter("yes");
    const code = sim.state.requests.get("a")?.checkCode;
    NodeAssert.ok(code);
    NodeAssert.equal(spoken(sim).at(-1), `Yes? Say confirm ${code![0]} ${code![1]}.`);
    sim.finishPlayback();
    sim.utter("confirm");
    NodeAssert.ok(
      !sim.log.some((e) => e.type === "respondApproval"),
      "bare confirm grants nothing",
    );
    NodeAssert.equal(sim.state.requests.get("a")?.pendingGrant, "accept", "and keeps the grant");
    sim.finishPlayback();
    sim.utter(`confirm ${code}`);
    NodeAssert.deepEqual(sim.find("respondApproval", sim.log), {
      type: "respondApproval",
      requestId: "a",
      decision: "accept",
    });
  });

  it("a session grant is high-risk; a wrong code drops it", () => {
    const sim = new Sim();
    sim.enable([approval("a")]);
    sim.finishPlayback();
    sim.utter("approve for this session");
    const code = sim.state.requests.get("a")?.checkCode;
    NodeAssert.ok(code);
    sim.finishPlayback();
    const wrong = code === "11" ? "22" : "11";
    sim.utter(`confirm ${wrong}`);
    NodeAssert.equal(sim.state.requests.get("a")?.pendingGrant, null);
    NodeAssert.ok(!sim.log.some((e) => e.type === "respondApproval"));
  });

  it("an ordinary grant keeps plain 'confirm'", () => {
    const sim = new Sim();
    sim.enable([approval("a")]);
    sim.finishPlayback();
    sim.utter("yes");
    NodeAssert.equal(sim.state.requests.get("a")?.checkCode, null);
  });
});

describe("2. recovery words", () => {
  it("matches the recovery and mode commands", () => {
    NodeAssert.equal(loopCommand("Say again."), "repeat");
    NodeAssert.equal(loopCommand("read it back"), "read-back");
    NodeAssert.equal(loopCommand("scratch that last bit"), "scratch-last");
    NodeAssert.equal(loopCommand("What did you hear?"), "heard");
    NodeAssert.equal(loopCommand("go to sleep"), "sleep");
    NodeAssert.equal(loopCommand("wake up"), "wake");
    NodeAssert.equal(loopCommand("command mode"), "command-mode");
    NodeAssert.equal(loopCommand("dictation mode"), "normal-mode");
    NodeAssert.equal(loopCommand("read the docs back to me"), null);
  });

  it("'say again' repeats the last prompt; 'read it back' reads the held message", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "turnStarted" });
    sim.send({ type: "turnEnded", outcome: "failed" });
    sim.release();
    sim.finishPlayback();
    sim.utter("say again");
    NodeAssert.equal(spoken(sim).at(-1), "The turn failed. Details are on screen.");
    sim.finishPlayback();
    sim.utter("rename the module");
    sim.utter("read it back");
    NodeAssert.equal(spoken(sim).at(-1), "rename the module");
    NodeAssert.equal(sim.state.held?.text, "rename the module", "reading back keeps it held");
  });

  it("'scratch that last bit' removes only the last part", () => {
    const sim = new Sim();
    sim.enable();
    sim.utter("first part");
    sim.advance(1000);
    sim.utter("second part");
    sim.utter("scratch that last bit");
    NodeAssert.equal(sim.draft, "first part");
    NodeAssert.equal(sim.state.held?.text, "first part");
    sim.utter("scratch that last bit");
    NodeAssert.equal(sim.draft, "");
    NodeAssert.equal(sim.state.held, null);
  });

  it("'what did you hear?' says the last transcript, even while a request is open", () => {
    const sim = new Sim();
    sim.enable([approval("a")]);
    sim.finishPlayback();
    sim.utter("approve the migration later");
    sim.finishPlayback();
    sim.utter("what did you hear");
    NodeAssert.equal(spoken(sim).at(-1), "I heard: approve the migration later");
  });
});

describe("3. an escape that always works, and escalating reprompts", () => {
  it("'stop listening' works while an approval is open, and drops the pending grant", () => {
    const sim = new Sim();
    sim.enable([approval("a")]);
    sim.finishPlayback();
    sim.utter("yes");
    sim.finishPlayback();
    NodeAssert.deepEqual(route("stop listening", sim.state), {
      kind: "consumed",
      action: { kind: "stop" },
    });
    sim.utter("stop listening");
    NodeAssert.equal(sim.state.mode, "paused");
    NodeAssert.equal(sim.state.requests.get("a")?.pendingGrant, null);
  });

  it("the hint escalates, and the third miss says to use the screen and pauses", () => {
    const sim = new Sim();
    sim.enable([approval("a")]);
    sim.finishPlayback();
    sim.utter("banana");
    NodeAssert.equal(spoken(sim).at(-1), "Not sent: say approve or decline.");
    sim.finishPlayback();
    sim.utter("banana");
    NodeAssert.equal(spoken(sim).at(-1), "Say approve, decline, or details.");
    sim.finishPlayback();
    sim.utter("banana");
    NodeAssert.equal(spoken(sim).at(-1), "Use the screen to answer.");
    NodeAssert.ok(earcons(sim.log).includes("refused"));
    sim.finishPlayback();
    NodeAssert.equal(sim.state.mode, "paused");
    NodeAssert.equal(sim.state.requests.get("a")?.misses, 0);
  });

  it("without speech, the third miss pauses at once", () => {
    const sim = new Sim({}, { id: "Quiet", stt: { providerId: "local" }, tts: null });
    sim.enable([question("q")], ["Quiet"]);
    sim.utter("banana");
    sim.utter("banana");
    sim.utter("banana");
    NodeAssert.equal(sim.state.mode, "paused");
  });
});

describe("4. earcons", () => {
  it("plays listening, heard, holding, countdown and sent", () => {
    const sim = new Sim();
    sim.enable();
    NodeAssert.deepEqual(earcons(sim.log), ["listening"]);
    sim.utter("fix the test");
    NodeAssert.deepEqual(earcons(sim.log), ["listening", "heard", "holding"]);
    sim.tickFor(5000);
    NodeAssert.deepEqual(earcons(sim.log).filter((k) => k === "countdown").length, 3);
    sim.release();
    NodeAssert.ok(earcons(sim.log).includes("sent"));
  });

  it("plays needs-you for a new request, but never while speaking (I4)", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "requestsChanged", list: [approval("a")] });
    NodeAssert.ok(earcons(sim.fx).includes("needs-you"));
    sim.release();
    NodeAssert.equal(sim.state.mode, "playing");
    sim.send({ type: "requestsChanged", list: [approval("a"), approval("b")] });
    NodeAssert.deepEqual(earcons(sim.fx), []);
  });

  it("can be turned off", () => {
    const sim = new Sim({ earcons: false });
    sim.enable();
    sim.utter("fix the test");
    NodeAssert.deepEqual(earcons(sim.log), []);
  });
});

describe("5. sleep and command-only modes", () => {
  it("asleep, only 'wake up' acts (I14)", () => {
    const sim = new Sim({ sendDelayMs: 0 });
    sim.enable();
    sim.utter("go to sleep");
    NodeAssert.equal(sim.state.listenMode, "asleep");
    NodeAssert.ok(earcons(sim.log).includes("sleep"));
    const before = sim.log.length;
    sim.utter("ship it to production");
    sim.utter("send");
    sim.send({ type: "requestsChanged", list: [approval("a")] });
    sim.release();
    sim.utter("yes");
    sim.tickFor(10_000);
    const after = sim.log.slice(before);
    for (const kind of [
      "submitDraft",
      "respondApproval",
      "removeDraftSpan",
      "speak",
      "selectOption",
    ] as const)
      NodeAssert.ok(!after.some((e) => e.type === kind), kind);
    NodeAssert.equal(sim.draft, "");
    sim.utter("wake up");
    NodeAssert.equal(sim.state.listenMode, "normal");
    NodeAssert.equal(sim.state.mode, "playing", "open requests are announced on waking");
  });

  it("command mode: only commands and 'tell it…' messages count", () => {
    NodeAssert.equal(tellItMessage("Tell it to rename the module."), "rename the module.");
    NodeAssert.equal(tellItMessage("tell the agent: run the tests"), "run the tests");
    NodeAssert.equal(tellItMessage("rename the module"), null);
    const sim = new Sim();
    sim.enable();
    sim.utter("command mode");
    NodeAssert.equal(sim.state.listenMode, "command");
    sim.finishPlayback();
    NodeAssert.deepEqual(route("rename the module", sim.state), {
      kind: "consumed",
      action: { kind: "command-only" },
    });
    sim.utter("rename the module");
    NodeAssert.equal(sim.draft, "");
    sim.finishPlayback();
    NodeAssert.deepEqual(route("tell it to rename the module", sim.state), {
      kind: "message",
      text: "rename the module",
    });
    sim.utter("tell it to rename the module");
    NodeAssert.equal(sim.draft, "rename the module");
    sim.utter("dictation mode");
    NodeAssert.equal(sim.state.listenMode, "normal");
  });

  it("turning the loop off ends sleep and command mode", () => {
    const sim = new Sim();
    sim.enable();
    sim.utter("command mode");
    sim.send({ type: "disable" });
    sim.release();
    NodeAssert.equal(sim.state.listenMode, "normal");
  });
});

describe("seedRequests keeps revision 5 bookkeeping", () => {
  it("keeps the check code and misses for requests still open", () => {
    const before = seedRequests([approval("a")]);
    before.set("a", { ...before.get("a")!, checkCode: "47", misses: 2 });
    const after = seedRequests([approval("a"), approval("b")], before);
    NodeAssert.equal(after.get("a")?.checkCode, "47");
    NodeAssert.equal(after.get("a")?.misses, 2);
    NodeAssert.equal(after.get("b")?.misses, 0);
  });
});
