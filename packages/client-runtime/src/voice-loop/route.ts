// Section 5: a request is answered or refused first, then loop commands, then
// a message. The driver routes inside the controller's routeTranscript hook and
// dispatches the result in the same tick; the reducer re-checks safety anyway.

import { heldCommand, isStopListening } from "./commands.ts";
import { isAdvance, matchApproval, matchQuestion } from "./requests.ts";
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
  state: Pick<LoopState, "requests" | "held">,
  profiles: readonly VoiceProfile[] = [],
): RouteResult {
  const request = firstRequest(state.requests);
  if (request) {
    if (request.kind === "approval") {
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

  const command = heldCommand(text);
  if (command && state.held) return { kind: "consumed", action: { kind: command } };
  // I5: "Send" does nothing when nothing is held (see OPEN-ISSUES.md, item 1).
  if (command === "send") return { kind: "consumed", action: { kind: "send" } };
  if (isStopListening(text)) return { kind: "consumed", action: { kind: "stop" } };
  const profile = spokenSwitch(text, profiles);
  if (profile) return { kind: "consumed", action: { kind: "switch", profile } };
  return { kind: "message" };
}
