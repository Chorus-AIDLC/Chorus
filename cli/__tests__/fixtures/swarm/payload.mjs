// A valid operationPayload.swarm (version 1) for daemon swarm tests.
export function swarmPayload(overrides = {}) {
  return {
    version: 1, runUuid: "run-1", workerUuid: "w-1", workerIndex: 1, attempt: 1, attemptUuid: "att-1",
    sessionId: "swarm:w-1:1", rootIdeaUuid: "idea-1", projectUuid: "proj-1", mode: "readonly",
    baseSha: null, branch: null, writeScope: [], timeoutSec: 600,
    budget: { workerBudgetTokens: null, workerBudgetUsd: null }, token: "chw_attempt_token", ...overrides,
  };
}
