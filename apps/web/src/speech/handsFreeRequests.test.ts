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

describe("handsFreeRequests, revision 5", () => {
  const base = { activeQuestion: null, defaultOptions: defaults, resolveLabel: (l: string) => l };

  it("leads with the decisive fact, keeps the detail, and flags destructive commands", () => {
    const [plain, risky, permission] = handsFreeRequests({
      ...base,
      approvals: [
        { requestId: "a", requestKind: "command", detail: "npm test --workspace web" },
        { requestId: "b", requestKind: "command", detail: "rm -rf build\nls" },
        { requestId: "c", requestKind: "permission", reason: "Needs network access" },
      ],
    });
    expect(plain).toMatchObject({
      summary: "Run npm test --workspace web",
      detail: "npm test --workspace web",
    });
    expect(plain).not.toHaveProperty("risk");
    expect(risky).toMatchObject({ summary: "Run rm -rf build", risk: "high" });
    expect(permission).toMatchObject({
      summary: "Allow more access",
      detail: "Needs network access",
      risk: "high",
    });
  });

  it("shortens a long command in the summary", () => {
    const [request] = handsFreeRequests({
      ...base,
      approvals: [
        {
          requestId: "a",
          requestKind: "command",
          detail: "one two three four five six seven eight nine ten eleven twelve thirteen",
        },
      ],
    });
    expect(request).toMatchObject({
      summary: "Run one two three four five six seven eight nine ten…",
    });
  });
});
