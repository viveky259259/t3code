import { describe, expect, it } from "vite-plus/test";

import { handsFreeRequests } from "./handsFreeRequests";

const defaults = [
  { decision: "decline", label: "Decline" },
  { decision: "accept", label: "Approve" },
] as const;

describe("handsFreeRequests", () => {
  it("lists approvals with their on-screen labels, then the active question", () => {
    const requests = handsFreeRequests({
      approvals: [
        { requestId: "a" },
        { requestId: "b", options: [{ decision: "acceptForSession", label: "Allow for session" }] },
      ],
      activeQuestion: {
        id: "q",
        multiSelect: true,
        options: [{ label: "Postgres", value: "pg" }, { label: "SQLite" }],
      },
      defaultOptions: defaults,
      resolveLabel: (label) => `[${label}]`,
    });
    expect(requests).toEqual([
      {
        id: "a",
        kind: "approval",
        choices: [
          { label: "[Decline]", decision: "decline" },
          { label: "[Approve]", decision: "accept" },
        ],
      },
      {
        id: "b",
        kind: "approval",
        choices: [{ label: "Allow for session", decision: "acceptForSession" }],
      },
      {
        id: "q",
        kind: "question",
        multiSelect: true,
        options: [
          { label: "Postgres", value: "pg" },
          { label: "SQLite", value: "SQLite" },
        ],
      },
    ]);
  });
});
