// Section 5 word lists and the request matcher (voice plan phase 1).

import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";
import { heldCommand, isStopListening } from "./commands.ts";
import {
  decisionFor,
  isAdvance,
  matchApproval,
  matchQuestion,
  parseApprovalIntent,
} from "./requests.ts";
import { route, spokenSwitch } from "./route.ts";
import { seedRequests } from "./loop.ts";
import { approval, OPENAI, question } from "./testing/sim.ts";

describe("loop commands (section 5, step 2)", () => {
  it("matches whole utterances only", () => {
    NodeAssert.equal(heldCommand("Send it."), "send");
    NodeAssert.equal(heldCommand("Never mind!"), "cancel");
    NodeAssert.equal(heldCommand("Scratch that"), "cancel");
    NodeAssert.equal(heldCommand("send the email to Sam"), null);
    NodeAssert.equal(heldCommand("cancel please"), "cancel");
    NodeAssert.equal(heldCommand("um, never mind"), "cancel");
    NodeAssert.equal(heldCommand("send it, thank you"), "send");
    NodeAssert.equal(heldCommand("send you"), null);
    NodeAssert.ok(isStopListening("okay, stop listening please"));
    NodeAssert.ok(isStopListening("Stop listening."));
    NodeAssert.ok(!isStopListening("stop listening to the logs"));
  });
});

describe("approval intents", () => {
  it("maps words to intents and refuses hedges", () => {
    NodeAssert.equal(parseApprovalIntent("Yes."), "approve");
    NodeAssert.equal(parseApprovalIntent("okay, approve it please"), "approve");
    NodeAssert.equal(parseApprovalIntent("No"), "deny");
    NodeAssert.equal(parseApprovalIntent("no thank you"), "deny");
    NodeAssert.equal(parseApprovalIntent("stop"), "abort");
    NodeAssert.equal(parseApprovalIntent("confirm"), "confirm");
    NodeAssert.equal(parseApprovalIntent("always allow"), "approveAlways");
    NodeAssert.equal(parseApprovalIntent("don't approve"), null);
    NodeAssert.equal(parseApprovalIntent("maybe yes"), null);
    NodeAssert.equal(parseApprovalIntent("approve the migration later"), null);
  });

  it("picks the always/session grant the prompt offers", () => {
    NodeAssert.equal(
      decisionFor("approveAlways", ["accept", "acceptForSession", "decline"]),
      "acceptForSession",
    );
    NodeAssert.equal(decisionFor("approveForSession", ["accept", "acceptAlways"]), "acceptAlways");
    NodeAssert.equal(decisionFor("abort", ["accept", "decline"]), "decline");
    NodeAssert.equal(decisionFor("approve", ["decline"]), null);
  });

  it("matches labels: whole, without yes/no, or three words in a row", () => {
    const { choices } = approval("a") as Extract<ReturnType<typeof approval>, { kind: "approval" }>;
    NodeAssert.deepEqual(matchApproval("don't ask again for this command", choices), {
      kind: "grant",
      decision: "acceptForSession",
      label: "Yes, and don't ask again for this command",
    });
    NodeAssert.deepEqual(matchApproval("tell Codex what to do differently", choices), {
      kind: "refuse",
      decision: "decline",
    });
    NodeAssert.equal(matchApproval("what does it run?", choices), null);
  });

  it("a short run of a label doesn't answer it", () => {
    const { choices } = approval("a") as Extract<ReturnType<typeof approval>, { kind: "approval" }>;
    NodeAssert.equal(matchApproval("what to do", choices), null);
    NodeAssert.equal(matchApproval("for this command", choices), null);
  });
});

describe("questions", () => {
  const q = question("q") as Extract<ReturnType<typeof question>, { kind: "question" }>;
  it("takes numbers, ordinals, last and labels", () => {
    NodeAssert.deepEqual(matchQuestion("option 2", q.options, false), [1]);
    NodeAssert.deepEqual(matchQuestion("option to", q.options, false), [1]);
    NodeAssert.deepEqual(matchQuestion("the second one", q.options, false), [1]);
    NodeAssert.deepEqual(matchQuestion("last", q.options, false), [2]);
    NodeAssert.deepEqual(matchQuestion("use sqlite", q.options, false), [1]);
    NodeAssert.equal(matchQuestion("option 7", q.options, false), null);
    NodeAssert.equal(matchQuestion("not option 2", q.options, false), null);
  });
  it("a question label starting with 'No' is kept whole", () => {
    const options = [
      { label: "No cache", value: "none" },
      { label: "Redis cache", value: "redis" },
    ];
    NodeAssert.equal(matchQuestion("cache", options, false), null);
    NodeAssert.deepEqual(matchQuestion("no cache", options, false), [0]);
  });

  it("a reference and a label naming different options is ambiguous", () => {
    const units = [
      { label: "Second", value: "s" },
      { label: "Minute", value: "m" },
      { label: "Hour", value: "h" },
    ];
    NodeAssert.equal(matchQuestion("second", units, false), null);
    NodeAssert.deepEqual(matchQuestion("option 2", units, false), [1]);
    NodeAssert.deepEqual(matchQuestion("minute", units, false), [1]);
  });

  it("lead-in words don't eat a label; labels may contain 'without'", () => {
    NodeAssert.deepEqual(matchQuestion("okay, use SQLite", q.options, false), [1]);
    NodeAssert.deepEqual(matchQuestion("use SQLite please", q.options, false), [1]);
    const langs = [
      { label: "Go", value: "go" },
      { label: "Rust", value: "rust" },
    ];
    NodeAssert.deepEqual(matchQuestion("Go please", langs, false), [0]);
    const cache = [
      { label: "Run without cache", value: "nocache" },
      { label: "Run with cache", value: "cache" },
    ];
    NodeAssert.deepEqual(matchQuestion("run without cache", cache, false), [0]);
  });

  it("an answer that fits two options matches neither", () => {
    const options = [
      { label: "Run the unit tests now", value: "a" },
      { label: "Run the unit tests later", value: "b" },
    ];
    NodeAssert.equal(matchQuestion("run the unit tests", options, false), null);
  });
  it("test 16: multi-select takes 'one and three', and 'done' advances", () => {
    NodeAssert.deepEqual(matchQuestion("one and three", q.options, true), [0, 2]);
    NodeAssert.equal(matchQuestion("one and three", q.options, false), null);
    NodeAssert.equal(matchQuestion("one and banana", q.options, true), null);
    NodeAssert.ok(isAdvance("done"));
    NodeAssert.ok(isAdvance("okay next please"));
  });
});

describe("routing order (section 5)", () => {
  const none = { requests: new Map(), held: null };
  const held = { requests: new Map(), held: { start: 0, text: "hi", deadline: 1, parts: [2] } };
  it("a request comes first and refuses anything else", () => {
    const requests = seedRequests([approval("a")]);
    NodeAssert.deepEqual(route("no", { requests, held: null }), {
      kind: "consumed",
      action: { kind: "answer", requestId: "a", decision: "decline" },
    });
    NodeAssert.equal(route("cancel", { requests, held: held.held }).kind, "consumed");
    const refused = route("ship it later", { requests, held: null });
    NodeAssert.equal(refused.kind === "consumed" && refused.action.kind, "refused");
    // "Cancel" answers the request, not the held message.
    const cancel = route("cancel", { requests, held: held.held });
    NodeAssert.deepEqual(cancel.kind === "consumed" && cancel.action, {
      kind: "answer",
      requestId: "a",
      decision: "decline",
    });
  });
  it("confirm only with a pending grant", () => {
    const requests = seedRequests([approval("a")]);
    const r = route("confirm", { requests, held: null });
    NodeAssert.equal(r.kind === "consumed" && r.action.kind, "refused");
    requests.set("a", { ...requests.get("a")!, pendingGrant: "accept" });
    NodeAssert.deepEqual(route("confirm", { requests, held: null }), {
      kind: "consumed",
      action: { kind: "confirm", requestId: "a" },
    });
  });
  it("held commands only while held; send with nothing held does nothing (I5)", () => {
    NodeAssert.deepEqual(route("send", held), { kind: "consumed", action: { kind: "send" } });
    NodeAssert.deepEqual(route("never mind", held), {
      kind: "consumed",
      action: { kind: "cancel" },
    });
    NodeAssert.deepEqual(route("send", none), { kind: "consumed", action: { kind: "send" } });
    NodeAssert.deepEqual(route("never mind", none), { kind: "message" });
    NodeAssert.deepEqual(route("stop listening", none), {
      kind: "consumed",
      action: { kind: "stop" },
    });
    NodeAssert.deepEqual(route("fix the failing test", none), { kind: "message" });
  });
  it("spoken switching names a profile as whole words", () => {
    NodeAssert.equal(spokenSwitch("Use OpenAI voice.", [OPENAI]), OPENAI);
    NodeAssert.equal(spokenSwitch("use openai for the api", [OPENAI]), null);
    NodeAssert.deepEqual(route("use openai voice", none, [OPENAI]), {
      kind: "consumed",
      action: { kind: "switch", profile: OPENAI },
    });
  });
});
