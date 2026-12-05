// Loop commands (section 5, step 2). Whole utterances only, so
// "send the email to Sam" is a message. Word lists are tunable (section 15).
// Ported from codex-voice `held_input_command` (local_voice.rs:83-105).

import { normalizedWords, phrase, trimFillers } from "./text.ts";

/** Polite words around a command: "cancel please", "um, never mind". */
const LEADING = ["ok", "okay", "um", "uh", "hmm", "please", "so"];
const TRAILING = ["please", "thanks"];

function commandPhrase(text: string): string {
  let words = normalizedWords(text);
  if (
    words.length > 2 &&
    words[words.length - 2] === "thank" &&
    words[words.length - 1] === "you"
  ) {
    words = words.slice(0, -2);
  }
  return phrase(trimFillers(words, LEADING, TRAILING));
}

const SEND_PHRASES: readonly string[] = [
  "send",
  "send it",
  "send that",
  "send now",
  "send it now",
  "send this",
  "send the message",
  "submit",
  "go",
];

const CANCEL_PHRASES: readonly string[] = [
  "cancel",
  "cancel it",
  "cancel that",
  "cancel this",
  "cancel the message",
  "never mind",
  "nevermind",
  "scratch that",
  "don't send",
  "don't send it",
  "do not send",
  "do not send it",
  "delete that",
  "discard",
  "discard it",
  "discard that",
];

const STOP_LISTENING_PHRASES: readonly string[] = ["stop listening", "pause listening"];

export type LoopCommand = "send" | "cancel" | "stop";

/** The held-message command an utterance is, if it is one. */
export function heldCommand(text: string): "send" | "cancel" | null {
  const said = commandPhrase(text);
  if (SEND_PHRASES.includes(said)) return "send";
  if (CANCEL_PHRASES.includes(said)) return "cancel";
  return null;
}

export function isStopListening(text: string): boolean {
  return STOP_LISTENING_PHRASES.includes(commandPhrase(text));
}

// Revision 5 (phase A): escape, recovery and mode commands. Whole utterances only.
const SLEEP_PHRASES: readonly string[] = ["sleep", "go to sleep", "sleep now"];
const WAKE_PHRASES: readonly string[] = ["wake up", "wake", "wake up now"];
const REPEAT_PHRASES: readonly string[] = [
  "say again",
  "say that again",
  "say it again",
  "repeat",
  "repeat that",
  "repeat it",
  "come again",
];
const READ_BACK_PHRASES: readonly string[] = [
  "read it back",
  "read that back",
  "read back",
  "read me the message",
  "read the message",
];
const SCRATCH_LAST_PHRASES: readonly string[] = [
  "scratch that last bit",
  "scratch the last bit",
  "scratch the last part",
  "delete the last bit",
  "delete the last part",
  "remove the last part",
];
const HEARD_PHRASES: readonly string[] = [
  "what did you hear",
  "what did you hear me say",
  "what did i say",
];
const COMMAND_MODE_PHRASES: readonly string[] = ["command mode", "command only", "commands only"];
const NORMAL_MODE_PHRASES: readonly string[] = [
  "dictation mode",
  "normal mode",
  "exit command mode",
  "leave command mode",
];

// Revision 6: drill-down into the last answer (section 5, step 2), and skipping speech.
// "Continue" is left out on purpose: people say it to the agent.
const MORE_PHRASES: readonly string[] = ["tell me more", "more", "go on", "what else", "read more"];
const FILES_PHRASES: readonly string[] = [
  "which files",
  "what files",
  "what changed",
  "which files changed",
  "what files changed",
  "list the files",
];
const FAILURES_PHRASES: readonly string[] = [
  "what failed",
  "what broke",
  "what went wrong",
  "why did it fail",
];
const SKIP_PHRASES: readonly string[] = [
  "skip",
  "skip it",
  "skip that",
  "stop talking",
  "quiet",
  "be quiet",
];

export type LoopCommandKind =
  | "stop"
  | "sleep"
  | "wake"
  | "repeat"
  | "read-back"
  | "scratch-last"
  | "heard"
  | "command-mode"
  | "normal-mode"
  | "more"
  | "files"
  | "failures"
  | "skip";

/** The escape, recovery or mode command an utterance is, if it is one. */
export function loopCommand(text: string): LoopCommandKind | null {
  const said = commandPhrase(text);
  if (STOP_LISTENING_PHRASES.includes(said)) return "stop";
  if (SLEEP_PHRASES.includes(said)) return "sleep";
  if (WAKE_PHRASES.includes(said)) return "wake";
  if (REPEAT_PHRASES.includes(said)) return "repeat";
  if (READ_BACK_PHRASES.includes(said)) return "read-back";
  if (SCRATCH_LAST_PHRASES.includes(said)) return "scratch-last";
  if (HEARD_PHRASES.includes(said)) return "heard";
  if (COMMAND_MODE_PHRASES.includes(said)) return "command-mode";
  if (NORMAL_MODE_PHRASES.includes(said)) return "normal-mode";
  if (MORE_PHRASES.includes(said)) return "more";
  if (FILES_PHRASES.includes(said)) return "files";
  if (FAILURES_PHRASES.includes(said)) return "failures";
  if (SKIP_PHRASES.includes(said)) return "skip";
  return null;
}

const TELL_IT =
  /^\s*(?:(?:ok(?:ay)?|so|um|uh)[\s,]+)?tell (?:it|the agent)\b[\s,:;.-]*(?:to\b\s*)?/i;

/** Command-only mode: "tell it to rename the module" is the message "rename the module". */
export function tellItMessage(text: string): string | null {
  const match = TELL_IT.exec(text);
  if (!match) return null;
  const rest = text.slice(match[0].length).trim();
  return rest.length > 0 ? rest : null;
}
