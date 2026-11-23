import type { RequestInfo } from "@t3tools/client-runtime/voice-loop";
import type { ProviderApprovalOption } from "@t3tools/contracts";

type Approval = {
  readonly requestId: string;
  readonly options?: ReadonlyArray<ProviderApprovalOption> | undefined;
};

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
