// Revision 6: spoken output, barge-in on headphones (T32–T35, T38), ear-first
// answers with drill-down (T36, T37, section 5.1), the echo guard (step −1,
// T39, I16) and never reading code aloud (I15).

import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import { BargeDetector } from "./endpointer.ts";
import { answerLayers, speakable } from "./prompts.ts";
import { isEcho, route } from "./route.ts";
import type { TurnFacts } from "./types.ts";
import { approval, Sim } from "./testing/sim.ts";

function spoken(sim: Sim): string[] {
  return sim.log.flatMap((effect) => (effect.type === "speak" ? [effect.text] : []));
}

function headphones(config: ConstructorParameters<typeof Sim>[0] = {}) {
  const sim = new Sim(config);
  sim.enable();
  sim.send({ type: "outputChanged", route: "headphones" });
  return sim;
}

/** Queue a summary while listening and let S4 start it. */
function playSummary(sim: Sim, answer = "I fixed the parser. It handles quotes now.") {
  sim.send({ type: "turnEnded", outcome: "completed", answer });
  sim.release();
}

const FACTS: TurnFacts = {
  changedFiles: ["src/parser.ts", "src/lexer.ts", "docs/parser.md"],
  commands: [{ command: "npm test", exitCode: 0 }],
};

describe("section 5.1: ear-first answers", () => {
  it("speaks a one-breath headline: outcome, files, tests, then the first sentence", () => {
    const layers = answerLayers(
      "I fixed the parser. It now handles quoted strings. I also updated the docs.",
      FACTS,
    );
    NodeAssert.equal(layers.layers[0], "Done. Changed 3 files. Tests pass. I fixed the parser.");
    NodeAssert.deepEqual(layers.layers.slice(1), [
      "It now handles quoted strings. I also updated the docs.",
    ]);
  });

  it("says when tests failed, and counts one file in the singular", () => {
    const layers = answerLayers("Tried a fix.", {
      changedFiles: ["a.ts"],
      commands: [
        { command: "pnpm vitest run", exitCode: 1 },
        { command: "git status", exitCode: 0 },
      ],
    });
    NodeAssert.equal(layers.layers[0], "Done. Changed 1 file. Tests failed. Tried a fix.");
    NodeAssert.deepEqual(layers.failures, ["pnpm vitest failed."]);
  });

  it("leaves the first sentence out of the headline when it doesn't fit one breath", () => {
    const long =
      "I refactored the whole configuration loader so that every environment variable is read once at startup and validated against the schema before anything else runs. Then I tidied up.";
    const layers = answerLayers(long, FACTS);
    NodeAssert.equal(layers.layers[0], "Done. Changed 3 files. Tests pass.");
    NodeAssert.ok(layers.layers[1]?.startsWith("I refactored the whole configuration loader"));
  });

  it("reads the rest two sentences at a time", () => {
    const layers = answerLayers("One. Two. Three. Four. Five.", undefined);
    NodeAssert.deepEqual(layers.layers, ["Done. One.", "Two. Three.", "Four. Five."]);
  });

  it("lists file names only, keeps a folder when two names clash, caps at five", () => {
    const layers = answerLayers("Done it.", {
      changedFiles: [
        "apps/web/src/index.ts",
        "apps/server/src/index.ts",
        "a/b/c.ts",
        "d.ts",
        "e.ts",
        "f.ts",
        "g.ts",
      ],
      commands: [],
    });
    NodeAssert.deepEqual(layers.files, [
      "src/index.ts",
      "src/index.ts",
      "c.ts",
      "d.ts",
      "e.ts",
      "and 2 more",
    ]);
  });

  it("never reads code, diffs, stack traces, links or keys (I15)", () => {
    const answer = [
      "Fixed it. Run `npm test` to check.",
      "```ts\nconst secret = 1;\n```",
      "Use `const value = compute(input, options) ?? fallback` there.",
      "diff --git a/x.ts b/x.ts\n@@ -1,2 +1,2 @@\n-old line\n+new line",
      "Error: boom\n    at parse (src/parser.ts:10:5)\n    at main (src/index.ts:3:1)",
      "See https://example.com/docs/page for more.",
      "The key is sk-abcdefghijklmnopqrstuvwxyz123456 and ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.",
    ].join("\n\n");
    const all = answerLayers(answer, undefined).layers.join(" ");
    for (const bad of [
      "```",
      "const secret",
      "@@",
      "+new line",
      "at parse",
      "https://",
      "sk-",
      "ghp_",
    ])
      NodeAssert.ok(!all.includes(bad), `spoke ${bad}: ${all}`);
    NodeAssert.ok(all.includes("npm test"), "short inline code stays");
    NodeAssert.ok(all.includes("some code"), all);
    NodeAssert.ok(all.includes("a link"), all);
  });

  it("speakable() is idempotent and keeps plain prose", () => {
    const text = "Plain words, nothing odd here.";
    NodeAssert.equal(speakable(text), text);
    NodeAssert.equal(
      speakable(speakable("See https://x.io now.")),
      speakable("See https://x.io now."),
    );
  });
});

describe("rows T36–T37: a finished turn, then drill-down", () => {
  it("speaks the headline, then 'tell me more', 'which files?', 'what failed?'", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({
      type: "turnEnded",
      outcome: "completed",
      answer: "I fixed the parser. It handles quotes now. Docs are updated.",
      facts: FACTS,
    });
    sim.release();
    NodeAssert.equal(spoken(sim).at(-1), "Done. Changed 3 files. Tests pass. I fixed the parser.");
    sim.finishPlayback();
    sim.utter("tell me more");
    sim.release();
    NodeAssert.equal(spoken(sim).at(-1), "It handles quotes now. Docs are updated.");
    sim.finishPlayback();
    sim.utter("tell me more");
    sim.release();
    NodeAssert.equal(spoken(sim).at(-1), "Nothing more to read.");
    sim.finishPlayback();
    sim.utter("which files?");
    sim.release();
    NodeAssert.equal(spoken(sim).at(-1), "Changed: parser.ts, lexer.ts, parser.md.");
    sim.finishPlayback();
    sim.utter("what failed?");
    sim.release();
    NodeAssert.equal(spoken(sim).at(-1), "Nothing failed.");
  });

  it("a failed turn says so, and 'what failed?' names the command", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({
      type: "turnEnded",
      outcome: "failed",
      facts: { changedFiles: [], commands: [{ command: "cargo test --all", exitCode: 101 }] },
    });
    sim.release();
    NodeAssert.equal(spoken(sim).at(-1), "The turn failed. Details are on screen.");
    sim.finishPlayback();
    sim.utter("what failed?");
    sim.release();
    NodeAssert.equal(spoken(sim).at(-1), "cargo test failed.");
  });

  it("a new turn forgets the old answer", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "turnEnded", outcome: "completed", answer: "One. Two. Three.", facts: FACTS });
    sim.release();
    sim.finishPlayback();
    sim.send({ type: "turnStarted" });
    sim.utter("tell me more");
    sim.release();
    NodeAssert.equal(spoken(sim).at(-1), "Nothing more to read.");
  });

  it("with a request open, 'tell me more' asks about the request (requests first)", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "requestsChanged", list: [approval("a", { summary: "Run npm test" })] });
    sim.release();
    sim.finishPlayback();
    const result = sim.utter("tell me more");
    NodeAssert.equal(result.kind === "consumed" && result.action.kind, "inspect");
    NodeAssert.equal(sim.utter("which files?").kind === "consumed", true);
    NodeAssert.ok(!spoken(sim).some((text) => text.startsWith("Changed:")));
  });
});

describe("rows T32–T35, T38: barge-in on headphones", () => {
  it("arms the barge meter with each clip on headphones, never on speakers", () => {
    const speakers = new Sim();
    speakers.enable();
    playSummary(speakers);
    NodeAssert.ok(speakers.has("speak"));
    NodeAssert.ok(!speakers.has("armBargeIn"));

    const sim = headphones();
    playSummary(sim);
    NodeAssert.ok(sim.has("speak"));
    NodeAssert.ok(sim.has("armBargeIn"));
    NodeAssert.equal(sim.state.bargeIn, true);
  });

  it("is off when the setting is off", () => {
    const sim = headphones({ bargeIn: false });
    playSummary(sim);
    NodeAssert.ok(!sim.has("armBargeIn"));
  });

  it("T33: speaking over T3 stops it and records with pre-roll, no echo tail", () => {
    const sim = headphones();
    playSummary(sim);
    const effects = sim.send({ type: "barged" });
    NodeAssert.deepEqual(
      effects.filter((e) => e.type !== "setEditorFrozen").map((e) => e.type),
      ["stopSpeaking", "disarmBargeIn", "startRecording"],
    );
    NodeAssert.equal(sim.find("startRecording", effects)?.preRoll, true);
    NodeAssert.equal(sim.state.mode, "hearing");
    NodeAssert.equal(sim.state.bargeIn, false);
    // The utterance is handled as usual.
    sim.advance(800);
    sim.send({ type: "speechEnded", ...sim.tag() });
    NodeAssert.equal(sim.state.mode, "finishing");
  });

  it("a barge on speakers, or with nothing playing, does nothing", () => {
    const speakers = new Sim();
    speakers.enable();
    playSummary(speakers);
    NodeAssert.deepEqual(speakers.send({ type: "barged" }), []);
    NodeAssert.equal(speakers.state.mode, "playing");

    const idle = headphones();
    NodeAssert.deepEqual(idle.send({ type: "barged" }), []);
    NodeAssert.equal(idle.state.mode, "listening");
  });

  it("T34: a clip that ends on headphones skips the echo tail", () => {
    const sim = headphones();
    playSummary(sim);
    const effects = sim.send({ type: "spoken" });
    NodeAssert.ok(sim.has("disarmBargeIn", effects));
    NodeAssert.ok(sim.has("startRecording", effects));
    NodeAssert.equal(sim.state.mode, "listening");
  });

  it("T38: unplugging headphones mid-clip disarms at once; the speaker tail applies", () => {
    const sim = headphones();
    playSummary(sim);
    const effects = sim.send({ type: "outputChanged", route: "speakers" });
    NodeAssert.ok(sim.has("disarmBargeIn", effects));
    NodeAssert.equal(sim.state.mode, "playing");
    sim.send({ type: "spoken" });
    NodeAssert.equal(sim.state.mode, "echo-tail");
    NodeAssert.ok(!sim.has("startRecording"));
  });

  it("a barge during an approval prompt: 'approve' is pending and the prompt isn't repeated", () => {
    const sim = headphones();
    sim.send({ type: "requestsChanged", list: [approval("a", { summary: "Run npm test" })] });
    sim.release();
    NodeAssert.equal(spoken(sim).at(-1), "Run npm test? Say approve or decline.");
    sim.send({ type: "barged" });
    sim.advance(400);
    sim.send({ type: "speechEnded", ...sim.tag() });
    const result = route("approve", sim.state, [], sim.now);
    sim.send({ type: "routed", result: result as never, heard: "approve", ...sim.tag() });
    NodeAssert.equal(sim.state.requests.get("a")?.pendingGrant, "accept");
    const promptsBefore = spoken(sim).filter((t) => t.startsWith("Run npm test")).length;
    sim.release();
    sim.finishPlayback();
    const promptsAfter = spoken(sim).filter((t) => t.startsWith("Run npm test")).length;
    NodeAssert.equal(promptsAfter, promptsBefore);
  });

  it("T35: skip stops the clip; a queued request prompt still plays", () => {
    const sim = new Sim();
    sim.enable();
    playSummary(sim);
    sim.send({ type: "requestsChanged", list: [approval("a", { summary: "Run npm test" })] });
    const effects = sim.send({ type: "skipSpeech" });
    NodeAssert.ok(sim.has("stopSpeaking", effects));
    NodeAssert.equal(sim.state.mode, "echo-tail");
    sim.advance(sim.config.echoTailMs);
    sim.send({ type: "tick" });
    NodeAssert.equal(spoken(sim).at(-1), "Run npm test? Say approve or decline.");
  });

  it("'skip' after a barge drops queued summaries but keeps request prompts", () => {
    const sim = headphones();
    playSummary(sim, "One. Two.");
    sim.send({ type: "turnEnded", outcome: "completed", answer: "Another answer." });
    sim.send({ type: "barged" });
    sim.advance(400);
    sim.send({ type: "speechEnded", ...sim.tag() });
    const result = route("skip", sim.state, [], sim.now);
    NodeAssert.equal(result.kind === "consumed" && result.action.kind, "skip");
    sim.send({ type: "routed", result: result as never, heard: "skip", ...sim.tag() });
    NodeAssert.deepEqual(sim.state.speakQueue, []);
  });
});

describe("section 4: the barge detector", () => {
  it("needs 300 ms over the barge threshold; a cough doesn't count", () => {
    const detector = new BargeDetector();
    let t = 0;
    const feed = (level: number, ms: number) => {
      let fired = false;
      for (let end = t + ms; t < end; t += 50) fired = detector.push(level, t) || fired;
      return fired;
    };
    NodeAssert.equal(feed(0.01, 300), false); // floor from the first 300 ms
    NodeAssert.equal(feed(0.5, 150), false); // a cough
    NodeAssert.equal(feed(0.01, 200), false);
    NodeAssert.equal(feed(0.5, 400), true); // speech
  });

  it("starts fresh for each clip", () => {
    const detector = new BargeDetector();
    for (let t = 0; t < 1000; t += 50) detector.push(t < 300 ? 0.01 : 0.5, t);
    detector.reset();
    NodeAssert.equal(detector.push(0.5, 0), false);
  });
});

describe("step −1 and T39: the echo guard (I16)", () => {
  const prompt = "Run npm test? Say approve or decline.";

  it("matches T3's own words, while speaking and up to 2 s after", () => {
    NodeAssert.ok(isEcho("say approve or decline", { text: prompt, endedAt: 1000 }, 2000));
    NodeAssert.ok(isEcho("run npm test say approve", { text: prompt, endedAt: null }, 5000));
    NodeAssert.ok(!isEcho("say approve or decline", { text: prompt, endedAt: 1000 }, 3500));
    NodeAssert.ok(!isEcho("approve", { text: prompt, endedAt: 1000 }, 1200), "short answers pass");
    NodeAssert.ok(!isEcho("please run the linter instead", { text: prompt, endedAt: 1000 }, 1200));
    NodeAssert.ok(!isEcho("say approve or decline", null, 1200));
  });

  it("drops an echo before routing, even with a request open", () => {
    const sim = new Sim();
    sim.enable();
    sim.send({ type: "requestsChanged", list: [approval("a", { summary: "Run npm test" })] });
    sim.release();
    sim.send({ type: "spoken" });
    sim.advance(sim.config.echoTailMs);
    sim.send({ type: "tick" });
    sim.speakAndStop();
    const result = route("say approve or decline", sim.state, [], sim.now);
    NodeAssert.equal(result.kind === "consumed" && result.action.kind, "echo");
    sim.send({ type: "routed", result: result as never, heard: "x", ...sim.tag() });
    NodeAssert.equal(sim.state.requests.get("a")?.pendingGrant, null);
    NodeAssert.equal(sim.state.requests.get("a")?.misses, 0);
    NodeAssert.ok(!sim.has("respondApproval", sim.log));
  });
});

describe("I14 re-check (found by the revision 6 fuzz run)", () => {
  it("asleep, a forged routing result answers nothing", () => {
    const sim = new Sim();
    sim.enable([approval("a")]);
    sim.release();
    sim.finishPlayback();
    sim.utter("go to sleep");
    NodeAssert.equal(sim.state.listenMode, "asleep");
    sim.speakAndStop();
    sim.send({
      type: "routed",
      result: { kind: "consumed", action: { kind: "answer", requestId: "a", decision: "decline" } },
      heard: "no",
      ...sim.tag(),
    });
    NodeAssert.ok(!sim.has("respondApproval", sim.log));
    NodeAssert.equal(sim.state.listenMode, "asleep");
  });
});
