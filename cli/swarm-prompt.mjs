// add-swarm-run-single-agent §3.6 — the scoped wake prompt of one swarm worker attempt.
// Shared by the server (stored as the swarm_worker turn's promptText) and the daemon, so
// the worker prompt is a single reviewed template. It is built only from the attempt's
// `operationPayload.swarm` plus the worker's plan entry and NEVER contains the token.

const MAX_INPUT_CHARS = 8000;

function renderInput(input) {
  if (input === undefined || input === null) return "(none)";
  const text = typeof input === "string" ? input : JSON.stringify(input, null, 2);
  return text.length > MAX_INPUT_CHARS ? `${text.slice(0, MAX_INPUT_CHARS - 1)}…` : text;
}

/**
 * @param {{
 *   swarm: { runUuid: string, workerUuid: string, workerIndex: number, attempt: number,
 *     rootIdeaUuid: string, mode: "readonly"|"writable", baseSha: string|null,
 *     branch: string|null, writeScope: string[], timeoutSec: number },
 *   runGoal: string, workerGoal: string, expectedOutput: string, input?: unknown,
 *   targetType: string, targetUuid: string,
 * }} params
 * @returns {string}
 */
export function composeSwarmWorkerPrompt(params) {
  const { swarm } = params;
  const writable = swarm.mode === "writable";
  const lines = [
    `[Chorus swarm worker] You are worker ${swarm.workerIndex} (attempt ${swarm.attempt}) of swarm run ${swarm.runUuid}.`,
    `The run works on ${params.targetType} ${params.targetUuid} (root Idea ${swarm.rootIdeaUuid}).`,
    ``,
    `Run goal: ${params.runGoal}`,
    `Your shard goal: ${params.workerGoal}`,
    `Expected output: ${params.expectedOutput}`,
    `Shard input:`,
    renderInput(params.input),
    ``,
    writable
      ? `Mode: WRITABLE. Work only in this worktree on branch ${swarm.branch ?? "(assigned by the daemon)"} ` +
        `created from base ${swarm.baseSha}. Change only files matching your write scope: ` +
        `${swarm.writeScope.join(", ")}. Commit your work on that branch; never merge, rebase or push other branches.`
      : `Mode: READONLY. Do not modify any file, branch or Chorus entity. Investigate and report only. Code and test execution are not guaranteed. Report tests you could not execute as not run, never passed.`,
    `Time limit: ${swarm.timeoutSec} seconds from start.`,
    ``,
    `Use only the Chorus swarm worker tools:`,
    `- chorus_swarm_worker_context to read your server-asserted identity (main agent and executor) and assignment;`,
    `- chorus_swarm_progress for short progress notes (optional);`,
    `- chorus_swarm_heartbeat is optional (the daemon heartbeats for you);`,
    `- chorus_swarm_deliver exactly once at the end, with outcome "succeeded" or "failed", a concise summary, ` +
      `structured detail when useful, and a stable dedupeKey.` +
      (writable
        ? ` Writable, succeeded: commit your finished work, then pass commitSha = \`git rev-parse HEAD\` and ` +
          `descendsFromStartHead = true only if \`git merge-base --is-ancestor "$CHORUS_SWARM_START_HEAD" <commitSha>\` exits 0; ` +
          `the daemon re-checks that commit after you exit. Writable, failed: do not commit broken or partial work just to ` +
          `have a SHA — deliver "failed" with the reason and no commitSha.`
        : ""),
    `You may read the run's Idea, Proposals, Tasks and Documents with chorus_get_idea / chorus_get_proposal / ` +
      `chorus_get_task / chorus_get_document.`,
    ``,
    `Never perform gate actions: do not claim, submit, verify, approve, reject or close any Task or Proposal, ` +
      `do not answer or resolve elaboration, do not comment on behalf of a human, and do not spawn further agents. ` +
      `The main agent aggregates your delivery.`,
  ];
  return lines.join("\n");
}
