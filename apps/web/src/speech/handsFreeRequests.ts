import { highRiskCommand, type RequestInfo } from "@t3tools/client-runtime/voice-loop";
import type { ProviderApprovalOption, ProviderRequestKind } from "@t3tools/contracts";
import { msg } from "gt-react";

import { m } from "../i18n/messages";

type Approval = {
  readonly requestId: string;
  readonly options?: ReadonlyArray<ProviderApprovalOption> | undefined;
  readonly requestKind?: ProviderRequestKind | undefined;
  readonly detail?: string | undefined;
  readonly reason?: string | undefined;
  readonly appName?: string | undefined;
};

const MAX_SUMMARY_WORDS = 10;

function firstLine(text: string): string {
  return (
    text
      .split(/\r?\n/)
      .find((line) => line.trim())
      ?.trim() ?? ""
  );
}

function shorten(text: string): string {
  const words = text.split(/\s+/).filter(Boolean);
  return words.length > MAX_SUMMARY_WORDS
    ? `${words.slice(0, MAX_SUMMARY_WORDS).join(" ")}…`
    : words.join(" ");
}

/**
 * Revision 5: the prompt leads with the decisive fact ("Run npm test"), "details" reads the
 * rest, and destructive commands and permission changes need a check code to grant.
 */
function describe(
  approval: Approval,
): Pick<Extract<RequestInfo, { kind: "approval" }>, "summary" | "detail" | "risk"> {
  const kind = approval.requestKind;
  if (!kind) return {};
  const detail = approval.detail?.trim() || undefined;
  const reason = approval.reason?.trim() || undefined;
  const line = detail ? shorten(firstLine(detail)) : "";
  let summary: string;
  switch (kind) {
    case "command":
      summary = line ? m(msg("Run {command}", { command: line })) : m(msg("Run a command"));
      break;
    case "file-change":
      summary = line ? m(msg("Change {file}", { file: line })) : m(msg("Change files"));
      break;
    case "file-read":
      summary = line ? m(msg("Read {file}", { file: line })) : m(msg("Read files"));
      break;
    case "mcp-elicitation":
      summary = approval.appName
        ? m(msg("{app} asks for input", { app: approval.appName }))
        : m(msg("A tool asks for input"));
      break;
    case "permission":
      summary = m(msg("Allow more access"));
      break;
  }
  const said = [detail, reason].filter(Boolean).join(". ");
  const risky =
    kind === "permission" || (kind === "command" && !!detail && highRiskCommand(detail));
  return {
    summary,
    ...(said ? { detail: said } : {}),
    ...(risky ? { risk: "high" as const } : {}),
  };
}

type Question = {
  readonly id: string;
  readonly options: ReadonlyArray<{ readonly label: string; readonly value?: string | undefined }>;
  readonly multiSelect?: boolean | undefined;
};

/**
 * The open requests in the order T3 shows them: approvals, then the active question.
 * Labels are what the user sees, so a spoken label matches what is on screen.
 */
export function handsFreeRequests(input: {
  readonly approvals: ReadonlyArray<Approval>;
  readonly activeQuestion: Question | null;
  readonly defaultOptions: ReadonlyArray<ProviderApprovalOption>;
  readonly resolveLabel: (label: string) => string;
}): RequestInfo[] {
  const approvals = input.approvals.map((approval): RequestInfo => {
    const options = approval.options ?? input.defaultOptions;
    const translate = approval.options === undefined;
    return {
      id: approval.requestId,
      kind: "approval",
      choices: options.map((option) => ({
        label: translate ? input.resolveLabel(option.label) : option.label,
        decision: option.decision,
      })),
      ...describe(approval),
    };
  });
  const question = input.activeQuestion;
  if (!question) return approvals;
  return [
    ...approvals,
    {
      id: question.id,
      kind: "question",
      multiSelect: question.multiSelect === true,
      options: question.options.map((option) => ({
        label: option.label,
        value: option.value ?? option.label,
      })),
    },
  ];
}
