import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { joinAgySkill } from "./helpers/agy-skill";
import { TOOL_PERMISSIONS } from "@/mcp/tools/permission-map";
import { SWARM_WORKER_TOOLS } from "@/lib/swarm-worker-guard";

// add-swarm-run-single-agent §3.4 / §3.8: every skill surface documents the swarm
// main-agent flow and the worker contract, and docs/MCP_TOOLS.md lists every swarm tool.

const root = path.resolve(__dirname, "../..");
const read = (file: string) => joinAgySkill(root, file, readFileSync(path.join(root, file), "utf8"));

const surfaces = [
  { name: "Standalone", develop: "public/skill/develop-chorus/SKILL.md", overview: "public/skill/chorus/SKILL.md" },
  { name: "Claude Code", develop: "public/chorus-plugin/skills/develop/SKILL.md", overview: "public/chorus-plugin/skills/chorus/SKILL.md" },
  { name: "Codex/TRAE", develop: "plugins/chorus/skills/develop/SKILL.md", overview: "plugins/chorus/skills/chorus/SKILL.md" },
  { name: "OpenClaw", develop: "packages/openclaw-plugin/skills/develop/SKILL.md", overview: "packages/openclaw-plugin/skills/chorus/SKILL.md" },
  { name: "Kiro", develop: "public/kiro-plugin/.kiro/skills/chorus-develop/SKILL.md", overview: "public/kiro-plugin/.kiro/steering/chorus.md" },
  { name: "Pi", develop: "packages/chorus-pi/skills/develop/SKILL.md", overview: "packages/chorus-pi/skills/chorus/SKILL.md" },
  { name: "dsh", develop: "packages/chorus-dsh/skills/develop-chorus/SKILL.md", overview: "packages/chorus-dsh/skills/chorus/SKILL.md" },
  { name: "Hermes", develop: "packages/chorus-hermes/chorus/skills/develop/SKILL.md", overview: "packages/chorus-hermes/chorus/skills/chorus/SKILL.md" },
  { name: "agy", develop: "public/agy-plugin/skills/chorus-develop/SKILL.md", overview: "public/agy-plugin/skills/chorus/SKILL.md" },
];

const swarmTools = [
  ...Object.keys(TOOL_PERMISSIONS).filter((tool) => tool.startsWith("chorus_swarm_")),
  ...SWARM_WORKER_TOOLS,
];

function section(text: string, heading: string): string {
  return text.split(`${heading}\n`)[1]?.split(/^## (?!#)/m)[0] ?? "";
}

const flowRules = [
  /each shard has/i,
  /clear \*\*input\*\*/,
  /clear \*\*expected output\*\*/,
  /\*\*aggregator\*\*/,
  /no agent-side start or confirm tool/,
  /human (MUST|needs to) confirm the plan card/,
  /end your turn/i,
  /`swarm_run_completed`/,
  // simplify-swarm-goal-entry: the goal-request wake and its launch / decline contract.
  /`swarm_requested`/,
  /The request is the authorisation/,
  /replaces every budget field with the tier's values/,
  /`declined_by_agent`/,
  /`request_expired`/,
  /Only `accepted: true` deliveries count/,
  /git merge --no-ff/,
  /On a conflict, stop/,
  /git merge --abort/,
  // Writable finalize binds each merged worker to the SHA actually merged (= delivery.verifiedSha).
  /git merge --no-ff <verifiedSha>/,
  /merged: \[\{ workerUuid: "<worker-uuid>", sha: "<verifiedSha>" \}\]/,
  /must equal its accepted delivery's `verifiedSha`/,
  /`mergedWorkerUuids` list \(no SHA\) is deprecated/,
  /`plan_expired`/,
  /Finalize within 24 hours/,
  /fewer, fuller workers/,
  /Continue the normal Task flow/,
  /submit for verify/,
];

// add-swarm-cross-agent-delegation §10: Team vs swarm, executor selection, review evidence, YOLO.
const delegationRules = [
  /### Swarm or Team delegation\?/,
  /one party must own the work end to end/,
  /a Team-assigned developer may swarm its own Task/,
  /### Choosing executors/,
  /`executorAgentUuid`/,
  /`candidateAgentUuids`/,
  /unique lowest load/,
  /`executor_not_same_owner`/,
  /`executor_not_in_pool`/,
  /`executor_ineligible`/,
  /Team-managed and its Team automation is paused/,
  /must also be eligible, online and capable/,
  /produce \*\*evidence\*\*, never a VERDICT/,
  /`review_orchestrator_subagent_fallback`/,
  /YOLO does not auto-confirm an agent-proposed plan/,
  // §6 / §7: widened reads, revocation, retained-branch merge guard, per-executor usage, diagnostics.
  /executor's full read access/,
  /`project_access_lost`/,
  /`executor_revoked`/,
  /Removal from a Chorus Team is \*\*not\*\* a revocation source/,
  /`confirmRevokedMerge: true`/,
  /\*\*Allow merge\*\*/,
  /`revoked_merge_authorized` run event for the branch's daemon-verified SHA/,
  /The authorisation event is the required human path/,
  /`revoked_merge_unauthorized`/,
  /conservatively marked `revokedBranch: true`, even with no delivery/,
  /`executorUsage`/,
  /`diagnostic: \{ exitCode, signal, reason, summary \}`/,
];

const overviewTerms = [
  /\| \*\*Chorus Team\*\* \|/,
  /\| \*\*sub-agent\*\* \|/,
  /\| \*\*swarm worker\*\* \|/,
  /\*\*Team or swarm\?\*\*/,
];

const workerRules = [
  /\[Chorus swarm worker\]/,
  /`swarm:<workerUuid>:<attempt>`/,
  /`swarm_worker_forbidden`/,
  /Deliver exactly once/,
  /stable `dedupeKey`/,
  /\*\*No gate actions\.\*\*/,
  /Never merge, rebase or push other branches/,
];

describe("swarm skill docs", () => {
  it("covers every swarm tool", () => {
    expect(swarmTools).toHaveLength(13);
  });

  for (const surface of surfaces) {
    it(`${surface.name}: the develop skill documents the main-agent flow and the worker contract`, () => {
      const text = section(read(surface.develop), "## Swarm Runs (parallel swarm workers)");
      expect(text, surface.develop).not.toBe("");
      for (const tool of swarmTools) expect(text, `${surface.develop}: ${tool}`).toContain(tool);
      for (const rule of [...flowRules, ...delegationRules, ...workerRules]) expect(text, `${surface.develop}: ${rule}`).toMatch(rule);
    });

    it(`${surface.name}: the overview lists the swarm tools`, () => {
      const text = read(surface.overview);
      expect(text, surface.overview).toContain("### Swarm Runs");
      for (const tool of swarmTools.filter((tool) => !SWARM_WORKER_TOOLS.includes(tool as never))) {
        expect(text, `${surface.overview}: ${tool}`).toContain(`\`${tool}\``);
      }
      expect(text).toContain("`chorus_swarm_worker_context`");
      for (const rule of overviewTerms) expect(text, `${surface.overview}: ${rule}`).toMatch(rule);
    });

    it(`${surface.name}: no skill calls Agent Teams "swarm mode" or swarm workers "workers of your own agent"`, () => {
      for (const file of [surface.develop, surface.overview]) {
        const text = read(file);
        expect(text, file).not.toMatch(/swarm mode/i);
        expect(text, file).not.toMatch(/workers of (your own agent|yourself)/i);
      }
    });
  }

  it("docs/MCP_TOOLS.md documents every swarm tool and its gate", () => {
    const text = readFileSync(path.join(root, "docs/MCP_TOOLS.md"), "utf8");
    for (const tool of swarmTools) expect(text, tool).toContain(`### ${tool}\n`);
    for (const [tool, permission] of Object.entries(TOOL_PERMISSIONS)) {
      if (tool.startsWith("chorus_swarm_")) expect(text, tool).toContain(`| \`${tool}\` | \`${permission}\` |`);
    }
  });
});
