// add-swarm-run-single-agent — the swarm_worker turn payload contract and the worker prompt.
import { describe, expect, it } from "vitest";
import {
  hasSwarmToken, redactSwarmTurnPayload, scrubSwarmToken, swarmTurnPayloadSchema, validateSwarmTurnPayload,
} from "@/services/swarm-turn-payload";
import { composeSwarmWorkerPrompt } from "../../../cli/swarm-prompt.mjs";

const swarm = {
  version: 1 as const, runUuid: "R", workerUuid: "W", workerIndex: 2, attempt: 1, attemptUuid: "A",
  sessionId: "swarm:W:1", rootIdeaUuid: "I", projectUuid: "P", mode: "writable" as const,
  baseSha: "abcdef1", branch: "chorus/swarm/R/w2", writeScope: ["src/**"], timeoutSec: 600,
  budget: { workerBudgetTokens: null, workerBudgetUsd: 1.5 }, token: "chw_secret",
};

describe("swarm turn payload", () => {
  it("validates against its session and scrubs the token", () => {
    expect(validateSwarmTurnPayload({ swarm }, { sessionId: "swarm:W:1", directIdeaUuid: "I" }).swarm.token).toBe("chw_secret");
    expect(() => validateSwarmTurnPayload({ swarm }, { sessionId: "swarm:W:2", directIdeaUuid: "I" })).toThrow(/does not match/);
    expect(() => validateSwarmTurnPayload({ swarm }, { sessionId: "swarm:W:1", directIdeaUuid: "J" })).toThrow(/does not match/);
    expect(() => validateSwarmTurnPayload({ swarm: { ...swarm, sessionId: "swarm:X:1" } }, { sessionId: "swarm:X:1", directIdeaUuid: "I" })).toThrow();
    expect(() => validateSwarmTurnPayload({ swarm: { ...swarm, token: "cho_x" } }, { sessionId: "swarm:W:1", directIdeaUuid: "I" })).toThrow();
    const scrubbed = scrubSwarmToken({ swarm }) as { swarm: { token: null } };
    expect(scrubbed.swarm.token).toBeNull();
    expect(swarmTurnPayloadSchema.parse(scrubbed)).toBeTruthy();
    expect(scrubSwarmToken({ other: 1 })).toEqual({ other: 1 });
  });

  it("redacts the token from any shown payload, even a malformed one", () => {
    expect(hasSwarmToken({ swarm })).toBe(true);
    expect(redactSwarmTurnPayload({ swarm })).toEqual({ swarm: { ...swarm, token: null } });
    // Not schema-valid (extra key), still redacted.
    expect(redactSwarmTurnPayload({ swarm: { token: "chw_x", extra: 1 }, other: 2 })).toEqual({ swarm: { token: null, extra: 1 }, other: 2 });
    for (const value of [null, undefined, "chw_s", [], { swarm: null }, { swarm: [] }, { swarm: { token: null } }, { kind: "research" }]) {
      expect(hasSwarmToken(value)).toBe(false);
      expect(redactSwarmTurnPayload(value)).toBe(value);
    }
  });

  it("builds the scoped worker prompt from the payload without the token", () => {
    const prompt = composeSwarmWorkerPrompt({ swarm, runGoal: "G", workerGoal: "shard", expectedOutput: "list", input: { a: 1 }, targetType: "task", targetUuid: "T" });
    expect(prompt).toContain("worker 2 (attempt 1)");
    expect(prompt).toContain("WRITABLE");
    expect(prompt).toContain("src/**");
    expect(prompt).toContain("chorus_swarm_deliver");
    expect(prompt).toContain("Never perform gate actions");
    expect(prompt).not.toContain("chw_");
    const readonly = composeSwarmWorkerPrompt({ swarm: { ...swarm, mode: "readonly", branch: null }, runGoal: "G", workerGoal: "s", expectedOutput: "o", input: "x".repeat(9000), targetType: "idea", targetUuid: "I" });
    expect(readonly).toContain("READONLY");
    expect(readonly).toContain("…");
    expect(composeSwarmWorkerPrompt({ swarm: { ...swarm, branch: null }, runGoal: "G", workerGoal: "s", expectedOutput: "o", targetType: "idea", targetUuid: "I" })).toContain("(none)");
  });
});
