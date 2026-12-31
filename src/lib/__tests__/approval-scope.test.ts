import { describe, expect, it } from "vitest";
import { toApprovalScope, toAcceptanceScope } from "../approval-scope";
import { elapsedBucket } from "../pending-time";

describe("approval scope mappers", () => {
  it("maps drafts, tolerating nulls and missing fields", () => {
    expect(toApprovalScope(null, undefined, "2026-01-01T00:00:00.000Z")).toEqual({
      documents: [],
      tasks: [],
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(
      toApprovalScope(
        [{ title: "D", type: "prd" }],
        [{ title: "T" }, { title: "U", priority: "low", acceptanceCriteriaItems: [{}, {}] }],
        new Date("2026-01-02T00:00:00.000Z"),
      ),
    ).toEqual({
      documents: [{ title: "D", type: "prd" }],
      tasks: [
        { title: "T", priority: null, acCount: 0 },
        { title: "U", priority: "low", acCount: 2 },
      ],
      updatedAt: "2026-01-02T00:00:00.000Z",
    });
  });

  it("summarizes acceptance rows", () => {
    expect(toAcceptanceScope([])).toEqual({ total: 0, passed: 0, requiredUnmet: 0 });
    expect(
      toAcceptanceScope([
        { required: true, status: "passed" },
        { required: true, status: "failed" },
        { required: false, status: "pending" },
      ]),
    ).toEqual({ total: 3, passed: 1, requiredUnmet: 1 });
  });
});

describe("elapsedBucket", () => {
  const now = Date.parse("2026-11-28T12:00:00.000Z");
  it.each([
    ["2026-11-28T11:59:30.000Z", { key: "justNow", params: {} }],
    ["2026-11-28T13:00:00.000Z", { key: "justNow", params: {} }],
    ["not a date", { key: "justNow", params: {} }],
    ["2026-11-28T11:15:00.000Z", { key: "minutes", params: { count: 45 } }],
    ["2026-11-28T07:00:00.000Z", { key: "hours", params: { count: 5 } }],
    ["2026-11-25T12:00:00.000Z", { key: "days", params: { count: 3 } }],
  ])("%s", (since, expected) => {
    expect(elapsedBucket(since, now)).toEqual(expected);
  });
});
