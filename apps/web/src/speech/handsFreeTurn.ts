// Revision 6 (T36, section 5.1): what the turn that just finished said and did,
// read from the thread on screen when the turn ends, for the spoken headline and
// "tell me more", "which files?", "what failed?".

import type { TurnFacts } from "@t3tools/client-runtime/voice-loop";

type TurnItemLike = {
  readonly type: string;
  readonly runId: string | null;
  readonly text?: string;
  readonly phase?: string;
  readonly fileName?: string;
  readonly input?: string;
  readonly exitCode?: number;
  readonly outputIndicatesFailure?: boolean;
  readonly parentItemId?: string | null;
};

export type FinishedTurn = { readonly answer: string | undefined; readonly facts: TurnFacts };

/** The last run's final answer, changed files and commands. Subagent items are left out. */
export function finishedTurnReport(
  items: ReadonlyArray<{ readonly item: TurnItemLike }>,
): FinishedTurn {
  let runId: string | null = null;
  for (let index = items.length - 1; index >= 0; index--) {
    const id = items[index]!.item.runId;
    if (id !== null) {
      runId = id;
      break;
    }
  }
  const run = items
    .map((entry) => entry.item)
    .filter((item) => runId !== null && item.runId === runId && !item.parentItemId);
  const messages = run.filter((item) => item.type === "assistant_message" && item.text);
  const final = messages.filter((item) => item.phase === "final_answer").at(-1) ?? messages.at(-1);
  const changedFiles = [
    ...new Set(
      run.flatMap((item) => (item.type === "file_change" && item.fileName ? [item.fileName] : [])),
    ),
  ];
  const commands = run.flatMap((item) =>
    item.type === "command_execution" && item.input
      ? [
          {
            command: item.input,
            exitCode: item.exitCode ?? (item.outputIndicatesFailure ? 1 : null),
          },
        ]
      : [],
  );
  return { answer: final?.text, facts: { changedFiles, commands } };
}
