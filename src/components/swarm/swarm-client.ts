// src/components/swarm/swarm-client.ts
// Browser-side calls to the swarm REST surface (add-swarm-run-single-agent §3.5 / §4).
// Every helper resolves to `{ ok: true, data }` or `{ ok: false, code, message, status }`
// and never throws, so callers can show the server's reason (stale_plan_version,
// target_not_actionable, …) verbatim.

import type { useTranslations } from "next-intl";
import { authFetch } from "@/lib/auth-client";
import type {
  SwarmPlanInput,
  SwarmRunDetailDTO,
  SwarmRunEventDTO,
  SwarmRunListItemDTO,
  SwarmMode,
  SwarmTargetType,
} from "@/services/swarm-run.types";
import type { SwarmExecutorListDTO } from "@/services/swarm-executor.service";
import type { RevokedMergeAccessDTO, RevokedMergeConfirmationDTO } from "@/services/swarm-revoked-merge.service";
import type { IdeaTeamContextDto } from "@/types/idea-team";

export type SwarmIneligibleReason =
  | "not_found" | "forbidden" | "no_agent_owner" | "no_root_idea" | "not_main_agent" | "target_not_actionable";

export interface SwarmEligibility {
  eligible: boolean;
  reason: SwarmIneligibleReason | null;
  mainAgentUuid: string | null;
  capableDaemon: boolean;
  /** False when the only capable daemon runs in chorus mode: writable runs are refused (`writable_requires_yolo`). */
  writableAvailable: boolean;
  connection: { uuid: string; host: string; cwd: string | null; clientType: string; readonlyOnly: boolean } | null;
}

/**
 * The translated text of a failed swarm call: `<ns>serverError.<code>` when the code is
 * known, else the translated generic message. Never the server's (English) message.
 * `ns` is the key prefix of `t` ("" for `useTranslations("swarm")`, "swarm." for the root).
 */
export function swarmErrorText(
  t: ReturnType<typeof useTranslations>,
  code: string | null | undefined,
  ns: "" | "swarm." = "",
): string {
  const key = `${ns}serverError.${code}`;
  return code && t.has(key) ? t(key) : t(`${ns}serverError.generic`);
}

export type SwarmResult<T> =
  | { ok: true; data: T }
  | { ok: false; code: string; message: string; status: number; details?: unknown };

export function poolLimit(error: Extract<SwarmResult<unknown>, { ok: false }>): number | null {
  if (error.code !== "invalid_plan") return null;
  const details = error.details;
  if (details && typeof details === "object" && "max" in details && "size" in details && typeof details.max === "number" && typeof details.size === "number" && details.size > details.max) return details.max;
  const match = /at most (\d+) candidate agents/i.exec(error.message);
  return match ? Number(match[1]) : null;
}

async function call<T>(url: string, init?: RequestInit): Promise<SwarmResult<T>> {
  try {
    const res = await authFetch(url, init);
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    const envelope = body as { success?: boolean; data?: T; error?: { code?: string; message?: string; details?: unknown } | string } | null;
    if (res.ok && envelope?.success) return { ok: true, data: envelope.data as T };
    const error = envelope?.error;
    const code = typeof error === "object" && error?.code ? error.code : `http_${res.status}`;
    const message = typeof error === "object" ? error?.message ?? code : typeof error === "string" ? error : code;
    return { ok: false, code, message, status: res.status, details: typeof error === "object" ? error?.details : undefined };
  } catch (error) {
    return { ok: false, code: "network", message: error instanceof Error ? error.message : "network", status: 0 };
  }
}

/** Idempotency key for a start / confirm — kept for one dialog lifetime. */
export function newIdempotencyKey(): string {
  const c = typeof globalThis !== "undefined" ? globalThis.crypto : undefined;
  if (c?.randomUUID) return c.randomUUID();
  // Non-secure contexts (plain-HTTP LAN) have no randomUUID.
  const bytes = new Uint8Array(16);
  if (c?.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const json = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

export function fetchSwarmEligibility(targetType: SwarmTargetType, targetUuid: string) {
  const qs = new URLSearchParams({ targetType, targetUuid });
  return call<SwarmEligibility>(`/api/swarm-runs/eligibility?${qs.toString()}`);
}

export function fetchIdeaSwarmRuns(ideaUuid: string) {
  return call<SwarmRunListItemDTO[]>(`/api/swarm-runs?ideaUuid=${encodeURIComponent(ideaUuid)}`);
}

export function fetchSwarmRun(runUuid: string) {
  return call<SwarmRunDetailDTO>(`/api/swarm-runs/${encodeURIComponent(runUuid)}`);
}

export function fetchSwarmEvents(runUuid: string, afterSeq: number, limit = 200) {
  return call<{ events: SwarmRunEventDTO[]; lastSeq: number }>(
    `/api/swarm-runs/${encodeURIComponent(runUuid)}/events?afterSeq=${afterSeq}&limit=${limit}`,
  );
}

export function startSwarmRun(input: {
  targetType: SwarmTargetType;
  targetUuid: string;
  plan: SwarmPlanInput;
  idempotencyKey: string;
}) {
  return call<SwarmRunDetailDTO>("/api/swarm-runs", json(input));
}

/** A goal request: the main agent plans and launches it (simplify-swarm-goal-entry). */
export function requestSwarmRun(input: {
  targetType: SwarmTargetType;
  targetUuid: string;
  request: { goal: string; budgetTier: string; candidateAgentUuids?: string[] };
  idempotencyKey: string;
}) {
  return call<SwarmRunDetailDTO>("/api/swarm-runs", json(input));
}

/**
 * The main agent's same-owner agents for the request form's Agents multi-select
 * (add-swarm-cross-agent-delegation §9). Owner only: anyone else gets `forbidden`.
 */
export function fetchSwarmExecutors(targetType: SwarmTargetType, targetUuid: string, mode: SwarmMode) {
  const qs = new URLSearchParams({ targetType, targetUuid, mode });
  return call<SwarmExecutorListDTO>(`/api/swarm-runs/executors?${qs.toString()}`);
}

/** Whether the viewer may allow a revoked branch merge, and each retained branch's verified / allowed state. */
export function fetchRevokedMergeAccess(runUuid: string) {
  return call<RevokedMergeAccessDTO>(`/api/swarm-runs/${encodeURIComponent(runUuid)}/revoked-merge`);
}

/** The owner allows the main agent to merge a revoked executor's retained branch at the verified `sha` they saw. */
export function confirmRevokedMerge(runUuid: string, workerUuid: string, sha?: string | null) {
  return call<RevokedMergeConfirmationDTO>(`/api/swarm-runs/${encodeURIComponent(runUuid)}/revoked-merge`,
    json({ workerUuid, ...(sha ? { sha } : {}) }));
}

/** An Idea's Team state; `routing` (the private roster) only for the Team owner. */
export function fetchIdeaTeamContext(ideaUuid: string) {
  return call<IdeaTeamContextDto>(`/api/ideas/${encodeURIComponent(ideaUuid)}/team-context`);
}

export function confirmSwarmRun(runUuid: string, planVersion: number, idempotencyKey: string) {
  return call<SwarmRunDetailDTO>(`/api/swarm-runs/${encodeURIComponent(runUuid)}/confirm`, json({ planVersion, idempotencyKey }));
}

/**
 * Cancel one worker, or the whole run. `expect` makes a whole-run cancel conditional on the
 * status (and plan version) the user saw: a run another editor confirmed meanwhile answers
 * `stale_plan_version` instead of being stopped.
 */
export function cancelSwarmRun(runUuid: string, workerUuid?: string, expect?: { status: string; planVersion?: number }) {
  return call<SwarmRunDetailDTO>(
    `/api/swarm-runs/${encodeURIComponent(runUuid)}/cancel`,
    json(workerUuid ? { workerUuid } : expect ? { expectedStatus: expect.status, ...(expect.planVersion !== undefined ? { expectedPlanVersion: expect.planVersion } : {}) } : {}),
  );
}

/**
 * "Cancel plan": cancel the run only while it is still `pending_confirmation` at the plan
 * version shown. Once another editor confirmed it (or saved a newer version) the server
 * answers `stale_plan_version` and the running run is left alone.
 */
export function cancelSwarmPlan(runUuid: string, planVersion: number) {
  return call<SwarmRunDetailDTO>(
    `/api/swarm-runs/${encodeURIComponent(runUuid)}/cancel`,
    json({ expectedStatus: "pending_confirmation", expectedPlanVersion: planVersion }),
  );
}

/**
 * Whether the replayed events reach the run's `lastEventSeq`. The re-confirm prompt is derived
 * from the event log, so a plan must not be confirmed from a failed or lagging replay.
 */
export function swarmEventsCaughtUp(
  run: { lastEventSeq?: number | null },
  events: ReadonlyArray<{ seq: number }>,
  loaded: boolean,
): boolean {
  if (!loaded) return false;
  let last = 0;
  for (const event of events) if (event.seq > last) last = event.seq;
  return last >= (run.lastEventSeq ?? 0);
}

/**
 * The outcome of a replay. A page failing AFTER earlier pages succeeded is still a failure
 * (`ok: false`): the history is incomplete, so nothing that needs the whole log (confirm's
 * re-confirm prompt, the result's finalize record) may treat it as caught up. `partial`
 * carries the events read before the failure so a view can keep showing that prefix.
 */
export type SwarmReplayResult =
  | { ok: true; data: SwarmRunEventDTO[] }
  | (Extract<SwarmResult<never>, { ok: false }> & { partial: SwarmRunEventDTO[] });

/**
 * Replay every event after `afterSeq`, paging until the server returns a short page.
 * The event log is the source of truth; SSE only says "something changed".
 */
export async function replaySwarmEvents(
  runUuid: string,
  afterSeq: number,
  pageSize = 200,
): Promise<SwarmReplayResult> {
  const all: SwarmRunEventDTO[] = [];
  let cursor = afterSeq;
  for (let page = 0; page < 50; page++) {
    const result = await fetchSwarmEvents(runUuid, cursor, pageSize);
    if (!result.ok) return { ...result, partial: all };
    all.push(...result.data.events);
    if (result.data.events.length < pageSize) break;
    cursor = result.data.lastSeq;
  }
  return { ok: true, data: all };
}

/** Merge new events into a seq-ordered, seq-deduplicated list. */
export function mergeEvents(current: SwarmRunEventDTO[], incoming: SwarmRunEventDTO[]): SwarmRunEventDTO[] {
  if (incoming.length === 0) return current;
  const bySeq = new Map<number, SwarmRunEventDTO>();
  for (const event of current) bySeq.set(event.seq, event);
  for (const event of incoming) bySeq.set(event.seq, event);
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}
