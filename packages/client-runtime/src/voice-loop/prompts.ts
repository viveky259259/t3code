import { mFallback, msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import type { RequestInfo, TurnOutcome } from "./types.ts";

const MAX_SUMMARY_WORDS = 40;

export type RefusalHint = "approval" | "question" | "nothing-to-confirm";

export function requestPrompt(request: RequestInfo, resolve: MFunctionType = mFallback): string {
  if (request.kind === "approval") {
    return request.summary
      ? resolve(msg("{summary}. Say approve or decline.", { summary: trimEnd(request.summary) }))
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

export function confirmPrompt(label: string, resolve: MFunctionType = mFallback): string {
  return resolve(msg("{label}? Say confirm.", { label: trimEnd(label) }));
}

export function refusalPrompt(hint: RefusalHint, resolve: MFunctionType = mFallback): string {
  switch (hint) {
    case "approval":
      return resolve(msg("Not sent: say approve or decline."));
    case "question":
      return resolve(msg("Not sent: say an option number."));
    case "nothing-to-confirm":
      return resolve(msg("Nothing to confirm. Say approve or decline."));
  }
}

export function turnEndedSpeech(
  outcome: TurnOutcome,
  answer: string | undefined,
  resolve: MFunctionType = mFallback,
): string | null {
  if (outcome !== "completed") return resolve(msg("The turn failed. Details are on screen."));
  if (!answer || answer.trim() === "") return null;
  return spokenSummary(answer, resolve);
}

// Phase 3 replaces this with a real summary; for now the first sentences, capped.
function spokenSummary(answer: string, resolve: MFunctionType = mFallback): string {
  const plain = answer
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/[#*_>]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const sentences = plain.match(/[^.!?]+[.!?]+/g) ?? [plain];
  const words = sentences.slice(0, 2).join(" ").trim().split(" ");
  const capped = words.slice(0, MAX_SUMMARY_WORDS).join(" ");
  return words.length > MAX_SUMMARY_WORDS
    ? resolve(msg("{summary}… Details are on screen.", { summary: capped }))
    : capped;
}

export type ToastKind =
  | "typing-paused"
  | "speak-failed"
  | "too-many-errors"
  | "nothing-to-send"
  | "declined"
  | "cancelled"
  | "approved"
  | "send-failed";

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
