// Request matcher (section 5, step 1; voice plan phase 1). A TypeScript port of
// codex-voice's `voice_approval.rs`: conservative, whole-utterance matching.
// Substrings never match, so "approve the migration later" or "don't approve"
// are not answers. Word lists are tunable (section 15).

import type { ApprovalChoice, Decision, GrantDecision, QuestionOption } from "./types.ts";
import { isGrant } from "./types.ts";
import { normalizedWords, phrase, trimFillers } from "./text.ts";

const MAX_INTENT_WORDS = 6;
const MAX_OPTION_WORDS = 10;

const LEADING_FILLERS = ["ok", "okay", "um", "uh", "hmm", "please", "so"];
const TRAILING_FILLERS = ["please", "thanks", "now"];

/** Negations and hedges that disqualify an otherwise matching answer. */
const NEGATIONS: readonly string[] = [
  "not",
  "don't",
  "dont",
  "never",
  "can't",
  "cant",
  "cannot",
  "won't",
  "wont",
  "shouldn't",
  "shouldnt",
  "wouldn't",
  "wouldnt",
  "isn't",
  "without",
  "but",
  "wait",
  "unless",
  "if",
  "maybe",
  "perhaps",
  "probably",
];

const APPROVE = [
  "approve",
  "approved",
  "approve it",
  "approve this",
  "approve that",
  "approve once",
  "approve just once",
  "approve this once",
  "yes",
  "yeah",
  "yep",
  "yes approve",
  "yes approve it",
  "allow",
  "allow it",
  "allow once",
  "allow this once",
  "yes allow",
  "yes allow it",
  "go ahead",
  "yes go ahead",
  "go ahead and approve",
];
const APPROVE_FOR_SESSION = [
  "approve for session",
  "approve for this session",
  "approve for the session",
  "approve it for this session",
  "approve it for the session",
  "allow for session",
  "allow for this session",
  "allow for the session",
  "allow it for this session",
  "yes approve for this session",
];
const APPROVE_ALWAYS = ["always allow", "always allow it", "always approve", "yes always allow"];
const DENY = [
  "deny",
  "denied",
  "deny it",
  "deny this",
  "deny that",
  "no",
  "nope",
  "no deny",
  "no deny it",
  "reject",
  "reject it",
  "reject this",
  "decline",
  "decline it",
  "no thanks",
  "no thank you",
];
const ABORT = [
  "stop",
  "stop it",
  "stop this",
  "cancel",
  "cancel it",
  "cancel this",
  "abort",
  "abort it",
  "no stop",
];
const CONFIRM = [
  "confirm",
  "confirmed",
  "confirm it",
  "confirm that",
  "yes confirm",
  "yes confirmed",
  "i confirm",
];
const ADVANCE = [
  "done",
  "next",
  "i'm done",
  "im done",
  "that's it",
  "thats it",
  "finished",
  "next question",
];

export type ApprovalIntent =
  | "approve"
  | "approveForSession"
  | "approveAlways"
  | "deny"
  | "abort"
  | "confirm";

/** An approval word, if the utterance is unmistakably one. */
export function parseApprovalIntent(utterance: string): ApprovalIntent | null {
  let words = normalizedWords(utterance);
  if (words.length === 0 || words.length > MAX_INTENT_WORDS) return null;
  words = trimFillers(words, LEADING_FILLERS, TRAILING_FILLERS);
  if (
    words.length > 2 &&
    words[words.length - 2] === "thank" &&
    words[words.length - 1] === "you"
  ) {
    words = words.slice(0, -2);
  }
  const said = phrase(words);
  // Refusals first: "no" and "no thanks" are themselves negations.
  if (DENY.includes(said)) return "deny";
  if (ABORT.includes(said)) return "abort";
  if (words.some((word) => NEGATIONS.includes(word))) return null;
  if (CONFIRM.includes(said)) return "confirm";
  if (APPROVE_ALWAYS.includes(said)) return "approveAlways";
  if (APPROVE_FOR_SESSION.includes(said)) return "approveForSession";
  if (APPROVE.includes(said)) return "approve";
  return null;
}

/** The decision an intent stands for on a prompt offering `offered`, if any. */
export function decisionFor(intent: ApprovalIntent, offered: readonly Decision[]): Decision | null {
  const pick = (...order: Decision[]) =>
    order.find((decision) => offered.includes(decision)) ?? null;
  switch (intent) {
    case "deny":
      return pick("decline");
    case "abort":
      return pick("cancel", "decline");
    case "approve":
      return pick("accept");
    // "Always allow" / "approve for this session": whichever the prompt offers.
    case "approveForSession":
      return pick("acceptForSession", "acceptAlways");
    case "approveAlways":
      return pick("acceptAlways", "acceptForSession");
    case "confirm":
      return null;
  }
}

/** Plural-insensitive form, so "permission" matches "permissions". */
function stem(word: string): string {
  return word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
}

function sameWords(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((word, i) => word === b[i]);
}

/** Share of a label a run of words must cover to count as repeating it. */
const MIN_LABEL_COVERAGE = 0.6;

/**
 * The one label repeated: all of it, all of it after an approval's "Yes,"/"No,",
 * or three or more words in a row covering 60 % of it, so "what to do" doesn't
 * decline "No, and tell Codex what to do differently". Two matches pick neither.
 */
function indexByLabel(
  words: readonly string[],
  labels: readonly string[],
  options: { answerPrefix: boolean } = { answerPrefix: false },
): number | null {
  const said = words.map(stem);
  if (said.length === 0) return null;
  const matches: number[] = [];
  labels.forEach((label, index) => {
    const labelWords = normalizedWords(label).map(stem);
    // Only a punctuated "Yes," / "No," is an answer prefix; "No cache" is a label.
    const prefixed = options.answerPrefix && /^\s*(yes|no)\s*[,.:;—-]/i.test(label);
    const body = prefixed ? labelWords.slice(1) : labelWords;
    let hit = sameWords(said, labelWords) || (prefixed && body.length > 0 && sameWords(said, body));
    if (!hit && said.length >= 3 && said.length >= Math.ceil(body.length * MIN_LABEL_COVERAGE)) {
      for (let i = 0; i + said.length <= labelWords.length; i++) {
        if (sameWords(said, labelWords.slice(i, i + said.length))) {
          hit = true;
          break;
        }
      }
    }
    if (hit) matches.push(index);
  });
  return matches.length === 1 ? matches[0]! : null;
}

export type ApprovalMatch =
  | { kind: "refuse"; decision: "decline" | "cancel" }
  | { kind: "grant"; decision: GrantDecision; label: string }
  | { kind: "confirm" }
  | null;

/** Match an utterance against an approval prompt (words first, then labels). */
export function matchApproval(
  utterance: string,
  choices: readonly ApprovalChoice[],
): ApprovalMatch {
  const offered = choices.map((choice) => choice.decision);
  const intent = parseApprovalIntent(utterance);
  if (intent === "confirm") return { kind: "confirm" };
  let decision: Decision | null = intent ? decisionFor(intent, offered) : null;
  let label = "";
  if (decision === null && intent === null) {
    const words = normalizedWords(utterance);
    if (words.length > 0 && words.length <= MAX_OPTION_WORDS) {
      const index = indexByLabel(
        trimFillers(words, LEADING_FILLERS, TRAILING_FILLERS),
        choices.map((c) => c.label),
        {
          answerPrefix: true,
        },
      );
      if (index !== null) {
        decision = choices[index]!.decision;
        label = choices[index]!.label;
      }
    }
  }
  if (decision === null) return null;
  if (isGrant(decision)) {
    label ||= choices.find((choice) => choice.decision === decision)?.label ?? decision;
    return { kind: "grant", decision, label };
  }
  return { kind: "refuse", decision: decision === "cancel" ? "cancel" : "decline" };
}

const OPTION_LEAD_INS = [
  "ok",
  "okay",
  "um",
  "uh",
  "hmm",
  "so",
  "please",
  "i",
  "i'll",
  "i'd",
  "let's",
  "lets",
  "want",
  "like",
  "choose",
  "pick",
  "select",
  "take",
  "go",
  "with",
  "use",
  "the",
];
const OPTION_TRAILERS = ["please", "thanks", "now", "then"];
const OPTION_PREFIXES = ["option", "number", "choice"];
const OPTION_SUFFIXES = ["one", "option", "choice"];
const NUMBER_WORDS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];
const ORDINAL_WORDS = [
  "first",
  "second",
  "third",
  "fourth",
  "fifth",
  "sixth",
  "seventh",
  "eighth",
  "ninth",
];
/** Transcriber spellings of a spoken number, accepted only after "option" and the like. */
const SOUNDALIKES: Record<string, string> = { won: "1", to: "2", too: "2", for: "4" };

function optionNumber(word: string): number | null {
  const m = /^(\d+)(st|nd|rd|th)?$/.exec(word);
  if (m) return Number(m[1]);
  const n = NUMBER_WORDS.indexOf(word);
  if (n >= 0) return n + 1;
  const o = ORDINAL_WORDS.indexOf(word);
  return o >= 0 ? o + 1 : null;
}

/** Questions are numbered on screen: "option 2", "two", "the second one", "last". */
function indexByReference(words: readonly string[], count: number): number | null {
  let word: string;
  let prefixed = false;
  if (words.length === 1) word = words[0]!;
  else if (words.length === 2 && OPTION_PREFIXES.includes(words[0]!)) {
    word = words[1]!;
    prefixed = true;
  } else if (words.length === 3 && words[0] === "option" && words[1] === "number") {
    word = words[2]!;
    prefixed = true;
  } else if (words.length === 2 && OPTION_SUFFIXES.includes(words[1]!)) word = words[0]!;
  else return null;
  if (prefixed && SOUNDALIKES[word]) word = SOUNDALIKES[word]!;
  if (word === "last") return count > 0 ? count - 1 : null;
  const n = optionNumber(word);
  return n !== null && n >= 1 && n <= count ? n - 1 : null;
}

function hasNegation(words: readonly string[]): boolean {
  return words.some((word) => NEGATIONS.includes(word));
}

/**
 * One option named by reference ("option 2", "the second one") or by label.
 * When both match different options ("second" with an option labelled
 * "Second"), it is ambiguous and picks neither, unless the reference was
 * explicit ("option 2").
 */
function parseOne(words: readonly string[], options: readonly QuestionOption[]): number | null {
  const labels = options.map((o) => o.label);
  // Labels: as said, then without polite fillers, then without lead-ins, so
  // "okay, use SQLite" and "Go please" still find "Use SQLite" and "Go".
  const polite = trimFillers(words, LEADING_FILLERS, TRAILING_FILLERS);
  const trimmed = trimFillers(polite, OPTION_LEAD_INS, OPTION_TRAILERS);
  let byLabel: number | null = null;
  // A label match uses only the label's own words, so "Run without cache" can
  // be picked by repeating it, and a stray "not" never matches.
  for (const candidate of [words, polite, trimmed]) {
    byLabel = indexByLabel(candidate, labels);
    if (byLabel !== null) break;
  }
  const byReference = hasNegation(trimmed) ? null : indexByReference(trimmed, options.length);
  if (byReference !== null && byLabel !== null && byReference !== byLabel) {
    const explicit = OPTION_PREFIXES.includes(trimmed[0]!);
    return explicit ? byReference : null;
  }
  return byReference ?? byLabel;
}

/**
 * The option indexes an utterance names. A single-select question takes one;
 * a multi-select one also takes "one and three". Any part that doesn't match
 * makes the whole answer match nothing.
 */
export function matchQuestion(
  utterance: string,
  options: readonly QuestionOption[],
  multiSelect: boolean,
): number[] | null {
  if (options.length === 0) return null;
  const all = normalizedWords(utterance);
  if (all.length === 0 || all.length > MAX_OPTION_WORDS) return null;
  const whole = parseOne(all, options);
  if (whole !== null) return [whole];
  if (!multiSelect) return null;
  const parts = utterance
    .split(/,|&|\band\b|\bplus\b/i)
    .map((part) => normalizedWords(part))
    .filter((part) => part.length > 0);
  if (parts.length < 2) return null;
  const picked: number[] = [];
  for (const part of parts) {
    const index = parseOne(part, options);
    if (index === null) return null;
    if (!picked.includes(index)) picked.push(index);
  }
  return picked;
}

export function isAdvance(utterance: string): boolean {
  const words = trimFillers(normalizedWords(utterance), LEADING_FILLERS, TRAILING_FILLERS);
  return ADVANCE.includes(phrase(words));
}
