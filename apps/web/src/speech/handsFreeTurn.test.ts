import { describe, expect, it } from "vite-plus/test";

import { finishedTurnReport } from "./handsFreeTurn";

const item = (fields: Record<string, unknown>) => ({
  item: { runId: "run-2", ...fields } as never,
});

describe("finishedTurnReport (revision 6, T36)", () => {
  it("takes the last run's final answer, changed files and commands", () => {
    const report = finishedTurnReport([
      item({
        runId: "run-1",
        type: "assistant_message",
        text: "Old answer.",
        phase: "final_answer",
      }),
      item({ type: "command_execution", input: "npm test", exitCode: 1 }),
      item({ type: "file_change", fileName: "src/a.ts" }),
      item({ type: "file_change", fileName: "src/a.ts" }),
      item({ type: "command_execution", input: "npm test", outputIndicatesFailure: true }),
      item({ type: "command_execution", input: "ls" }),
      item({ type: "assistant_message", text: "Working on it.", phase: "commentary" }),
      item({ type: "assistant_message", text: "Fixed the test.", phase: "final_answer" }),
      item({ type: "file_change", fileName: "sub/x.ts", parentItemId: "agent-1" }),
    ]);
    expect(report.answer).toBe("Fixed the test.");
    expect(report.facts.changedFiles).toEqual(["src/a.ts"]);
    expect(report.facts.commands).toEqual([
      { command: "npm test", exitCode: 1 },
      { command: "npm test", exitCode: 1 },
      { command: "ls", exitCode: null },
    ]);
  });

  it("has nothing to say for a thread with no runs", () => {
    expect(finishedTurnReport([])).toEqual({
      answer: undefined,
      facts: { changedFiles: [], commands: [] },
    });
  });
});
