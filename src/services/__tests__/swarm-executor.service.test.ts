// add-swarm-cross-agent-delegation §4 — pure executor selection (selectExecutors):
// kind → role mapping, worker members in every pool, pool ∩ eligible ∩ online ∩ capable,
// fallback, unique minimum load with tie → main agent, in-plan load, paused / no Team.
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { effectiveKind, selectExecutors, type SwarmExecutorCandidate } from "../swarm-executor.service";
import type { ProjectAgentTeamDto, ProjectTeamMember } from "@/types/project-agent-team";
import type { AgentTeamRole } from "@/lib/agent-team-roles";

const A = "a0000000-0000-4000-8000-000000000000";
const LEO = "b0000000-0000-4000-8000-000000000000";
const TOM = "c0000000-0000-4000-8000-000000000000";
const PAM = "d0000000-0000-4000-8000-000000000000";
const WES = "e0000000-0000-4000-8000-000000000000";

function member(agentUuid: string, eligible = true): ProjectTeamMember {
  return { agentUuid, agentName: agentUuid.slice(0, 3), eligible, missingPermissions: [], hasProjectAccess: true, online: true, activeCount: 0 };
}

function team(roles: Partial<Record<AgentTeamRole, ProjectTeamMember[]>>): ProjectAgentTeamDto {
  return {
    projectUuid: "p", templateUuid: null, templateName: "T", frozen: true, revision: 1, overrides: {}, myRoles: [], handoffWarning: null,
    roles: { product: [], development: [], review: [], lead: [], worker: [], ...roles },
  };
}

function candidate(agentUuid: string, overrides: Partial<SwarmExecutorCandidate> = {}): SwarmExecutorCandidate {
  return {
    agentUuid, name: agentUuid.slice(0, 3), isMainAgent: agentUuid === A, teamRoles: [], eligible: true, readPermissions: true, online: true,
    swarmCapable: true, writableCapable: true, load: 0, inDefaultPool: false, ...overrides,
  };
}

function run(options: {
  mode?: "readonly" | "writable";
  pool?: string[];
  teamState?: "none" | "active" | "paused";
  team?: ProjectAgentTeamDto | null;
  candidates: SwarmExecutorCandidate[];
  workers: Array<{ executorAgentUuid?: string | null; kind?: "research" | "development" | "review" | null }>;
}) {
  const candidates = new Map(options.candidates.map((entry) => [entry.agentUuid, entry]));
  return selectExecutors({
    mainAgentUuid: A,
    mode: options.mode ?? "readonly",
    pool: options.pool ?? options.candidates.map((entry) => entry.agentUuid),
    teamState: options.teamState ?? "active",
    team: options.team === undefined ? team({}) : options.team,
    candidates,
    load: new Map(options.candidates.map((entry) => [entry.agentUuid, entry.load])),
    workers: options.workers,
  });
}

describe("selectExecutors", () => {
  it("defaults an unset kind to development for writable and research for readonly runs", () => {
    expect(effectiveKind(undefined, "writable")).toBe("development");
    expect(effectiveKind(null, "readonly")).toBe("research");
    expect(effectiveKind("review", "writable")).toBe("review");
  });

  it("maps research → product, development → development, review → review (lead is never used)", () => {
    const roles = team({ product: [member(PAM)], development: [member(LEO)], review: [member(TOM)], lead: [member(WES)] });
    const picks = run({
      team: roles,
      candidates: [candidate(A), candidate(PAM), candidate(LEO), candidate(TOM), candidate(WES)],
      workers: [{ kind: "research" }, { kind: "development" }, { kind: "review" }],
    });
    expect(picks.map((pick) => [pick!.executorAgentUuid, pick!.executorSource, pick!.effectiveKind, pick!.recommendReason])).toEqual([
      [PAM, "recommended", "research", "role_minimum_load"],
      [LEO, "recommended", "development", "role_minimum_load"],
      [TOM, "recommended", "review", "role_minimum_load"],
    ]);
  });

  it("in-plan load accounting: Leo (0) then a tie with Tom (1) goes to the main agent", () => {
    const picks = run({
      mode: "writable",
      team: team({ development: [member(LEO), member(TOM)] }),
      candidates: [candidate(A), candidate(LEO, { load: 0 }), candidate(TOM, { load: 1 })],
      workers: [{}, {}],
    });
    expect(picks[0]).toMatchObject({ executorAgentUuid: LEO, executorSource: "recommended", recommendReason: "role_minimum_load" });
    expect(picks[1]).toMatchObject({ executorAgentUuid: A, executorSource: "default", recommendReason: "tie_main_agent" });
  });

  it("worker-role members join every role pool", () => {
    const roles = team({ worker: [member(WES)] });
    for (const kind of ["research", "development", "review"] as const) {
      const [pick] = run({ team: roles, candidates: [candidate(A, { load: 3 }), candidate(WES)], workers: [{ kind }] });
      expect(pick).toMatchObject({ executorAgentUuid: WES, executorSource: "recommended", recommendReason: "role_minimum_load" });
    }
  });

  it("filters pool ∩ role pool ∩ eligible ∩ online ∩ capable", () => {
    const roles = team({ development: [member(LEO), member(TOM), member(PAM, false), member(WES)] });
    // LEO offline, TOM not in the pool, PAM role-ineligible, WES executor-ineligible → fallback pool.
    const [pick] = run({
      team: roles,
      pool: [A, LEO, PAM, WES],
      candidates: [candidate(A, { load: 5 }), candidate(LEO, { online: false }), candidate(TOM), candidate(PAM, { load: 1 }), candidate(WES, { eligible: false })],
      workers: [{ kind: "development" }],
    });
    // Fallback: online, capable, eligible pool members = A (5) and PAM (1), but PAM is listed
    // only in a role it is ineligible for, so the fallback never auto-selects it → A.
    expect(pick).toMatchObject({ executorAgentUuid: A, executorSource: "default", recommendReason: "main_agent_minimum_load" });
  });

  it("the fallback auto-selects only role-eligible Team members, or non-members with the five :read bits", () => {
    const roles = team({ development: [member(LEO, false)], review: [member(LEO)], worker: [member(TOM, false)] });
    const candidates = [
      candidate(A, { load: 5 }),
      candidate(LEO, { load: 2 }), // ineligible in development but eligible in review → selectable
      candidate(TOM, { load: 0 }), // worker-only and ineligible there → never auto-selected
      candidate(PAM, { load: 0, readPermissions: false }), // outside the Team, lacks a :read bit
      candidate(WES, { load: 1 }), // outside the Team with the :read bits
    ];
    const [first, second] = run({ team: roles, candidates, workers: [{ kind: "research" }, { kind: "research" }] });
    expect(first).toMatchObject({ executorAgentUuid: WES, recommendReason: "pool_fallback_minimum_load" });
    // WES now 2 = LEO 2 → tie → main agent.
    expect(second).toMatchObject({ executorAgentUuid: A, recommendReason: "tie_main_agent" });
  });

  it("requires a writable-capable connection for writable runs and swarm capability for readonly runs", () => {
    const roles = team({ development: [member(LEO)] });
    const candidates = [candidate(A, { load: 2 }), candidate(LEO, { writableCapable: false })];
    expect(run({ mode: "writable", team: roles, candidates, workers: [{}] })[0])
      .toMatchObject({ executorAgentUuid: A, recommendReason: "main_agent_minimum_load", executorSource: "default" });
    expect(run({ mode: "readonly", team: roles, candidates, workers: [{ kind: "development" }] })[0])
      .toMatchObject({ executorAgentUuid: LEO, recommendReason: "role_minimum_load" });
    expect(run({ mode: "readonly", team: roles, candidates: [candidate(A, { swarmCapable: false }), candidate(LEO, { swarmCapable: false })], workers: [{}] })[0])
      .toMatchObject({ executorAgentUuid: A, executorSource: "default", recommendReason: "no_candidate" });
  });

  it("a fallback tie goes to the main agent", () => {
    const [pick] = run({ team: team({}), candidates: [candidate(A), candidate(LEO)], workers: [{}] });
    expect(pick).toMatchObject({ executorAgentUuid: A, executorSource: "default", recommendReason: "tie_main_agent" });
  });

  it("no Team or a paused Team assigns the main agent", () => {
    const candidates = [candidate(A, { load: 9 }), candidate(LEO)];
    const roles = team({ development: [member(LEO)] });
    expect(run({ teamState: "none", team: null, candidates, workers: [{}, {}] }).map((pick) => [pick!.executorAgentUuid, pick!.executorSource, pick!.recommendReason]))
      .toEqual([[A, "default", "no_team"], [A, "default", "no_team"]]);
    expect(run({ teamState: "paused", team: roles, candidates, workers: [{ kind: "development" }] })[0])
      .toMatchObject({ executorAgentUuid: A, executorSource: "default", recommendReason: "team_paused" });
  });

  it("leaves plan-assigned workers alone and counts them toward their executor's load", () => {
    const roles = team({ development: [member(LEO), member(TOM)] });
    const picks = run({
      mode: "writable", team: roles,
      candidates: [candidate(A), candidate(LEO), candidate(TOM, { load: 0 })],
      workers: [{ executorAgentUuid: LEO }, {}],
    });
    expect(picks[0]).toBeNull();
    expect(picks[1]).toMatchObject({ executorAgentUuid: TOM, recommendReason: "role_minimum_load" });
  });

  it("always considers the main agent part of the pool", () => {
    const [pick] = run({
      team: team({ product: [member(A)] }), pool: [LEO],
      candidates: [candidate(A), candidate(LEO, { load: 4 })], workers: [{}],
    });
    expect(pick).toMatchObject({ executorAgentUuid: A, executorSource: "default", recommendReason: "main_agent_minimum_load" });
  });
});
