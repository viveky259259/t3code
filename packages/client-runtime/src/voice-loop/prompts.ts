import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { AnswerLayers, RequestInfo, TurnFacts, TurnOutcome } from "./types.ts";

export type RefusalHint = "approval" | "question" | "nothing-to-confirm";

const MAX_DETAIL_WORDS = 40;

export function requestPrompt(request: RequestInfo, resolve: MFunctionType = mFallback): string {
  if (request.kind === "approval") {
    // Revision 5: lead with the decisive fact, as a question.
    return request.summary
      ? resolve(msg("{summary}? Say approve or decline.", { summary: trimEnd(request.summary) }))
      : resolve(msg("Approval needed. Say approve or decline."));
  }
  const options = request.options
    .slice(0, 6)
    .map((option, index) =>
      resolve(msg("Option {number}, {label}.", { number: index + 1, label: option.label })),
    )
    .join(" ");
  const ask = request.multiSelect
    ? resolve(msg("Say the option numbers, then done."))
    : resolve(msg("Say an option number."));
  const intro = request.summary ? `${trimEnd(request.summary)}.` : resolve(msg("Question."));
  return [intro, options, ask].filter(Boolean).join(" ");
}

/** "4 7": said digit by digit. */
function spokenCode(code: string): string {
  return code.split("").join(" ");
}

export function confirmPrompt(
  label: string,
  resolve: MFunctionType = mFallback,
  code: string | null = null,
): string {
  return code === null
    ? resolve(msg("{label}? Say confirm.", { label: trimEnd(label) }))
    : resolve(
        msg("{label}? Say confirm {code}.", { label: trimEnd(label), code: spokenCode(code) }),
      );
}

/** T31: "confirm" without the check code. */
export function codeNeededPrompt(code: string, resolve: MFunctionType = mFallback): string {
  return resolve(msg("Say confirm {code}.", { code: spokenCode(code) }));
}

export function wrongCodePrompt(resolve: MFunctionType = mFallback): string {
  return resolve(msg("That code didn't match. Say approve again."));
}

/** Inspection: the request again, with its detail. */
export function detailPrompt(request: RequestInfo, resolve: MFunctionType = mFallback): string {
  if (request.kind !== "approval" || !request.detail) return requestPrompt(request, resolve);
  const words = request.detail.replace(/`/g, "").replace(/\s+/g, " ").trim().split(" ");
  const detail = words.slice(0, MAX_DETAIL_WORDS).join(" ");
  const intro = request.summary ? `${trimEnd(request.summary)}. ` : "";
  return `${intro}${trimEnd(detail)}. ${resolve(msg("Say approve or decline."))}`;
}

/** T29: the hint gets more specific with each miss; the third sends you to the screen. */
export function refusalPrompt(
  hint: RefusalHint,
  resolve: MFunctionType = mFallback,
  misses = 1,
): string {
  if (hint !== "nothing-to-confirm" && misses >= 3)
    return resolve(msg("Use the screen to answer."));
  switch (hint) {
    case "approval":
      return misses === 2
        ? resolve(msg("Say approve, decline, or details."))
        : resolve(msg("Not sent: say approve or decline."));
    case "question":
      return misses === 2
        ? resolve(msg("Say an option number, done, or details."))
        : resolve(msg("Not sent: say an option number."));
    case "nothing-to-confirm":
      return resolve(msg("Nothing to confirm. Say approve or decline."));
  }
}

export function commandOnlyPrompt(resolve: MFunctionType = mFallback): string {
  return resolve(msg("Command mode: start with 'tell it'."));
}

export function heardPrompt(heard: string | null, resolve: MFunctionType = mFallback): string {
  return heard
    ? resolve(msg("I heard: {heard}", { heard: heard.trim() }))
    : resolve(msg("I haven't heard anything yet."));
}

export function listenModePrompt(
  mode: "normal" | "command",
  resolve: MFunctionType = mFallback,
): string {
  return mode === "command"
    ? resolve(msg("Command mode. Start messages with 'tell it'."))
    : resolve(msg("Dictation mode."));
}

export function turnEndedSpeech(
  outcome: TurnOutcome,
  answer: string | undefined,
  resolve: MFunctionType = mFallback,
  facts?: TurnFacts,
): string | null {
  if (outcome !== "completed") return resolve(msg("The turn failed. Details are on screen."));
  const hasAnswer = answer !== undefined && answer.trim() !== "";
  if (!hasAnswer && !facts) return null;
  return answerLayers(answer, facts, resolve).layers[0] ?? null;
}

// Revision 6, section 5.1: ear-first answers.

/** One breath: the headline stays within this many words. */
const HEADLINE_WORDS = 25;
const MAX_FILES = 5;
const INLINE_CODE_WORDS = 3;
/** Tunable: commands whose program is a test runner. */
const TEST_COMMAND =
  /\b(?:vitest|jest|pytest|mocha|rspec|phpunit|ava)\b|(?:^|\s)(?:npm|pnpm|yarn|bun|vp|cargo|go|deno|dotnet|mix|swift)\s+(?:run\s+)?test\b/;
const KEY_LIKE =
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|(?=[A-Za-z0-9_-]*\d)(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]{32,})\b/g;
const URL = /https?:\/\/[^\s<>()]+/g;
const STACK_FRAME =
  /^\s*(?:at\s+\S.*(?:\(|\s)\S+:\d+(?::\d+)?\)?|File ".*", line \d+.*|Traceback \(most recent call last\):)\s*$/;
const DIFF_MARK = /^(?:diff --git |@@ |index [0-9a-f]+\.\.|\+\+\+ |--- )/m;

/**
 * I15: text T3 may say aloud. Code blocks, diffs and stack traces are dropped;
 * long inline code becomes "some code", links "a link", keys and tokens "a key".
 */
export function speakable(text: string, resolve: MFunctionType = mFallback): string {
  const someCode = resolve(msg("some code"));
  const aLink = resolve(msg("a link"));
  const aKey = resolve(msg("a key"));
  const paragraphs = text
    .replace(/```[\s\S]*?(?:```|$)/g, "\n\n")
    .split(/\n\s*\n/)
    .filter((paragraph) => !DIFF_MARK.test(paragraph))
    .map((paragraph) =>
      paragraph
        .split("\n")
        .filter((line) => !STACK_FRAME.test(line))
        .join(" "),
    );
  return paragraphs
    .join(" ")
    .replace(URL, (url) => {
      const tail = /[.,;:!?]+$/.exec(url)?.[0] ?? "";
      return aLink + tail;
    })
    .replace(KEY_LIKE, aKey)
    .replace(/`([^`]*)`/g, (_match, code: string) =>
      code.trim().split(/\s+/).length > INLINE_CODE_WORDS ? someCode : code.trim(),
    )
    .replace(/`/g, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/[#*>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function sentencesOf(text: string): string[] {
  return (text.match(/[^.!?]+(?:[.!?]+|$)/g) ?? [])
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
}

function wordCount(text: string): number {
  return text.split(/\s+/).filter(Boolean).length;
}

function spokenFiles(paths: readonly string[], resolve: MFunctionType): string[] {
  const parts = paths.map((path) => path.split(/[\\/]/).filter(Boolean));
  const base = (segments: string[]) => segments.at(-1) ?? "";
  const names = parts.map((segments) => {
    const name = base(segments);
    const clash = parts.filter((other) => base(other) === name).length > 1;
    return clash && segments.length > 1 ? segments.slice(-2).join("/") : name;
  });
  if (names.length <= MAX_FILES) return names;
  return [
    ...names.slice(0, MAX_FILES),
    resolve(msg("and {count} more", { count: names.length - MAX_FILES })),
  ];
}

function failedCommands(facts: TurnFacts | undefined, resolve: MFunctionType): string[] {
  if (!facts) return [];
  return facts.commands
    .filter((run) => run.exitCode !== null && run.exitCode !== 0)
    .map((run) => {
      const words = run.command.trim().split(/\s+/);
      const second = words[1] && !words[1].startsWith("-") ? ` ${words[1]}` : "";
      return resolve(msg("{command} failed.", { command: `${words[0] ?? ""}${second}` }));
    });
}

/** Section 5.1: the headline, then the rest two sentences at a time, plus files and failures. */
export function answerLayers(
  answer: string | undefined,
  facts: TurnFacts | undefined,
  resolve: MFunctionType = mFallback,
): AnswerLayers {
  const head = [resolve(msg("Done."))];
  const changed = facts?.changedFiles.length ?? 0;
  if (changed === 1) head.push(resolve(msg("Changed 1 file.")));
  else if (changed > 1) head.push(resolve(msg("Changed {count} files.", { count: changed })));
  const tests = (facts?.commands ?? []).filter((run) => TEST_COMMAND.test(run.command));
  if (tests.some((run) => run.exitCode !== null && run.exitCode !== 0))
    head.push(resolve(msg("Tests failed.")));
  else if (tests.some((run) => run.exitCode === 0)) head.push(resolve(msg("Tests pass.")));

  const sentences = sentencesOf(answer ? speakable(answer, resolve) : "");
  const first = sentences[0];
  let rest = sentences;
  if (first && wordCount([...head, first].join(" ")) <= HEADLINE_WORDS) {
    head.push(first);
    rest = sentences.slice(1);
  }
  const layers = [head.join(" ")];
  for (let index = 0; index < rest.length; index += 2)
    layers.push(rest.slice(index, index + 2).join(" "));
  return {
    layers,
    files: spokenFiles(facts?.changedFiles ?? [], resolve),
    failures: failedCommands(facts, resolve),
  };
}

export function drillDownSpeech(
  kind: "more" | "files" | "failures",
  answer: (AnswerLayers & { next: number }) | null,
  resolve: MFunctionType = mFallback,
): string {
  if (kind === "files") {
    return answer && answer.files.length > 0
      ? resolve(msg("Changed: {files}.", { files: answer.files.join(", ") }))
      : resolve(msg("No files changed."));
  }
  if (kind === "failures") {
    return answer && answer.failures.length > 0
      ? answer.failures.join(" ")
      : resolve(msg("Nothing failed."));
  }
  const layer = answer?.layers[answer.next];
  return layer ?? resolve(msg("Nothing more to read."));
}

export type ToastKind =
  | "typing-paused"
  | "speak-failed"
  | "too-many-errors"
  | "nothing-to-send"
  | "declined"
  | "cancelled"
  | "approved"
  | "send-failed"
  | "nothing-to-repeat"
  | "nothing-held"
  | "asleep";

export function toastText(kind: ToastKind, resolve: MFunctionType = mFallback): string {
  switch (kind) {
    case "typing-paused":
      return resolve(msg("Typing: hands-free paused"));
    case "speak-failed":
      return resolve(msg("Couldn't play speech. Hands-free keeps listening."));
    case "too-many-errors":
      return resolve(msg("Voice stopped after repeated errors."));
    case "nothing-to-send":
      return resolve(msg("Nothing to send."));
    case "declined":
      return resolve(msg("Declined."));
    case "cancelled":
      return resolve(msg("Cancelled."));
    case "approved":
      return resolve(msg("Approved."));
    case "send-failed":
      return resolve(msg("Couldn't send the message."));
    case "nothing-to-repeat":
      return resolve(msg("Nothing to repeat."));
    case "nothing-held":
      return resolve(msg("No message is held."));
    case "asleep":
      return resolve(msg("Asleep. Say wake up."));
  }
}

export function consentToast(profileId: string, resolve: MFunctionType = mFallback): string {
  return resolve(msg("Allow audio to {profile}", { profile: profileId }));
}

export function switchedToast(profileId: string, resolve: MFunctionType = mFallback): string {
  return resolve(msg("Switched voice to {profile}", { profile: profileId }));
}

export function voiceErrorToast(resolve: MFunctionType = mFallback): string {
  return resolve(msg("Voice input stopped."));
}

export const FATAL_ERROR_CODES: readonly string[] = [
  "microphone-blocked",
  "microphone-disconnected",
  "microphone-failed",
  "unavailable",
  "language-unsupported",
];

function trimEnd(text: string): string {
  return text.trim().replace(/[.?!]+$/, "");
}
