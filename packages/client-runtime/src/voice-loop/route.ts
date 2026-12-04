// Section 5: the escape first (step 0, revision 5), then a request is answered
// or refused, then loop commands, then command-only mode, then a message. The
// driver routes inside the controller's routeTranscript hook and dispatches the
// result in the same tick; the reducer re-checks safety anyway.

import { heldCommand, loopCommand, tellItMessage } from "./commands.ts";
import { isAdvance, isInspection, matchApproval, matchQuestion, parseConfirm } from "./requests.ts";
import { normalizedWords, phrase } from "./text.ts";
import type { LoopState, OpenRequest, RouteResult, VoiceProfile } from "./types.ts";

function firstRequest(requests: Map<string, OpenRequest>): OpenRequest | null {
  for (const request of requests.values()) return request;
  return null;
}

/**
 * "Use OpenAI voice", "switch to Local voice", "switch voice to Groq": the
 * profile named, matched on its id as whole words. The reducer checks grants.
 */
export function spokenSwitch(text: string, profiles: readonly VoiceProfile[]): VoiceProfile | null {
  const said = phrase(normalizedWords(text));
  for (const profile of profiles) {
    const name = phrase(normalizedWords(profile.id));
    if (!name) continue;
    const forms = [
      `use ${name} voice`,
      `switch to ${name} voice`,
      `switch voice to ${name}`,
      `use the ${name} voice`,
    ];
    if (forms.includes(said)) return profile;
  }
  return null;
}

export function route(
  text: string,
  state: Pick<LoopState, "requests" | "held"> & Partial<Pick<LoopState, "listenMode">>,
  profiles: readonly VoiceProfile[] = [],
): RouteResult {
  const command = loopCommand(text);
  // Step 0: asleep, only "wake up" counts; awake, the escape works even over a request.
  if (state.listenMode === "asleep") {
    return { kind: "consumed", action: { kind: command === "wake" ? "wake" : "ignored" } };
  }
  if (command === "stop") return { kind: "consumed", action: { kind: "stop" } };
  if (command === "sleep") return { kind: "consumed", action: { kind: "sleep" } };

  const request = firstRequest(state.requests);
  if (request) {
    // Inspection keeps a pending grant and is not a miss (revision 5).
    if (isInspection(text))
      return { kind: "consumed", action: { kind: "inspect", requestId: request.id } };
    if (command === "heard") return { kind: "consumed", action: { kind: "heard" } };
    if (request.kind === "approval") {
      // T31: "confirm" with a check code; the reducer compares it.
      const confirm = request.pendingGrant ? parseConfirm(text) : null;
      if (confirm?.code)
        return {
          kind: "consumed",
          action: { kind: "confirm", requestId: request.id, code: confirm.code },
        };
      const match = matchApproval(text, request.choices);
      if (match?.kind === "refuse") {
        return {
          kind: "consumed",
          action: { kind: "answer", requestId: request.id, decision: match.decision },
        };
      }
      if (match?.kind === "grant") {
        return {
          kind: "consumed",
          action: {
            kind: "grant-pending",
            requestId: request.id,
            decision: match.decision,
            label: match.label,
          },
        };
      }
      if (match?.kind === "confirm" && request.pendingGrant) {
        return { kind: "consumed", action: { kind: "confirm", requestId: request.id } };
      }
      const hint = match?.kind === "confirm" ? "nothing-to-confirm" : "approval";
      return { kind: "consumed", action: { kind: "refused", requestId: request.id, hint } };
    }
    if (isAdvance(text))
      return { kind: "consumed", action: { kind: "advance", requestId: request.id } };
    const picked = matchQuestion(text, request.options, request.multiSelect);
    if (picked) {
      const values = picked.map((index) => request.options[index]!.value);
      return { kind: "consumed", action: { kind: "select", requestId: request.id, values } };
    }
    return {
      kind: "consumed",
      action: { kind: "refused", requestId: request.id, hint: "question" },
    };
  }

  const held = heldCommand(text);
  if (held && state.held) return { kind: "consumed", action: { kind: held } };
  // I5: "Send" does nothing when nothing is held (revision 4, item 1).
  if (held === "send") return { kind: "consumed", action: { kind: "send" } };
  switch (command) {
    case "repeat":
    case "read-back":
    case "scratch-last":
    case "heard":
      return { kind: "consumed", action: { kind: command } };
    case "command-mode":
      return { kind: "consumed", action: { kind: "listen-mode", mode: "command" } };
    case "normal-mode":
      return { kind: "consumed", action: { kind: "listen-mode", mode: "normal" } };
    case "wake":
      // Already awake: nothing to do, and not a message.
      return { kind: "consumed", action: { kind: "ignored" } };
    case null:
      break;
  }
  const profile = spokenSwitch(text, profiles);
  if (profile) return { kind: "consumed", action: { kind: "switch", profile } };
  // Step 3: command-only mode takes a message only after "tell it".
  if (state.listenMode === "command") {
    const message = tellItMessage(text);
    return message === null
      ? { kind: "consumed", action: { kind: "command-only" } }
      : { kind: "message", text: message };
  }
  return { kind: "message" };
}
