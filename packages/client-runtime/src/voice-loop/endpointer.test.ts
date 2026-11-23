// Section 4: the endpointer over level sequences, with durations in ms.

import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import {
  createEndpointer,
  DEFAULT_ENDPOINTER,
  endpointingSource,
  endThreshold,
  rearm,
  startThreshold,
  stepEndpointer,
  type EndpointerOutput,
  type EndpointerState,
} from "./endpointer.ts";

type Segment = { ms: number; v: number };

/** Feed level readings every `every` ms; returns outputs with their times. */
function run(segments: Segment[], options = { short: false }, every = 50, state?: EndpointerState) {
  let s = state ?? createEndpointer(0);
  let at = 0;
  const out: { at: number; output: EndpointerOutput }[] = [];
  for (const seg of segments) {
    for (let t = 0; t < seg.ms; t += every) {
      at += every;
      const r = stepEndpointer(s, { type: "level", at, v: seg.v }, options);
      s = r.state;
      if (r.output) out.push({ at, output: r.output });
    }
  }
  return { out, state: s };
}

describe("thresholds", () => {
  it("start and end thresholds are capped so a loud room can still be heard", () => {
    NodeAssert.equal(startThreshold(0), 0.04);
    NodeAssert.equal(startThreshold(0.5), 0.6);
    NodeAssert.equal(endThreshold(0), 0.03);
    NodeAssert.equal(endThreshold(0.1), 0.2);
    // Above the 0.4 cap the end threshold stays 20 % above the floor.
    NodeAssert.ok(Math.abs(endThreshold(0.5) - 0.6) < 1e-9);
  });

  it("a room louder than the end cap still ends speech", () => {
    // Section 4 leaves readings above 0.1 out of the seed, so a loud room first
    // looks like speech; the flat-noise rule ends that within 4.7 s.
    const first = run([{ ms: 6000, v: 0.45 }]);
    NodeAssert.deepEqual(
      first.out.map((o) => o.output.type),
      ["speechStarted", "speechEnded"],
    );
    NodeAssert.ok(first.out[1]!.at <= 600 + 4000 + 700 + 100, `ended at ${first.out[1]!.at}`);
    // Next utterance, same recording: the learned floor of 0.45 is kept.
    const second = run(
      [
        { ms: 1000, v: 0.45 },
        { ms: 1000, v: 0.9 },
        { ms: 2000, v: 0.45 },
      ],
      { short: false },
      50,
      rearm(first.state),
    );
    NodeAssert.deepEqual(
      second.out.map((o) => o.output.type),
      ["speechStarted", "speechEnded"],
    );
  });

  it("steady noise during the first 500 ms seeds the floor instead of starting speech", () => {
    const { out, state } = run([{ ms: 3000, v: 0.06 }]);
    NodeAssert.equal(out.length, 0);
    NodeAssert.ok(Math.abs(state.floor - 0.06) < 1e-9);
  });
});

describe("endpointer", () => {
  it("detects a sentence and ends it after 700 ms below the threshold", () => {
    const { out } = run([
      { ms: 1000, v: 0.01 },
      { ms: 1500, v: 0.3 },
      { ms: 1000, v: 0.01 },
    ]);
    NodeAssert.equal(out[0]!.output.type, "speechStarted");
    NodeAssert.equal(out[1]!.output.type, "speechEnded");
    // Speech ended 700 ms after the level dropped (at 2500 ms).
    NodeAssert.ok(
      out[1]!.at >= 2500 + DEFAULT_ENDPOINTER.quietMs &&
        out[1]!.at <= 2500 + DEFAULT_ENDPOINTER.quietMs + 100,
    );
  });

  it("speech starts only after 100 ms above the threshold; since = first reading above", () => {
    const { out } = run([
      { ms: 1000, v: 0.01 },
      { ms: 50, v: 0.3 },
      { ms: 500, v: 0.01 },
    ]);
    NodeAssert.equal(out.length, 0);
    const second = run([
      { ms: 1000, v: 0.01 },
      { ms: 300, v: 0.3 },
    ]);
    const started = second.out[0]!.output;
    NodeAssert.equal(started.type === "speechStarted" && started.since, 1050);
  });

  it("too short: a cough under 250 ms with no preview is ignored (T6)", () => {
    const { out } = run([
      { ms: 1000, v: 0.01 },
      { ms: 150, v: 0.3 },
      { ms: 1000, v: 0.01 },
    ]);
    NodeAssert.deepEqual(
      out.map((o) => o.output.type),
      ["speechStarted", "speechTooShort"],
    );
  });

  it("test 27: a one-word 'no' with a request open is heard (100 ms minimum)", () => {
    const { out } = run(
      [
        { ms: 1000, v: 0.01 },
        { ms: 150, v: 0.3 },
        { ms: 1000, v: 0.01 },
      ],
      { short: true },
    );
    NodeAssert.deepEqual(
      out.map((o) => o.output.type),
      ["speechStarted", "speechEnded"],
    );
  });

  it("new preview text resets the quiet timer; a repeated partial does not", () => {
    let s = createEndpointer(0);
    let at = 0;
    const feed = (v: number, ms: number) => {
      const outs: string[] = [];
      for (let t = 0; t < ms; t += 50) {
        at += 50;
        const r = stepEndpointer(s, { type: "level", at, v }, { short: false });
        s = r.state;
        if (r.output) outs.push(r.output.type);
      }
      return outs;
    };
    const preview = (text: string) => {
      s = stepEndpointer(s, { type: "preview", at, text }, { short: false }).state;
    };
    feed(0.01, 1000);
    NodeAssert.deepEqual(feed(0.3, 1000), ["speechStarted"]);
    preview("fix the");
    NodeAssert.deepEqual(feed(0.01, 600), []);
    preview("fix the test");
    NodeAssert.deepEqual(feed(0.01, 600), []); // new words: the timer restarted
    preview("fix the test"); // the same partial again
    NodeAssert.deepEqual(feed(0.01, 150), ["speechEnded"]);
  });

  it("preview text while speaking makes a short sound count as speech", () => {
    let s = createEndpointer(0);
    let at = 0;
    const feed = (v: number, ms: number) => {
      const outs: string[] = [];
      for (let t = 0; t < ms; t += 50) {
        at += 50;
        const r = stepEndpointer(s, { type: "level", at, v }, { short: false });
        s = r.state;
        if (r.output) outs.push(r.output.type);
      }
      return outs;
    };
    feed(0.01, 1000);
    NodeAssert.deepEqual(feed(0.3, 150), ["speechStarted"]);
    s = stepEndpointer(s, { type: "preview", at, text: "no" }, { short: false }).state;
    // 150 ms is under the 250 ms minimum, but the preview shows it was a word.
    NodeAssert.deepEqual(feed(0.01, 800), ["speechEnded"]);
  });

  it("without preview the same short sound is a cough", () => {
    const { out } = run([
      { ms: 1000, v: 0.01 },
      { ms: 150, v: 0.3 },
      { ms: 800, v: 0.01 },
    ]);
    NodeAssert.deepEqual(
      out.map((o) => o.output.type),
      ["speechStarted", "speechTooShort"],
    );
  });

  it("test 26: a fan starting mid-utterance can't keep the recording open", () => {
    const { out } = run([
      { ms: 1000, v: 0.01 },
      { ms: 1000, v: 0.3 }, // speech
      { ms: 10_000, v: 0.2 }, // fan, steady, no words
    ]);
    const ended = out.find((o) => o.output.type === "speechEnded");
    NodeAssert.ok(ended, "speech ended");
    // Fan starts at 2000 ms; adapts after 4 s, then 700 ms of quiet.
    NodeAssert.ok(
      ended.at <= 2000 + DEFAULT_ENDPOINTER.flatMs + DEFAULT_ENDPOINTER.quietMs + 100,
      `ended at ${ended.at}`,
    );
  });

  it("the longest utterance is 60 s", () => {
    // Alternating levels so the flat-noise rule doesn't fire.
    const segments: Segment[] = [{ ms: 1000, v: 0.01 }];
    for (let i = 0; i < 700; i++) segments.push({ ms: 100, v: i % 2 ? 0.3 : 0.5 });
    const { out } = run(segments);
    const ended = out.find((o) => o.output.type === "speechEnded")!;
    NodeAssert.equal(ended.output.type === "speechEnded" && ended.output.reason, "max");
    NodeAssert.ok(ended.at <= 1100 + 60_000 + 100);
  });

  it("the floor seed leaves out loud readings in the first 500 ms", () => {
    const { out, state } = run([
      { ms: 300, v: 0.5 },
      { ms: 1000, v: 0.01 },
    ]);
    NodeAssert.equal(out.length, 0, "the loud start is not speech");
    NodeAssert.equal(state.phase, "quiet");
    NodeAssert.ok(state.quiet.every((r) => r.v <= 0.1));
    NodeAssert.ok(Math.abs(state.floor - 0.01) < 1e-9, `floor ${state.floor}`);
  });

  it("rearm keeps the learned floor", () => {
    const { state } = run([{ ms: 2000, v: 0.05 }]);
    NodeAssert.ok(Math.abs(state.floor - 0.05) < 1e-9, `floor ${state.floor}`);
    const again = rearm(state);
    NodeAssert.equal(again.floor, state.floor);
    NodeAssert.equal(again.phase, "quiet");
  });

  it("test 33: providers with server endpointing replace the level source", () => {
    NodeAssert.equal(endpointingSource({ stt: { endpointing: "server" } }), "provider");
    NodeAssert.equal(endpointingSource({ stt: { endpointing: "client" } }), "level");
    NodeAssert.equal(endpointingSource(undefined), "level");
  });
});
