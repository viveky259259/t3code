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
