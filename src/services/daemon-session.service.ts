// src/services/daemon-session.service.ts
// Daemon Session Service — the DURABLE conversation layer for a daemon's Claude
// session (子1 — daemon-session-conversation). Where `daemon-execution.service`
// models the *live* running/queued snapshot a connection reports (rows flip to
// `ended` when absent from the next snapshot), THIS module models a persistent
// conversation that OUTLIVES that: a `DaemonSession` keyed `(agentUuid, sessionId)`
// holds an ordered list of `DaemonSessionTurn` rows, one per wake — autonomous
// (task_assigned / mentioned / elaboration / resume) or human (human_instruction).
// Identity and history survive the holding connection going offline and the daemon
// restarting; a session is NEVER deleted merely because its connection dropped.
//
// This is the SINGLE chokepoint for two mutations — turn creation and turn status
// transitions — so it OWNS publishing the live-update SSE triggers (see "SSE
// contract" below). The route layer and the notification chokepoint call into here;
// no turn/session business logic lives in routes (service-layer convention).
//
// It reuses, never re-models:
//   - `lineage.service.resolveDirectIdeaUuid` (re-exported below) for a session's
//     idea anchor — the shallow, no-ancestry-climb direct-idea primitive, and
//   - the connection registry's exported `STALE_THRESHOLD_MS` for the single
//     offline/staleness verdict used by `assertContinuable` (no second constant).
//
// Continuation is PINNED to the session's `originConnectionUuid`: a turn is only
// ever continued on the cwd/machine that holds the on-disk `claude --resume`
// transcript. An offline origin makes the session read-only (history still
// visible); it is NEVER re-routed to another connection of the same agent, because
// a resume against a different working directory would `No conversation found`.

import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { normalizeWakeError, type WakeError } from "@/lib/daemon-wake-error";
import { parseWakeContext, type WakeContext } from "@/services/daemon-wake-context";
import { recheckResearchTurn, getResearchEligibility, lockResearchProject } from "@/services/research-eligibility.service";
import { canActorAccessProject, resolveEntityProjectUuid } from "@/services/project-access.service";

import {
  isOperationTrigger, isResearchTurn, NON_RESEARCH_TURN, NON_OPERATION_TURN,
  validateOperationPayload, type OperationPayload,
} from "@/services/daemon-operation";
export { isOperationTrigger, type OperationPayload } from "@/services/daemon-operation";
// Includes the application's Prisma extensions, unlike the generated bare client.
type SessionTransactionClient = Omit<typeof prisma, "$connect" | "$disconnect" | "$on" | "$transaction" | "$extends">;
// Only the exact, origin-fenced wake reporter may bypass the pending-turn FSM.
const OPERATION_LAUNCH_ABORT = Symbol("operationLaunchAbort");
import { eventBus } from "@/lib/event-bus";
import { parseSessionAnchor } from "@/lib/session-anchor";
import {
  SWARM_WORKER_TRIGGER, redactSwarmTurnPayload, validateSwarmTurnPayload, type SwarmTurnPayload,
} from "@/services/swarm-turn-payload";
import { dispatchControl } from "@/services/daemon-control.service";
import {
  CLI_SESSION_TRIGGER, DAEMON_OWNED_TURN, hasExpiredCliLease, isCliLeased, isDaemonOwnedTurn,
  notCliLeasedWhere, toCliSessionView, type CliLeaseFields, type CliSessionView,
} from "@/services/daemon-cli-lease";
export {
  CLI_SESSION_TRIGGER, CLI_LEASE_TTL_SEC, CLI_HEARTBEAT_INTERVAL_SEC, isCliLeased, isDaemonOwnedTurn,
  type CliSessionView,
} from "@/services/daemon-cli-lease";

// Re-export the canonical DIRECT-idea primitive so the notification chokepoint and the
// waker-session anchor resolve a session's idea anchor from ONE source (no ancestry climb).
export { resolveDirectIdeaUuid } from "@/services/lineage.service";
// The single offline/staleness verdict lives in the connection registry. Import it
// here (rather than restate the number) so producer (the SSE heartbeat that bumps
// lastSeenAt) and this consumer can never drift — exactly as the execution service
// re-exports it.
import { STALE_THRESHOLD_MS } from "@/services/daemon-connection.service";

// Re-export so callers that need the offline threshold can import it from the
// session service without reaching for a second constant — there is exactly one
// staleness threshold in the system and it lives in the connection registry.
export { STALE_THRESHOLD_MS };

// ===== Constants =====

// The wake kinds a turn can represent. Every wake — autonomous or human — is one
// turn, distinguished only by `trigger`. A non-conforming value is rejected at the
// route/chokepoint zod boundary, so the service can assume validity.
export const TURN_TRIGGERS = [
  "task_assigned",
  "mentioned",
  "elaboration",
  "elaboration_verified",
  "start_development",
  "yolo_requested",
  "resume",
  "human_instruction",
  "idea_creation_requested",
  "research_requested",
  // add-swarm-run-single-agent: ONE completion wake per SwarmRun, delivered to the
  // main agent in the run's resolved anchor (task:<uuid> | <ideaUuid>).
  "swarm_run_completed",
  // simplify-swarm-goal-entry: ONE goal-request wake per requested SwarmRun, delivered to
  // the main agent in the run's resolved anchor to plan + launch (or decline) it.
  "swarm_requested",
  // add-swarm-run-single-agent §3.2: one swarm worker attempt in its own top-level
  // session `swarm:<workerUuid>:<attempt>`; carries `operationPayload.swarm`.
  "swarm_worker",
] as const;
export type TurnTrigger = (typeof TURN_TRIGGERS)[number];

// A turn's lifecycle states. A turn advances `pending → running`, then terminates as
// either `ended` (the subprocess completed) or `interrupted` (the wake was stopped —
// by a user, a crash, a daemon shutdown, or server-side offline reconcile); this
// service enforces that ordering (no skips, no backward transitions) in `advanceTurn`.
// Both `ended` and `interrupted` are terminal. Unlike DaemonExecution's sticky
// `interrupted` (a live, resumable fact), a turn's `interrupted` is durable
// conversation history — never resumed, never auto-retried.
export const TURN_STATUSES = ["pending", "running", "ended", "interrupted"] as const;
export type TurnStatus = (typeof TURN_STATUSES)[number];

// Ephemeral company-stream activity. A running turn is the activity token; no
// parallel persistence model is needed because reconnect bootstrap reads the
// authoritative running turns back from DaemonSessionTurn.
interface SessionActivityEventBase {
  type: "session_started" | "session_ended";
  companyUuid: string;
  sessionUuid: string;
  activityUuid: string;
  directIdeaUuid: string | null;
  agentUuid: string;
  // Null for a CLI-registered session not yet bound to a daemon connection (D5).
  originConnectionUuid: string | null;
}

/** Subscriber-facing activity projection. Authorization is relative to the caller. */
export interface SessionActivityEvent extends SessionActivityEventBase {
  canOpen: boolean;
}

/**
 * Process-local activity shape. Ownership is used only at the SSE boundary to
 * derive `canOpen` and is never serialized to subscribers.
 */
export interface PublishedSessionActivityEvent extends SessionActivityEventBase {
  agentOwnerUuid: string | null;
}

export const SESSION_ACTIVITY_EVENT_NAME = "session_activity";

export function publishSessionActivityEvent(
  event: PublishedSessionActivityEvent,
): void {
  eventBus.emit(SESSION_ACTIVITY_EVENT_NAME, event);
}

// A SERVER-ONLY terminal turn status (daemon-wake-coalescing). Assigned when a pending
// turn is COALESCED AWAY — an earlier same-session wake drained it into one batch, so it
// will never run on its own. Deliberately NOT a member of TURN_STATUSES (the daemon-
// reportable lifecycle enum the turn-advance route validates against): the daemon never
// reports `merged`; the server assigns it directly on the running-transition (see
// `advanceTurnForWake`). Terminal like `ended`/`interrupted`, and crucially NOT `pending`,
// so `getPendingTurnsForConnection` (which filters `status = "pending"`) never re-dispatches
// a coalesced-away turn as a duplicate wake on reconnect. `status` is a free String column,
// so this value needs NO Prisma migration and NO new DB enum; the conversation read
// (`toTurnView`) passes it through verbatim as a settled, non-error turn.
export const MERGED_TURN_STATUS = "merged" as const;

// Discriminator vocabulary for `status = interrupted`. `user`/`crash`/`shutdown` are
// daemon-reported outcomes; `offline` is reserved to SERVER-side reconcile of a turn
// whose origin connection went stale — the turn-advance route rejects a daemon
// claiming it (the daemon being alive to report contradicts the verdict).
export const TURN_INTERRUPT_REASONS = [
  "user",
  "crash",
  "shutdown",
  "offline",
  "invalid_path",
] as const;
export type TurnInterruptReason = (typeof TURN_INTERRUPT_REASONS)[number];
// The subset a daemon may self-report over `/api/daemon/turn-advance`.
export const DAEMON_REPORTABLE_INTERRUPT_REASONS = [
  "user",
  "crash",
  "shutdown",
  "invalid_path",
] as const;

// The two session lifecycle states. A session is `active` until explicitly ended;
// it stays readable (its turns/transcript) regardless of state — `ended` is history,
// never a delete.
export const SESSION_STATUSES = ["active", "ended"] as const;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

// The ONLY transcript message roles persisted. The daemon's stream-json carries
// tool-call / tool-result / thinking blocks too, but the ingest deliberately stores
// only `user`/`assistant` TEXT — bounding privacy exposure and keeping the stored
// transcript a clean human-readable conversation. A non-conforming role is dropped
// (filtered, not rejected — a tool block alongside text must not fail the whole
// upload) at the service boundary.
export const TRANSCRIPT_ROLES = ["user", "assistant"] as const;
export type TranscriptRole = (typeof TRANSCRIPT_ROLES)[number];

// The normalized per-turn token usage (daemon-token-usage) — the single shape carried
// end-to-end from the daemon's capture (cli/upload-hooks.mjs `TokenUsage`) through the
// wire and persisted verbatim in `DaemonSessionTurn.usage` (one JSON column). All token
// fields + `model` are nullable (a backend fills only what it can obtain); `source`
// identifies the producing backend and is always set. Tokens ONLY — no cost field this
// slice. This is the reuse target every later agent-backend integration normalizes toward.
export interface TokenUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheCreationTokens: number | null;
  cacheReadTokens: number | null;
  model: string | null;
  source: string;
}

// Rolling-window cap: the maximum number of transcript messages RETAINED per session
// (across all of its turns). When an append pushes the session's stored count over
// this, the OLDEST messages are trimmed back to the cap — in application code, NOT a
// data-mutating migration (the spec forbids backfill/DML in migrations). A named
// constant so the bound is single-sourced and adjustable without touching call sites.
export const MAX_TRANSCRIPT_MESSAGES_PER_SESSION = 200;

// Conversation-naming helpers live in the dependency-light `daemon-session-naming`
// leaf module (so the execution service can reuse them without dragging in the
// notification/mention import graph). Re-exported here for callers that already import
// from this service.
export {
  CONVERSATION_NAME_MAX,
  conversationNameFromInstruction,
  getFirstInstructionBySessionUuid,
} from "@/services/daemon-session-naming";

// ===== Types =====

/**
 * Read projection of a `DaemonSession` row. Timestamps are ISO-8601 strings so the
 * client renders elapsed/last-active without re-touching Date objects across the
 * wire — mirrors `daemon-execution.service`'s `ExecutionView` shape.
 */
export interface SessionView {
  uuid: string;
  agentUuid: string;
  sessionId: string;
  backendSessionId: string | null;
  directIdeaUuid: string | null;
  // Null while a CLI-registered session is not yet bound to a daemon connection (D5).
  originConnectionUuid: string | null;
  runtimeCwd?: string | null;
  // cli-agent-session-sync Module Contracts: `cli` is non-null for a session registered by
  // `chorus agents run` ({ leased: live lease right now, host, cwd } of the launch);
  // `originBound` = an origin daemon connection is bound; `continuable` = the stored flag
  // (false when the CLI could not establish the backend resume identity).
  cli: CliSessionView | null;
  originBound: boolean;
  continuable: boolean;
  status: string; // active | ended
  title: string | null;
  lastTurnAt: string; // ISO-8601
  // Running conversation token rollup (daemon-token-usage): the authoritative whole-session
  // totals across all reporting turns. The header badge renders the in+out sum on its face
  // and cache read/write in its tooltip — all four at the same whole-session scope, so the
  // tooltip never mismatches the face. The header renders these directly (no need to load
  // every turn).
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheCreationTokens: number;
  createdAt: string; // ISO-8601
  updatedAt: string; // ISO-8601
}

/**
 * Read projection of a `DaemonSessionTurn` row, ordered by `seq` for a session's
 * transcript view. Timestamps are ISO-8601 strings (null while unset).
 */
export interface TurnView {
  uuid: string;
  sessionUuid: string;
  backendSessionId: string | null;
  seq: number;
  trigger: string;
  promptText: string | null;
  // Raw persisted JSON: malformed versions must remain visible to protocol consumers.
  // Optional for pre-migration fixtures and older server responses.
  operationPayload?: unknown;
  status: string; // pending | running | ended | interrupted | merged (server-only, coalesced-away)
  interruptedReason: string | null; // user | crash | shutdown | offline; set iff interrupted
  // Transcript-relay failure annotation (fix #444 follow-up): non-null when the daemon KNEW
  // this turn's transcript upload finally failed (retry exhausted / non-2xx / network) even
  // though the wake exited — the reply was produced but never reached Chorus. Orthogonal to
  // `status`; lets the UI say "reply couldn't be uploaded (reason)" vs "no reply received".
  relayError: string | null;
  wakeError?: WakeError | null;
  // Per-turn token usage (daemon-token-usage): the whole normalized TokenUsage object, or
  // null when the turn reported none (pre-feature, silent, or unsupported backend). The UI
  // reads it whole (badge + tooltip); a malformed/legacy stored blob projects to null.
  usage: TokenUsage | null;
  executionUuid: string | null;
  startedAt: string | null; // ISO-8601
  endedAt: string | null; // ISO-8601
  createdAt: string; // ISO-8601
}

/**
 * Payload pushed on the per-session `transcript:{sessionUuid}` EventBus channel for
 * the "turn created" and "turn status changed" triggers (the transcript-append
 * trigger — a later task — reuses the SAME channel/payload shape). It carries the
 * `sessionUuid` so a subscriber can filter to the session it is viewing, a `trigger`
 * discriminator so the client knows which of the three SSE triggers fired, and the
 * affected `turn` so the client can patch exactly that row without a follow-up read.
 * The `companyUuid` is carried so the SSE route can enforce multi-tenancy before
 * forwarding (consistent with the change/presence/execution handlers, which drop
 * events from other companies).
 */
export interface TranscriptEvent {
  companyUuid: string;
  sessionUuid: string;
  // Which SSE trigger produced this event. `turn_created` and `turn_status_changed`
  // are owned by THIS service (the single chokepoint for those mutations);
  // `transcript_appended` is published by the transcript ingest endpoint (a later
  // task) on the same channel.
  trigger: "turn_created" | "turn_status_changed" | "transcript_appended";
  turn: TurnView;
  // The appended message tail. Carried ONLY on the `transcript_appended` trigger so a
  // viewer patches the affected turn's message list live without a follow-up read
  // (the round-trip the Tech Design's Risks section calls out). It REUSES the existing
  // `TranscriptMessageView` shape (`toTranscriptMessageView`) — no second message type.
  // For `turn_created` / `turn_status_changed` (no messages changed) it is an empty
  // array, so the field is always present and a consumer never branches on undefined.
  messages: TranscriptMessageView[];
}

// Subset of the DaemonSession row the mapper reads. Kept structural (not the Prisma
// generated type) so the mapper is trivially unit-testable with plain fixtures —
// mirrors the connection/execution services' row-interface pattern.
interface DaemonSessionRow {
  uuid: string;
  agentUuid: string;
  sessionId: string;
  backendSessionId: string | null;
  directIdeaUuid: string | null;
  originConnectionUuid: string | null;
  runtimeCwd: string | null;
  // CLI lease / binding columns (cli-agent-session-sync). Optional so plain test fixtures
  // predating the feature still map (absent = daemon session, no lease, continuable).
  cliLeaseHolder?: string | null;
  cliLeaseExpiresAt?: Date | null;
  cliHost?: string | null;
  cliCwd?: string | null;
  continuable?: boolean;
  status: string;
  title: string | null;
  lastTurnAt: Date;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCacheReadTokens: number;
  totalCacheCreationTokens: number;
  createdAt: Date;
  updatedAt: Date;
}

interface DaemonSessionTurnRow {
  uuid: string;
  sessionUuid: string;
  backendSessionId: string | null;
  seq: number;
  trigger: string;
  promptText: string | null;
  operationPayload?: unknown;
  status: string;
  interruptedReason: string | null;
  relayError: string | null;
  wakeError?: unknown;
  // Raw JSON column (daemon-token-usage) — coerced to a validated TokenUsage (or null) by
  // toTurnView. Typed `unknown` because the DB hands back an untrusted JSON value.
  usage: unknown;
  executionUuid: string | null;
  startedAt: Date | null;
  endedAt: Date | null;
  createdAt: Date;
}

/**
 * Defensive projection of the raw `usage` JSON column into a validated {@link TokenUsage},
 * or null. A malformed / legacy / non-conforming blob (or a JSON null) maps to null rather
 * than throwing — the daemon-token-usage module contract: the UI simply shows no badge. A
 * value counts as usage only when it is an object carrying a string `source` and every
 * present token field is a number (missing → null). Never throws.
 */
function toTokenUsageView(raw: unknown): TokenUsage | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.source !== "string" || !r.source) return null;
  const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
  return {
    inputTokens: num(r.inputTokens),
    outputTokens: num(r.outputTokens),
    cacheCreationTokens: num(r.cacheCreationTokens),
    cacheReadTokens: num(r.cacheReadTokens),
    model: typeof r.model === "string" ? r.model : null,
    source: r.source,
  };
}

// ===== Helpers =====

/** Atomic increments that add one turn's usage to its session's token totals. */
function sessionTokenIncrement(usage: TokenUsage | null | undefined) {
  return {
    totalInputTokens: { increment: usage?.inputTokens ?? 0 },
    totalOutputTokens: { increment: usage?.outputTokens ?? 0 },
    totalCacheReadTokens: { increment: usage?.cacheReadTokens ?? 0 },
    totalCacheCreationTokens: { increment: usage?.cacheCreationTokens ?? 0 },
  };
}

function executionSessionId(sessionId: string): string {
  const anchor = parseSessionAnchor(sessionId);
  return anchor.kind === "task" || anchor.kind === "review" || anchor.kind === "swarm" ? sessionId : "";
}

const CURRENT_BACKEND_INCLUDE = {
  turns: {
    where: { AND: [NON_OPERATION_TURN, { backendSessionId: { not: null } }] },
    orderBy: { seq: "desc" },
    take: 1,
    select: { backendSessionId: true },
  },
} satisfies Prisma.DaemonSessionInclude;

function toSessionView(row: DaemonSessionRow & { turns?: Array<{ backendSessionId: string | null }> }): SessionView {
  return {
    uuid: row.uuid,
    agentUuid: row.agentUuid,
    sessionId: row.sessionId,
    backendSessionId: row.turns?.[0]?.backendSessionId ?? row.backendSessionId,
    directIdeaUuid: row.directIdeaUuid,
    originConnectionUuid: row.originConnectionUuid ?? null,
    runtimeCwd: row.runtimeCwd ?? null,
    cli: toCliSessionView({
      cliLeaseHolder: row.cliLeaseHolder ?? null,
      cliLeaseExpiresAt: row.cliLeaseExpiresAt ?? null,
      cliHost: row.cliHost ?? null,
      cliCwd: row.cliCwd ?? null,
    }),
    originBound: row.originConnectionUuid != null,
    continuable: row.continuable ?? true,
    status: row.status,
    title: row.title,
    lastTurnAt: row.lastTurnAt.toISOString(),
    totalInputTokens: row.totalInputTokens,
    totalOutputTokens: row.totalOutputTokens,
    totalCacheReadTokens: row.totalCacheReadTokens,
    totalCacheCreationTokens: row.totalCacheCreationTokens,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function toTurnView(row: DaemonSessionTurnRow): TurnView {
  return {
    uuid: row.uuid,
    sessionUuid: row.sessionUuid,
    backendSessionId: row.backendSessionId ?? null,
    seq: row.seq,
    trigger: row.trigger,
    promptText: row.promptText,
    // Every turn view is a READ surface (session detail, transcripts, SSE, report replies):
    // a swarm attempt's raw chw_ token never leaves through it. The daemon receives the
    // payload only through its own pending-turns read.
    operationPayload: redactSwarmTurnPayload(row.operationPayload ?? null),
    status: row.status,
    interruptedReason: row.interruptedReason,
    relayError: row.relayError,
    wakeError: normalizeWakeError(row.wakeError),
    usage: toTokenUsageView(row.usage),
    executionUuid: row.executionUuid,
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    endedAt: row.endedAt ? row.endedAt.toISOString() : null,
    createdAt: row.createdAt.toISOString(),
  };
}

// Owner-scope (user / super_admin) vs self-scope (agent key) — identical to
// `daemon-execution.service.getVisibleExecutions` / `connectionVisibleToCaller`:
//  - an AGENT-KEY caller sees only its own sessions (`agentUuid === actorUuid`),
//  - a USER / super_admin caller sees only sessions of agents it owns
//    (`agent.ownerUuid === actorUuid`),
// every query additionally companyUuid-scoped by the caller. No new permission bit.
function ownerScope(auth: {
  type: string;
  actorUuid: string;
}): { agentUuid: string } | { agent: { ownerUuid: string } } {
  return auth.type === "agent"
    ? { agentUuid: auth.actorUuid }
    : { agent: { ownerUuid: auth.actorUuid } };
}

// ===== SSE event publish =====
//
// One channel per conversation: `transcript:{sessionUuid}`. The spec's "SSE contract
// — three triggers, one channel" routes ALL live updates for a session here. This
// service owns triggers (1) turn created and (2) turn status changed; the transcript
// ingest endpoint (a later task) publishes trigger (3) append on the SAME channel
// using the SAME `transcriptEventName` helper and `TranscriptEvent` payload shape.

/** EventBus channel name for a daemon session's transcript/turn live updates. */
export function transcriptEventName(sessionUuid: string): string {
  return `transcript:${sessionUuid}`;
}

/**
 * Publish a transcript/turn event on the `transcript:{sessionUuid}` channel. The
 * `eventBus.emit` override fans this out over the existing Redis channel for
 * multi-instance deployments — purely additive to the existing notification /
 * presence / execution / control events, touching none of them.
 *
 * This is the internal publish used by `createPendingTurn` (trigger `turn_created`)
 * and `advanceTurn` (trigger `turn_status_changed`). Unlike the execution service's
 * fire-and-forget teardown publish, these fire on the request/mutation path: an emit
 * is synchronous and does not touch the DB, so there is nothing to swallow — a
 * failure in the in-memory emit would be a programming error, not a transient teardown
 * race.
 *
 * Exported for the ONE caller that creates a turn row outside `createPendingTurn`:
 * the conversational-idea dispatch (daemon-instruction.service), whose turn is written
 * inside a `$transaction` (the chokepoint's read-then-write cannot run on an uncommitted
 * session) and must emit the same `turn_created` trigger after commit.
 */
export function publishTranscriptEvent(event: TranscriptEvent): void {
  eventBus.emit(transcriptEventName(event.sessionUuid), event);
}

async function publishResearchRetirement(companyUuid: string, turnUuid: string) {
  const latest = await prisma.daemonSessionTurn.findUnique({ where: { uuid: turnUuid } });
  if (latest?.status === "interrupted" && latest.interruptedReason === "research_stage_changed") {
    publishTranscriptEvent({
      companyUuid, sessionUuid: latest.sessionUuid, trigger: "turn_status_changed",
      turn: toTurnView(latest), messages: [],
    });
  }
  return latest;
}

// ===== Resolve / create session =====

/**
 * Resolve-or-create the `DaemonSession` for `(agentUuid, sessionId)`, the stable
 * conversation business key. `sessionId` is the `directIdeaUuid` for an idea-anchored
 * session or a server-generated uuid for an ad-hoc session; it is supplied by the
 * caller (the notification chokepoint), which is also where lineage is resolved.
 *
 * Upsert semantics on the `@@unique([agentUuid, sessionId])`:
 *  - CREATE stamps `originConnectionUuid` (the connection/cwd that owns the on-disk
 *    transcript) and `directIdeaUuid` (nullable) ONCE, at creation. Both are FIXED
 *    thereafter: a later wake on the same `(agent, session)` reuses the existing row
 *    and does NOT move the origin connection (continuation is cwd-bound) nor re-derive
 *    the direct idea.
 *  - UPDATE (the row already exists) re-affirms only `companyUuid` from the
 *    authenticated context (multi-tenancy: never trusted from the request body). It
 *    deliberately does NOT touch `originConnectionUuid` / `directIdeaUuid` — those are
 *    write-once. `lastTurnAt` is bumped by `createPendingTurn` (the turn write), not
 *    here, so a resolve without a turn does not falsely advance the conversation clock.
 *
 * `directIdeaUuid` may be passed pre-resolved by the caller; when omitted (or null) and
 * the session is being created, this still records null (ad-hoc). The companyUuid is
 * stamped on the row. A query failure propagates (a write that does NOT swallow — the
 * session must exist before a turn is appended to it).
 */
export async function resolveOrCreateSession(params: {
  companyUuid: string;
  agentUuid: string;
  sessionId: string;
  directIdeaUuid?: string | null;
  originConnectionUuid: string;
  runtimeCwd?: string | null;
  title?: string;
}, db: SessionTransactionClient = prisma): Promise<SessionView> {
  const row = await db.daemonSession.upsert({
    where: {
      agentUuid_sessionId: {
        agentUuid: params.agentUuid,
        sessionId: params.sessionId,
      },
    },
    create: {
      companyUuid: params.companyUuid,
      agentUuid: params.agentUuid,
      sessionId: params.sessionId,
      directIdeaUuid: params.directIdeaUuid ?? null,
      originConnectionUuid: params.originConnectionUuid,
      runtimeCwd: params.runtimeCwd ?? null,
      ...(params.title ? { title: params.title } : {}),
      status: "active",
    },
    update: {
      // Re-affirm companyUuid from the authenticated context. originConnectionUuid
      // and directIdeaUuid are write-once — intentionally NOT updated here.
      companyUuid: params.companyUuid,
      ...(params.runtimeCwd !== undefined ? { runtimeCwd: params.runtimeCwd } : {}),
    },
  });
  return toSessionView(row);
}

// ===== Turn lifecycle =====

/**
 * Create a `pending` turn on a session — the SINGLE turn-creation chokepoint. Called
 * by the notification chokepoint (every wake) and by the instruction send path.
 *
 *  - Assigns a MONOTONIC per-session `seq`: max(existing seq) + 1, starting at 1 for
 *    the first turn. Computed from the table so it survives restarts (the
 *    `@@unique([sessionUuid, seq])` is the integrity backstop).
 *  - Sets `status = "pending"`, records `trigger` and (for `human_instruction`) the
 *    free-text `promptText` (null for autonomous triggers — the canonical instruction
 *    text lives HERE, the notification only carries a denormalized copy).
 *  - Bumps the session's `lastTurnAt` so the conversation list orders by recency.
 *  - PUBLISHES the `turn_created` SSE trigger on `transcript:{sessionUuid}` so any
 *    caller emits without remembering to (a 子3 viewer sees the new turn appear live).
 *
 * The session is looked up to obtain its companyUuid (for the event) and to fail
 * clearly if the sessionUuid does not resolve — a turn cannot exist without its
 * session. A query/write failure propagates (no silent swallow): a lost turn would
 * lose a wake.
 */
export async function createPendingTurn(params: {
  sessionUuid: string;
  trigger: TurnTrigger;
  promptText?: string | null;
  operationPayload?: OperationPayload | SwarmTurnPayload;
  wakeContext?: WakeContext;
  wakeTargetConnectionUuid?: string;
  wakeRuntimeCwd?: string | null;
  executionUuid?: string | null;
}, db: SessionTransactionClient = prisma): Promise<TurnView> {
  // The session must exist and carries the companyUuid the SSE event needs. (The
  // caller — the notification chokepoint — has just resolved/created it.)
  const session = await db.daemonSession.findUnique({
    where: { uuid: params.sessionUuid },
    select: { uuid: true, companyUuid: true, directIdeaUuid: true, sessionId: true },
  });
  if (!session) {
    throw new Error(`DaemonSession ${params.sessionUuid} not found`);
  }

  if (isOperationTrigger(params.trigger)) {
    const idea = session.directIdeaUuid ? await db.idea.findFirst({
      where: { uuid: session.directIdeaUuid, companyUuid: session.companyUuid },
      select: { projectUuid: true },
    }) : null;
    validateOperationPayload(params.trigger, params.operationPayload, {
      directIdeaUuid: session.directIdeaUuid, projectUuid: idea?.projectUuid ?? null,
    });
  } else if (params.trigger === SWARM_WORKER_TRIGGER) {
    validateSwarmTurnPayload(params.operationPayload, { sessionId: session.sessionId, directIdeaUuid: session.directIdeaUuid });
  } else if (params.operationPayload != null) {
    throw new Error("Only dedicated turns may carry an operation payload");
  }

  // Monotonic per-session seq = max(existing) + 1; 1 for the first turn. Ordering by
  // seq desc + take 1 reads the current max cheaply off the (sessionUuid, seq) unique.
  //
  // The read-then-write is NOT atomic, so two concurrent creates for the SAME session
  // (e.g. a task-assign and an @mention notification landing together, from separate
  // request handlers) can both read the same max and try the same seq. The
  // `@@unique([sessionUuid, seq])` rejects the loser with P2002 — we retry (re-reading
  // the max) instead of letting that turn be silently dropped. Bounded retries keep a
  // genuinely persistent failure from looping. Same session serializes its own wakes in
  // the daemon WakeQueue, so contention here is rare and resolves in one extra attempt.
  let row: Awaited<ReturnType<typeof prisma.daemonSessionTurn.create>> | null = null;
  const MAX_SEQ_ATTEMPTS = 5;
  for (let attempt = 0; attempt < MAX_SEQ_ATTEMPTS; attempt++) {
    const last = await db.daemonSessionTurn.findFirst({
      where: { sessionUuid: params.sessionUuid },
      orderBy: { seq: "desc" },
      select: { seq: true },
    });
    const seq = (last?.seq ?? 0) + 1;
    try {
      const data = {
        sessionUuid: params.sessionUuid,
        seq,
        trigger: params.trigger,
        promptText: params.promptText ?? null,
        ...(params.operationPayload ? { operationPayload: params.operationPayload } : {}),
        ...(params.wakeContext ? { wakeContext: params.wakeContext, wakeNotificationUuid: params.wakeContext.notificationUuid } : {}),
        ...(params.wakeTargetConnectionUuid ? { wakeTargetConnectionUuid: params.wakeTargetConnectionUuid, wakeRuntimeCwd: params.wakeRuntimeCwd ?? null } : {}),
        status: "pending" as const,
        executionUuid: params.executionUuid ?? null,
      };
      if (params.wakeContext) {
        const inserted = await db.daemonSessionTurn.createManyAndReturn({ data: [data], skipDuplicates: true });
        row = inserted[0];
        if (!row) {
          const existing = await db.daemonSessionTurn.findUnique({ where: { wakeNotificationUuid: params.wakeContext.notificationUuid } });
          if (existing) return toTurnView(existing);
          continue;
        }
      } else {
        row = await db.daemonSessionTurn.create({ data });
      }
      break;
    } catch (e) {
      // P2002 = unique-constraint violation on (sessionUuid, seq): another create won
      // the race for this seq. Re-read the max and retry. Any other error propagates.
      const isSeqConflict =
        typeof e === "object" &&
        e !== null &&
        "code" in e &&
        (e as { code: string }).code === "P2002";
      // PostgreSQL aborts an interactive transaction after P2002. Only the
      // global/autocommit path can retry this statement; a transaction caller
      // must retry its WHOLE transaction after rollback.
      if (isSeqConflict && db === prisma && attempt < MAX_SEQ_ATTEMPTS - 1) continue;
      throw e;
    }
  }
  if (!row) {
    // Exhausted retries — surface visibly (no silent drop), the caller's bridge logs it.
    throw new Error(
      `createPendingTurn: could not allocate a unique seq for session ${params.sessionUuid} after ${MAX_SEQ_ATTEMPTS} attempts`,
    );
  }

  // Bump the conversation clock so the session list orders by most-recent turn.
  await db.daemonSession.update({
    where: { uuid: params.sessionUuid },
    data: { lastTurnAt: new Date() },
  });

  const view = toTurnView(row);
  // Trigger (1): turn created. Owned here because this IS the single turn-creation
  // chokepoint — emit happens for every caller.
  if (db === prisma) publishTranscriptEvent({
    companyUuid: session.companyUuid,
    sessionUuid: params.sessionUuid,
    trigger: "turn_created",
    turn: view,
    // No messages changed on a turn-create — keep the field present (always-array
    // contract) so consumers never branch on undefined.
    messages: [],
  });
  return view;
}

/**
 * Idempotency guard for `human_instruction` turns (fix #444 — duplicate empty turns
 * 2/3/4). Find an existing UNCONSUMED (`status = "pending"`) `human_instruction` turn on
 * this session whose `promptText` EXACTLY matches `promptText`, and return its view — so a
 * user who re-sends the identical instruction while the first is still queued does not mint
 * a second turn. Returns null when there is no such turn (a different text, or the prior
 * identical turn has already advanced to `running`/terminal, still creates a new turn).
 *
 * Scope is deliberately tight — same session + `pending` + `human_instruction` + exact text
 * — so autonomous triggers and legitimate re-sends after a turn has started are unaffected.
 * Returns the OLDEST match (`seq asc`) for determinism. A query failure propagates to the
 * caller, which runs inside the notification chokepoint's failure-isolation try/catch.
 */
export async function findReusablePendingInstructionTurn(
  sessionUuid: string,
  promptText: string,
): Promise<TurnView | null> {
  const row = await prisma.daemonSessionTurn.findFirst({
    where: {
      sessionUuid,
      status: "pending",
      trigger: "human_instruction",
      promptText,
    },
    orderBy: { seq: "asc" },
  });
  return row ? toTurnView(row) : null;
}

/** Outcome of an attempted turn status transition, so the route maps a precise code. */
export type AdvanceTurnResult =
  | { ok: true; turn: TurnView }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "backend_session_conflict" }
  | { ok: false; reason: "invalid_transition"; from: string; to: string };

// The legal forward edges for each status. Enforces strict
// pending → running → ended | interrupted with no skips and no backward moves — in
// particular `pending → interrupted` is illegal: a pending turn never started, is
// recoverable via reconnect backfill, and must stay pending. A status with no
// outgoing edges (`ended`, `interrupted`) is terminal — a late daemon report against
// an already-reconciled turn (or vice versa) loses the race here as a harmless
// invalid_transition. Re-applying the SAME status is also rejected (an idempotent
// no-op would otherwise hide a double-report bug and re-emit SSE).
const NEXT_TURN_STATUS: Record<TurnStatus, readonly TurnStatus[]> = {
  pending: ["running"],
  running: ["ended", "interrupted"],
  ended: [],
  interrupted: [],
};

/**
 * Advance a turn through its lifecycle — the SINGLE turn-status chokepoint. Enforces
 * strict `pending → running → ended | interrupted`: only a legal forward edge from
 * the turn's current status is allowed; a skip (`pending → ended`,
 * `pending → interrupted`), a backward move (`running → pending`), a transition out
 * of a terminal status (`ended`/`interrupted`), or re-applying the same status is
 * rejected as `invalid_transition` and writes nothing. A turn that does not exist is
 * `not_found`.
 * The private operation launch-abort marker permits only its origin-fenced wake
 * reporter to retire an exact pending operation (or historical Research) after a failed launch.
 *
 * On a legal transition it:
 *  - sets the new `status`, and optionally records `startedAt` (the daemon's spawn
 *    time, typically on → running), `endedAt` (subprocess exit / interrupt time, on
 *    either terminal edge), `interruptedReason` (persisted ONLY on → interrupted;
 *    ignored on every other edge so a stray value can never decorate an `ended`
 *    turn), and the weak `executionUuid` link to the live `DaemonExecution` row
 *    (recorded without altering execution-state reconcile semantics), and
 *  - PUBLISHES the `turn_status_changed` SSE trigger on `transcript:{sessionUuid}` so
 *    a viewer sees the turn flip live, for any caller and any edge — including
 *    → interrupted, which is how a viewer's forever-spinner clears.
 *
 * A query/write failure propagates (no silent swallow). The session lookup supplies
 * the companyUuid the SSE event carries.
 */
export async function advanceTurn(
  turnUuid: string,
  status: TurnStatus,
  opts: {
    startedAt?: Date | null;
    endedAt?: Date | null;
    executionUuid?: string | null;
    interruptedReason?: string | null;
    // Transcript-relay failure annotation (fix #444 follow-up). Written on a terminal edge
    // when the daemon reports the turn's transcript upload finally failed. Meaningful only
    // on → ended/interrupted; ignored on → running (the run hasn't produced transcript yet).
    relayError?: string | null;
    wakeError?: WakeError | null;
    // Per-turn token usage (daemon-token-usage). Persisted verbatim in the turn's single
    // `usage` JSON column on a terminal edge; ignored on → running. The actual column write
    // + session rollup increment are wired in the persist task (Task 3).
    usage?: TokenUsage | null;
    // Daemon reports resolve a row before advancing it. Guard that observed status in the
    // write so concurrent identical terminal reports have exactly one side-effect winner.
    expectedStatus?: TurnStatus;
    [OPERATION_LAUNCH_ABORT]?: true;
    originFence?: { companyUuid: string; agentUuid: string; originConnectionUuid: string };
    // Operation reporters bind identity only inside the status-claim transaction.
    backendSessionId?: string | null;
  } = {},
): Promise<AdvanceTurnResult> {
  const turn = await prisma.daemonSessionTurn.findUnique({
    where: { uuid: turnUuid },
    select: { uuid: true, sessionUuid: true, status: true, trigger: true, promptText: true },
  });
  if (!turn) return { ok: false, reason: "not_found" };
  // D8: a `cli_session` turn belongs to the foreground CLI run, never to a daemon process.
  // No daemon report, orphan reconcile, interrupt or resume may move it — it ends only via
  // the CLI lease release / expiry (`endCliTurn`). Rejected before any write or SSE.
  if (!isDaemonOwnedTurn(turn)) {
    return { ok: false, reason: "invalid_transition", from: CLI_SESSION_TRIGGER, to: status };
  }
  const turnSessionUuid = turn.sessionUuid;

  // The turn's persisted status must be a known lifecycle value to have legal edges;
  // a foreign value (should never happen) has no outgoing edges → invalid_transition.
  const current = turn.status as TurnStatus;
  const legalNext = NEXT_TURN_STATUS[current] ?? [];
  const pendingOperationAbort = opts[OPERATION_LAUNCH_ABORT] === true &&
    current === "pending" && opts.expectedStatus === "pending" &&
    (isResearchTurn(turn) || isOperationTrigger(turn.trigger)) &&
    status === "interrupted" &&
    (opts.interruptedReason === "crash" || opts.interruptedReason === "invalid_path" || opts.interruptedReason === "user");
  if (!legalNext.includes(status) && !pendingOperationAbort) {
    return { ok: false, reason: "invalid_transition", from: turn.status, to: status };
  }

  // Only the fields relevant to a transition are written; absent opts leave the
  // column untouched (so a → running transition need not clear endedAt, etc.).
  const data: {
    status: TurnStatus;
    startedAt?: Date | null;
    endedAt?: Date | null;
    executionUuid?: string | null;
    interruptedReason?: string | null;
    relayError?: string | null;
    wakeError?: Prisma.InputJsonValue;
    usage?: Prisma.InputJsonValue;
    backendSessionId?: string;
  } = { status };
  if (opts.startedAt !== undefined) data.startedAt = opts.startedAt;
  if (opts.endedAt !== undefined) data.endedAt = opts.endedAt;
  if (opts.executionUuid !== undefined) data.executionUuid = opts.executionUuid;
  // The reason is meaningful only on the → interrupted edge; dropping it elsewhere
  // keeps the "non-null iff interrupted" column invariant without trusting callers.
  if (status === "interrupted" && opts.interruptedReason !== undefined) {
    data.interruptedReason = opts.interruptedReason;
  }
  // The relay-error annotation is meaningful only on a TERMINAL edge (the daemon reports it
  // at subprocess exit). Persist it on → ended/interrupted; ignore on → running so a resume
  // can't carry a stale drop forward. Only write when the caller passed a value.
  const isTerminal = status === "ended" || status === "interrupted";
  if (isTerminal && opts.relayError !== undefined) {
    data.relayError = opts.relayError;
  }
  if (status === "interrupted" &&
      (opts.interruptedReason === "crash" || opts.interruptedReason === "invalid_path")) {
    const wakeError = normalizeWakeError(opts.wakeError);
    if (wakeError) data.wakeError = wakeError as unknown as Prisma.InputJsonValue;
  }
  // Per-turn token usage (daemon-token-usage): also a TERMINAL-edge-only annotation (the
  // daemon knows it at subprocess exit, same as relayError). Persist the whole normalized
  // object verbatim as the single `usage` JSON column; ignore on → running so a resume can't
  // carry stale usage forward. Only write when the caller passed a (non-null) object — a null
  // leaves the column untouched (never overwriting a real usage with null on a later edge).
  const usageToWrite =
    isTerminal && opts.usage != null ? opts.usage : null;
  if (usageToWrite) {
    // Cast through the Prisma JSON input type — TokenUsage is a flat JSON-serializable record.
    data.usage = usageToWrite as unknown as Prisma.InputJsonValue;
  }
  const backendToBind = opts.backendSessionId ?? null;
  if (backendToBind) data.backendSessionId = backendToBind;

  // Claim status and turn identity in ONE guarded write, then bind the immutable
  // session anchor in the SAME transaction. A stale admission writes neither ID.
  // A later binding/rollup failure rolls back the status claim and both identities.
  async function claimAndBind(tx: SessionTransactionClient, expectedStatus: TurnStatus) {
    const claimed = await tx.daemonSessionTurn.updateMany({
      where: {
        uuid: turnUuid, status: expectedStatus,
        ...(opts.originFence ? { session: opts.originFence } : {}),
        ...(backendToBind ? { OR: [{ backendSessionId: null }, { backendSessionId: backendToBind }] } : {}),
      },
      data,
    });
    if (claimed.count === 0) return null;
    if (backendToBind) {
      await tx.daemonSession.updateMany({
        where: { uuid: turnSessionUuid, backendSessionId: null },
        data: { backendSessionId: backendToBind },
      });
    }
    if (usageToWrite) {
      await tx.daemonSession.update({
        where: { uuid: turnSessionUuid },
        data: sessionTokenIncrement(opts.usage),
      });
    }
    return tx.daemonSessionTurn.findUnique({ where: { uuid: turnUuid } });
  }

  // Write the turn. When usage was captured, ALSO increment the session's scalar token
  // rollup — atomically, in ONE transaction, so the turn's usage column and the session
  // total can never tear (a reader never sees a turn's usage without its contribution to the
  // total, or vice versa). Prisma's `{ increment }` is a DB-side atomic add, so concurrent
  // terminal advances on the same session accumulate correctly without a read-modify-write.
  // No usage → a plain single-row update (unchanged from before this feature).
  let updated;
  if (status === "running" && isResearchTurn(turn)) {
    let researchCompanyUuid: string | null = null;
    // Research consumption and development acceptance share ONE project lock.
    // Never release it between checking the phase and claiming the pending turn.
    updated = await prisma.$transaction(async (tx) => {
      const anchor = await tx.daemonSession.findUnique({
        where: { uuid: turn.sessionUuid }, select: { companyUuid: true, directIdeaUuid: true },
      });
      if (!anchor?.directIdeaUuid) return null;
      researchCompanyUuid = anchor.companyUuid;
      const idea = await tx.idea.findFirst({
        where: { uuid: anchor.directIdeaUuid, companyUuid: anchor.companyUuid },
        select: { projectUuid: true },
      });
      if (idea) await lockResearchProject(tx, anchor.companyUuid, idea.projectUuid);
      const eligibility = await getResearchEligibility(anchor.companyUuid, anchor.directIdeaUuid, tx);
      if (!eligibility.eligible) {
        await tx.daemonSessionTurn.updateMany({
          where: { uuid: turnUuid, status: "pending" },
          data: { status: "interrupted", interruptedReason: "research_stage_changed", endedAt: new Date() },
        });
        return null;
      }
      return claimAndBind(tx, opts.expectedStatus ?? "pending");
    });
    if (!updated) {
      const latest = researchCompanyUuid ? await publishResearchRetirement(researchCompanyUuid, turnUuid) : null;
      if (backendToBind && latest?.status === (opts.expectedStatus ?? "pending") &&
        latest.backendSessionId && latest.backendSessionId !== backendToBind) {
        return { ok: false, reason: "backend_session_conflict" };
      }
      return {
        ok: false, reason: "invalid_transition",
        from: latest?.interruptedReason === "research_stage_changed" ? "research_stage_changed" : latest?.status ?? turn.status,
        to: status,
      };
    }
  } else if (opts.expectedStatus !== undefined || backendToBind) {
    updated = await prisma.$transaction((tx) => claimAndBind(tx, opts.expectedStatus ?? current));
    if (!updated) {
      const latest = await prisma.daemonSessionTurn.findUnique({
        where: { uuid: turnUuid },
        select: { status: true, backendSessionId: true },
      });
      if (!latest) return { ok: false, reason: "not_found" };
      if (backendToBind && latest.status === (opts.expectedStatus ?? current) &&
        latest.backendSessionId && latest.backendSessionId !== backendToBind) {
        return { ok: false, reason: "backend_session_conflict" };
      }
      return { ok: false, reason: "invalid_transition", from: latest.status, to: status };
    }
  } else if (usageToWrite) {
    const [turnRow] = await prisma.$transaction([
      prisma.daemonSessionTurn.update({ where: { uuid: turnUuid }, data }),
      prisma.daemonSession.update({
        where: { uuid: turn.sessionUuid },
        data: sessionTokenIncrement(opts.usage),
      }),
    ]);
    updated = turnRow;
  } else {
    updated = await prisma.daemonSessionTurn.update({
      where: { uuid: turnUuid },
      data,
    });
  }

  // The session carries the companyUuid the SSE event needs. The turn was just updated
  // via its session FK, so the session always resolves; a missing one means a torn
  // write/data corruption — throw rather than emit a tenant-less event (companyUuid: "")
  // that a future 子3 SSE consumer's multi-tenancy fence could mishandle.
  const session = await prisma.daemonSession.findUnique({
    where: { uuid: turn.sessionUuid },
    select: {
      companyUuid: true,
      directIdeaUuid: true,
      agentUuid: true,
      originConnectionUuid: true,
      agent: { select: { ownerUuid: true } },
    },
  });
  if (!session) {
    throw new Error(
      `advanceTurn: session ${turn.sessionUuid} missing for just-updated turn ${turnUuid}`,
    );
  }

  const view = toTurnView(updated);
  // Trigger (2): turn status changed. Owned here because this IS the single
  // status-transition chokepoint — emit happens for every caller, every transition.
  publishTranscriptEvent({
    companyUuid: session.companyUuid,
    sessionUuid: turn.sessionUuid,
    trigger: "turn_status_changed",
    turn: view,
    // No messages changed on a status transition — empty tail (always-array contract).
    messages: [],
  });
  publishSessionActivityEvent({
    type: status === "running" ? "session_started" : "session_ended",
    companyUuid: session.companyUuid,
    sessionUuid: turn.sessionUuid,
    activityUuid: turnUuid,
    directIdeaUuid: session.directIdeaUuid,
    agentUuid: session.agentUuid,
    originConnectionUuid: session.originConnectionUuid,
    agentOwnerUuid: session.agent?.ownerUuid ?? null,
  });
  return { ok: true, turn: view };
}

// ===== Orphan-turn reconcile (daemon died mid-turn) =====

/**
 * Is this connection ORPHAN-ELIGIBLE — dead long enough that its `running` turns can
 * be declared interrupted? The rule is AGE-ONLY: `lastSeenAt` older than the
 * registry's single `STALE_THRESHOLD_MS` (90s). It is deliberately NOT the OR-rule
 * (`status !== "online" || stale`) the execution read gate uses: `markDisconnected`
 * flips `status` to "offline" the instant an SSE stream aborts, so under the OR-rule
 * a session read landing in a transient abort→reconnect gap would falsely finalize a
 * genuinely live turn — whose daemon's later `running → ended` report would then be
 * rejected. Age-only is safe in both directions: a live daemon's 30s heartbeat keeps
 * `lastSeenAt` fresh (never eligible), and a daemon that died WITHOUT an abort (kill
 * -9, machine sleep) goes stale within 90s even while `status` still reads "online".
 * A connection that no longer exists is eligible (a deleted connection cannot report).
 */
function isOrphanEligible(
  connection: { lastSeenAt: Date } | null,
  now: number = Date.now(),
): boolean {
  if (!connection) return true;
  return now - connection.lastSeenAt.getTime() > STALE_THRESHOLD_MS;
}

/**
 * Finalize the orphaned `running` turns of every session ORIGINATING on
 * `connectionUuid` as `interrupted(offline)` — the server-side escape hatch for a
 * daemon that died mid-turn and will never send its `running → ended` report. The
 * turn's owner is `session.originConnectionUuid` (continuation is origin-pinned),
 * NOT the execution row's connection.
 *
 * Steps: find the connection's sessions' `running` turns → RE-VERIFY the connection
 * is orphan-eligible (age-only rule above — the guard that makes every caller safe,
 * so a deferred timer or read-path call after the daemon reconnected is a no-op) →
 * advance each turn through the `advanceTurn` chokepoint (legality + SSE publish come
 * free; `pending` turns are deliberately untouched — they are the reconnect
 * backfill's job). A turn the daemon terminally reported in the meantime loses the
 * race here as a harmless invalid_transition (logged).
 *
 * Fire-and-forget-safe: mirrors `daemon-execution.reconcileOffline` — swallows + logs
 * its own errors so a failing reconcile can never throw into SSE stream teardown or a
 * read path. Returns the number of turns finalized (0 on error/no-op).
 *
 * `opts.force` (restart-window seam): a crashed daemon that RESTARTS within the
 * staleness window reuses the SAME connection row with a fresh `lastSeenAt`, making
 * the age-only guard a permanent no-op for turns the DEAD generation orphaned — and
 * the next wake's FIFO `→ended` resolution would then mis-target the orphan,
 * stranding the genuinely-new turn on a LIVE connection (unhealable). When the
 * registration path detects a NEW PROCESS GENERATION (self-reported `startedAt`
 * changed), it calls with `force: true` to bypass the age guard: the safety evidence
 * is the generation change itself — a `running` turn can only belong to the
 * previous, dead process (same-session wakes are daemon-serialized and a freshly
 * started process has no in-flight wakes yet). Every other caller keeps age-only.
 */
export async function reconcileOrphanTurns(
  companyUuid: string,
  connectionUuid: string,
  opts: { force?: boolean } = {},
): Promise<number> {
  try {
    const runningTurns = await prisma.daemonSessionTurn.findMany({
      where: {
        status: "running",
        // D8: a live CLI run's turn is never a daemon orphan — reconnect / stale /
        // new-generation finalization must leave it running.
        ...DAEMON_OWNED_TURN,
        session: { companyUuid, originConnectionUuid: connectionUuid },
      },
      select: { uuid: true },
    });
    if (runningTurns.length === 0) return 0;

    // Re-verify eligibility AFTER finding candidates (the cheap read first would let
    // a racing heartbeat slip between check and write; candidates-first keeps the
    // stale window minimal and the age re-check is authoritative at write time).
    // The force path (new-generation registration) skips the age guard — its
    // evidence is the generation change, not staleness.
    if (!opts.force) {
      const connection = await prisma.daemonConnection.findFirst({
        where: { companyUuid, uuid: connectionUuid },
        select: { lastSeenAt: true },
      });
      if (!isOrphanEligible(connection)) return 0;
    }

    const now = new Date();
    let finalized = 0;
    for (const turn of runningTurns) {
      const result = await advanceTurn(turn.uuid, "interrupted", {
        interruptedReason: "offline",
        endedAt: now,
      });
      if (result.ok) {
        finalized += 1;
      } else if (result.reason === "invalid_transition") {
        // The daemon's own terminal report (or a concurrent reconcile) won the race —
        // the turn is already terminal. Log for visibility, never crash.
        const { default: logger } = await import("@/lib/logger");
        logger.info(
          { turnUuid: turn.uuid, from: result.from, to: result.to },
          "Orphan-turn reconcile lost the race to a concurrent terminal transition",
        );
      }
    }
    return finalized;
  } catch (err) {
    const { default: logger } = await import("@/lib/logger");
    logger.error(
      { err, companyUuid, connectionUuid },
      "Failed to reconcile orphaned running turns",
    );
    return 0;
  }
}

/**
 * Read-time fallback: converge any orphaned `running` turns among `sessions` before
 * the caller builds its view. For each DISTINCT origin connection whose sessions have
 * a `running` turn, run `reconcileOrphanTurns` (which re-verifies the age-only
 * eligibility itself — a fresh connection is a no-op). Write-through, not a view-only
 * mask: turns are durable conversation history and must converge in the DB — this is
 * also what heals legacy dirty rows (pre-dating the interrupted state) and the
 * lost-deferred-timer case (server restarted between SSE abort and timer fire), with
 * zero migration DML.
 *
 * Best-effort END TO END: the probe query here AND the per-connection reconcile
 * (which swallows its own errors) are both inside this function's try — a fallback
 * hiccup can never break the read that hosts it (the read's own queries keep their
 * propagate-don't-swallow contract untouched). Returns the number of turns finalized.
 */
async function reconcileOrphanTurnsForSessions(
  companyUuid: string,
  sessions: { uuid: string; originConnectionUuid: string | null }[],
): Promise<number> {
  if (sessions.length === 0) return 0;
  try {
    // Only origin connections that actually have a running turn among these sessions —
    // avoids a per-connection no-op query storm on every list read. CLI turns (D8) are
    // not daemon orphans and never make a connection a reconcile candidate.
    const withRunning = await prisma.daemonSessionTurn.findMany({
      where: { status: "running", ...DAEMON_OWNED_TURN, sessionUuid: { in: sessions.map((s) => s.uuid) } },
      select: { sessionUuid: true },
    });
    if (withRunning.length === 0) return 0;
    const runningSessionUuids = new Set(withRunning.map((t) => t.sessionUuid));
    const connectionUuids = [
      ...new Set(
        sessions
          .filter((s) => runningSessionUuids.has(s.uuid))
          .map((s) => s.originConnectionUuid)
          // An unbound session has no origin daemon to reconcile against.
          .filter((u): u is string => u != null),
      ),
    ];
    let finalized = 0;
    for (const connectionUuid of connectionUuids) {
      finalized += await reconcileOrphanTurns(companyUuid, connectionUuid);
    }
    return finalized;
  } catch (err) {
    const { default: logger } = await import("@/lib/logger");
    logger.error(
      { err, companyUuid },
      "Read-time orphan-turn fallback failed (read continues unconverged)",
    );
    return 0;
  }
}

// ===== Owner-scoped reads =====
//
// As with the connection/execution registries' read functions, these deliberately do
// NOT swallow-and-log to an empty list: a query failure propagates so the route
// surfaces a 500. An empty list MUST mean genuinely zero rows, not a hidden error.

/**
 * List the daemon sessions visible to a caller, scoped EXACTLY like
 * `daemon-execution.service.getVisibleExecutions`:
 *  - a USER / super_admin caller sees only sessions of agents it owns
 *    (`agent.ownerUuid === actorUuid`), and
 *  - an AGENT-KEY caller sees only its own sessions (`agentUuid === actorUuid`),
 * every query companyUuid-scoped. Sessions of an agent owned by a different user — or
 * in a different company — are never returned. No new permission bit.
 *
 * Ordered most-recent-conversation first (`lastTurnAt` desc). A READ that does NOT
 * swallow — a query failure propagates.
 */
export async function getVisibleSessions(auth: {
  type: string;
  companyUuid: string;
  actorUuid: string;
}): Promise<SessionView[]> {
  const rows = await prisma.daemonSession.findMany({
    where: { companyUuid: auth.companyUuid, ...ownerScope(auth) },
    orderBy: { lastTurnAt: "desc" },
    include: CURRENT_BACKEND_INCLUDE,
  });
  // D4 lazy check: an expired CLI lease is treated as released and drained before the
  // caller derives running indicators. Best-effort (never breaks the read).
  await drainExpiredCliLeases(auth.companyUuid, rows);
  // Read-time orphan-turn fallback: converge running turns whose origin daemon is
  // stale-dead BEFORE the caller derives per-session running indicators. Best-effort
  // (never breaks the read); the session rows themselves are unaffected.
  await reconcileOrphanTurnsForSessions(auth.companyUuid, rows);
  return rows.map(toSessionView);
}

// ===== Owner-scoped PAGINATED reads (daemon session list pagination) =====
//
// The full-history `getVisibleSessions` above stays as the legacy (no-param) path. The
// two reads below back the opt-in paginated modes of GET /api/daemon-sessions, so the
// chat modal never fetches more session rows than it shows. Both keep the exact
// owner/self + companyUuid fence of `getVisibleSessions`.

// The chat modal's page size — one page of a single agent's conversations. Matches the
// client's PAGE_SIZE so a first page fills the list exactly once.
export const DEFAULT_SESSION_PAGE = 12;
// Hard bound on a caller-supplied `limit`, so a crafted request can't ask for the whole
// history back (defeating the point) or a pathological page.
export const MAX_SESSION_PAGE = 100;

function clampSessionLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_SESSION_PAGE;
  return Math.min(MAX_SESSION_PAGE, Math.max(1, Math.floor(limit)));
}

/** One entry of the agent index: an agent that has visible session history. */
export interface AgentSessionIndexEntry {
  agentUuid: string;
  // Most recent conversation timestamp for this agent (ISO-8601) — lets the client pick
  // a default-selected agent without loading any rows.
  lastTurnAt: string;
  // How many visible conversations this agent has.
  sessionCount: number;
}

/** A page of a single agent's conversations, newest-first, with a keyset cursor. */
export interface SessionPage {
  sessions: SessionView[];
  // Pass as `before` to fetch the next (older) page; null when none remain.
  nextCursor: string | null;
  hasMore: boolean;
}

/**
 * The agent axis for the chat modal's Select: every agent that has at least one visible
 * session, with its most-recent `lastTurnAt` and visible `sessionCount`. A single grouped
 * aggregate under the SAME owner/self + companyUuid fence as `getVisibleSessions` — NO
 * per-session origin/naming enrichment and NO orphan-turn reconcile, so its cost scales
 * with the number of distinct agents, not the total session count. A READ that does NOT
 * swallow — a query failure propagates.
 */
export async function getVisibleAgentIndex(auth: {
  type: string;
  companyUuid: string;
  actorUuid: string;
}): Promise<AgentSessionIndexEntry[]> {
  const groups = await prisma.daemonSession.groupBy({
    by: ["agentUuid"],
    where: { companyUuid: auth.companyUuid, ...ownerScope(auth) },
    _count: { _all: true },
    _max: { lastTurnAt: true },
    orderBy: { _max: { lastTurnAt: "desc" } },
  });
  return groups.map((g) => ({
    agentUuid: g.agentUuid,
    // Every grouped agent has ≥1 session, so `_max.lastTurnAt` is always present; guard
    // defensively rather than assert non-null.
    lastTurnAt: (g._max.lastTurnAt ?? new Date(0)).toISOString(),
    sessionCount: g._count._all,
  }));
}

/**
 * One page of a SINGLE agent's visible conversations, newest-first, keyset-paginated by
 * a stable `(lastTurnAt desc, uuid desc)` order (mirrors `comment.service` cursor paging:
 * `cursor` + `skip: 1` + `take: limit + 1` for the `hasMore` sentinel, no count query).
 *
 * Visibility: an AGENT key may only page ITS OWN sessions — a mismatch yields an empty
 * page (non-disclosure), never another agent's rows. This explicit guard matters because
 * for an agent caller `ownerScope` is the scalar `{ agentUuid: actorUuid }`, which the
 * requested `agentUuid` would otherwise overwrite when merged into the same `where`
 * object; the guard makes the merge safe (they are equal past this point). A USER /
 * super_admin caller's `ownerScope` is the relation filter `{ agent: { ownerUuid } }` (a
 * distinct key), so it AND-composes with `agentUuid` and never cross-owner leaks. A READ
 * that does NOT swallow.
 */
export async function getSessionsPageForAgent(
  auth: { type: string; companyUuid: string; actorUuid: string },
  agentUuid: string,
  opts?: { limit?: number; before?: string | null },
): Promise<SessionPage> {
  if (auth.type === "agent" && agentUuid !== auth.actorUuid) {
    return { sessions: [], nextCursor: null, hasMore: false };
  }
  const limit = clampSessionLimit(opts?.limit);
  const before = opts?.before ?? null;
  const rows = await prisma.daemonSession.findMany({
    where: { companyUuid: auth.companyUuid, ...ownerScope(auth), agentUuid },
    orderBy: [{ lastTurnAt: "desc" }, { uuid: "desc" }],
    ...(before ? { cursor: { uuid: before }, skip: 1 } : {}),
    take: limit + 1,
    include: CURRENT_BACKEND_INCLUDE,
  });
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const nextCursor = hasMore ? pageRows[pageRows.length - 1].uuid : null;
  // D4 lazy check, bounded to the page like the orphan reconcile below.
  await drainExpiredCliLeases(auth.companyUuid, pageRows);
  // Reconcile only the PAGE's origin connections — bounded, not the full history.
  await reconcileOrphanTurnsForSessions(auth.companyUuid, pageRows);
  return { sessions: pageRows.map(toSessionView), nextCursor, hasMore };
}

/**
 * Rebuild the caller-visible running activity set for company-stream bootstrap.
 * User subscribers observe every running session in their company and receive
 * subscriber-relative `canOpen`; agent keys remain self-only. The projection
 * comes directly from running turns, with no polling endpoint or persisted flag.
 */
export async function listVisibleRunningSessionActivities(auth: {
  type: string;
  companyUuid: string;
  actorUuid: string;
}): Promise<SessionActivityEvent[]> {
  const rows = await prisma.daemonSessionTurn.findMany({
    where: {
      status: "running",
      session: {
        companyUuid: auth.companyUuid,
        ...(auth.type === "agent" ? { agentUuid: auth.actorUuid } : {}),
      },
    },
    orderBy: [{ sessionUuid: "asc" }, { uuid: "asc" }],
    select: {
      uuid: true,
      sessionUuid: true,
      session: {
        select: {
          companyUuid: true,
          directIdeaUuid: true,
          agentUuid: true,
          originConnectionUuid: true,
          agent: { select: { ownerUuid: true } },
        },
      },
    },
  });

  return rows.map((row) => ({
    type: "session_started",
    companyUuid: row.session.companyUuid,
    sessionUuid: row.sessionUuid,
    activityUuid: row.uuid,
    directIdeaUuid: row.session.directIdeaUuid,
    agentUuid: row.session.agentUuid,
    originConnectionUuid: row.session.originConnectionUuid,
    canOpen:
      auth.type === "agent"
        ? row.session.agentUuid === auth.actorUuid
        : row.session.agent.ownerUuid === auth.actorUuid,
  }));
}

/**
 * List the turns of a single session, ordered by `seq`, applying the SAME owner/self
 * + companyUuid visibility fence as `getVisibleSessions`. The session is first
 * resolved under the caller's visibility scope; a session that does not exist, lives
 * in another company, or belongs to an agent the caller does not own all yield the
 * SAME `null` — so the read route returns one 404 in every negative case without
 * revealing another caller's session exists (non-disclosure, exactly like
 * `daemon-execution.service.connectionVisibleToCaller`).
 *
 * Returns `null` when the session is not visible (the route maps to 404), or the
 * ordered turn views (possibly empty) when it is. A READ that does NOT swallow.
 */
export async function getSessionTurns(
  auth: { type: string; companyUuid: string; actorUuid: string },
  sessionUuid: string,
): Promise<TurnView[] | null> {
  const session = await prisma.daemonSession.findFirst({
    where: { uuid: sessionUuid, companyUuid: auth.companyUuid, ...ownerScope(auth) },
    select: { uuid: true },
  });
  if (!session) return null; // not visible → 404 non-disclosure

  const turns = await prisma.daemonSessionTurn.findMany({
    where: { sessionUuid },
    orderBy: { seq: "asc" },
  });
  return turns.map(toTurnView);
}

/**
 * Lightweight visibility fence for the SSE transcript subscription: is `sessionUuid`
 * visible to this caller under the SAME owner/self + companyUuid scope as
 * `getSessionTurns` / `getSessionDetail`? Returns `true` only when the session exists,
 * is in the caller's company, AND belongs to an agent the caller may see (its own, for
 * an agent key; an owned agent's, for a user / super_admin). Returns `false` for a
 * non-existent / cross-company / non-owned session — the SAME negative verdict in every
 * case, so the SSE route can silently decline to subscribe without ever confirming a
 * session exists (non-disclosure, exactly like `getSessionTurns` returning `null`).
 *
 * Selects only `uuid` — it is a cheap existence-under-scope check, NOT a transcript load
 * (the route gates on visibility before subscribing; it never reads turns/messages just
 * to decide whether to forward live events). A READ that does NOT swallow — a query
 * failure propagates so the route surfaces a 500 before opening the stream.
 */
export async function isSessionVisibleToCaller(
  auth: { type: string; companyUuid: string; actorUuid: string },
  sessionUuid: string,
): Promise<boolean> {
  const session = await prisma.daemonSession.findFirst({
    where: { uuid: sessionUuid, companyUuid: auth.companyUuid, ...ownerScope(auth) },
    select: { uuid: true },
  });
  return session != null;
}

/**
 * A turn view carrying its retained `user`/`assistant` transcript messages, ordered
 * by `seq` within the turn. The per-message shape REUSES the existing
 * `TranscriptMessageView` (the ingest projection) — there is no second message type.
 * A turn whose messages were all trimmed by the rolling window appears here with an
 * empty `messages` array (still a turn, just no retained transcript).
 */
export interface TurnWithMessagesView extends TurnView {
  messages: TranscriptMessageView[];
}

// Default page size for the transcript read — measured in MESSAGES (the unit a viewer
// actually scrolls through), NOT turns. A single turn is one agent wake and can carry
// many multi-KB user/assistant messages, so paging by turn makes the worst case "one
// enormous turn"; paging by message bounds every page regardless of how heavy a turn
// is. Smaller than the old 30-turn default because the unit is now a single message.
// Per-message volume is independently bounded by MAX_TRANSCRIPT_MESSAGES_PER_SESSION.
export const DEFAULT_TRANSCRIPT_MESSAGE_PAGE = 20;

/**
 * Read projection for the single-session transcript route: the session plus a PAGE of
 * MESSAGES grouped into the (possibly partial) turn bands that own them, newest-first
 * windowed but returned in ascending `(turn.seq, msg.seq)` order for top-to-bottom
 * rendering. `hasMore` is true when older messages exist before this page; the next
 * "load earlier" cursor is the position of the OLDEST message/slot in this page,
 * carried as `oldestTurnSeq` + `oldestMsgSeq` (a composite cursor — the message-level
 * generalization of the old single `oldestSeq`). An empty placeholder band (a turn
 * whose messages were all trimmed) still yields a usable cursor via its `(turn.seq, 0)`
 * slot, so the cursor is read from the page's oldest *slot*, not its oldest rendered
 * message. Both seqs are null and `hasMore` is false for an empty session.
 */
export interface SessionDetailView {
  session: SessionView;
  turns: TurnWithMessagesView[];
  hasMore: boolean;
  oldestTurnSeq: number | null;
  oldestMsgSeq: number | null;
}

// A single entry in the unified, MESSAGE-level paging stream. Every turn contributes a
// positional slot at `(turn.seq, msgSeq = 0)` (see D3) so no turn band is ever dropped
// by the message pager; real transcript messages contribute entries at `msgSeq >= 1`.
// `rendered` is the message emitted into the turn band's rendered `messages[]` — the
// real `TranscriptMessageView` for a real message, a SYNTHETIC promptText message for a
// promptText-bearing turn's slot, and `null` for a placeholder slot (counted for
// paging/cursor but contributing no rendered message). The synthetic/placeholder slot
// is a read/projection-layer construct only: never persisted, no schema/role change.
interface StreamEntry {
  turnSeq: number;
  msgSeq: number;
  rendered: TranscriptMessageView | null;
}

/**
 * Read a single session WITH a MESSAGE-level page of its turns-and-messages, applying
 * the SAME owner/self + companyUuid visibility fence as `getSessionTurns` /
 * `getVisibleSessions`. The session is first resolved under the caller's visibility
 * scope; a session that does not exist, lives in another company, or belongs to an
 * agent the caller does not own all yield the SAME `null` — so the read route returns
 * one 404 in every negative case without revealing another caller's session exists
 * (non-disclosure, exactly like `getSessionTurns`).
 *
 * Pagination is by MESSAGE, not turn (a single turn can carry many multi-KB messages,
 * so a turn-window's worst case is "one enormous turn"). It builds a unified message
 * stream where EVERY turn gets a positional slot at `(turn.seq, msgSeq = 0)`:
 *  - a non-operation turn with non-empty `promptText` → a synthetic RENDERED message
 *    (`role: "user"`, `text: promptText`, `uuid: "synthetic:" + turnUuid`), emitted
 *    into the band's rendered `messages[]` ahead of the real `seq >= 1` messages;
 *  - a canonical operation (regardless of its compatibility prompt), or a prompt-less
 *    turn whose real messages were all trimmed by the rolling window →
 *    the slot is a PLACEHOLDER counted for paging/cursor but NOT rendered (the band
 *    materializes with an empty `messages[]`, matching the old turn-pager which never
 *    dropped such a turn);
 *  - a turn with real messages → the `(seq = 0)` placeholder reserves the position and
 *    the rendered messages are the real ones.
 * The stream is ordered `(turn.seq desc, msg.seq desc)`, the composite `before`
 * predicate `turn.seq < T OR (turn.seq = T AND msg.seq < M)` is applied, `limit + 1`
 * entries are taken (the extra one tells us `hasMore` without a count query), then the
 * page is reversed to ascending and grouped back into `TurnWithMessagesView[]` (turn
 * metadata via `toTurnView`; partial turns and empty placeholder bands are expected).
 * Within the 200-message session cap the candidate turns' messages are loaded in ONE
 * batched query and sliced in memory — N is bounded, so the composite-cursor +
 * synthetic-fold logic stays in one place.
 *
 * The next "load earlier" cursor is reported as `oldestTurnSeq` / `oldestMsgSeq` — the
 * position of the page's OLDEST slot/message (so an empty placeholder band still yields
 * a usable cursor). Returns `null` when the session is not visible (the route maps to
 * 404), or the `{ session, turns, hasMore, oldestTurnSeq, oldestMsgSeq }` detail when
 * it is. A READ that does NOT swallow — a query failure propagates so the route
 * surfaces a 500 (never a degraded empty transcript).
 */
export async function getSessionDetail(
  auth: { type: string; companyUuid: string; actorUuid: string },
  sessionUuid: string,
  // Pagination (newest-first window over MESSAGES): `limit` caps how many messages this
  // page returns (default DEFAULT_TRANSCRIPT_MESSAGE_PAGE); the composite cursor
  // `(beforeTurnSeq, beforeMsgSeq)` loads the messages strictly OLDER than that position
  // under `turn.seq < T OR (turn.seq = T AND msg.seq < M)`. Omitting both loads the most
  // recent page. A non-positive/oversized `limit` is clamped to a sane range.
  opts: { limit?: number; beforeTurnSeq?: number | null; beforeMsgSeq?: number | null } = {},
): Promise<SessionDetailView | null> {
  const sessionRow = await prisma.daemonSession.findFirst({
    where: { uuid: sessionUuid, companyUuid: auth.companyUuid, ...ownerScope(auth) },
    include: CURRENT_BACKEND_INCLUDE,
  });
  if (!sessionRow) return null; // not visible → 404 non-disclosure

  // D4 lazy check: an expired CLI lease is released (CLI turn ended, queued turns drained)
  // BEFORE the turn window below is loaded, so this read returns the converged state.
  await drainExpiredCliLeases(auth.companyUuid, [sessionRow]);

  // Read-time orphan-turn fallback: a `running` turn whose origin daemon is stale-dead
  // is finalized `interrupted(offline)` BEFORE the turn window below is loaded, so this
  // very read returns the converged state (no forever-running band). Best-effort — a
  // reconcile failure never degrades the read.
  await reconcileOrphanTurnsForSessions(auth.companyUuid, [sessionRow]);

  // Clamp the page size: at least 1, at most 200 messages per page (a hard ceiling so a
  // hostile `limit` can't ask for an unbounded scan; also the session retention cap).
  const limit = Math.min(
    Math.max(1, Math.floor(opts.limit ?? DEFAULT_TRANSCRIPT_MESSAGE_PAGE)),
    200,
  );
  const beforeTurnSeq =
    typeof opts.beforeTurnSeq === "number" && Number.isFinite(opts.beforeTurnSeq)
      ? opts.beforeTurnSeq
      : null;
  const beforeMsgSeq =
    typeof opts.beforeMsgSeq === "number" && Number.isFinite(opts.beforeMsgSeq)
      ? opts.beforeMsgSeq
      : null;

  // Candidate turn window: every turn contributes a msgSeq=0 stream slot, so `limit + 1`
  // turns cover the returned page plus the hasMore sentinel. A cursor at msgSeq=0 excludes
  // its equal-seq turn; one extra turn covers that edge. Thus `limit + 2` is a fixed safe
  // bound independent of total session history. Ordered seq DESC before stream folding.
  const candidateTurns = await prisma.daemonSessionTurn.findMany({
    where: {
      sessionUuid,
      ...(beforeTurnSeq !== null ? { seq: { lte: beforeTurnSeq } } : {}),
    },
    orderBy: { seq: "desc" },
    take: limit + 2,
  });

  // Load the candidate turns' real messages in ONE batched query, then fold in memory —
  // no N+1. An empty candidate set needs no message query at all.
  const candidateTurnUuids = candidateTurns.map((t) => t.uuid);
  const messages =
    candidateTurnUuids.length > 0
      ? await prisma.daemonTranscriptMessage.findMany({
          where: { turnUuid: { in: candidateTurnUuids } },
          orderBy: [{ turnUuid: "asc" }, { seq: "asc" }],
        })
      : [];

  // Bucket real messages by their turnUuid (each bucket already in ascending seq order
  // from the query). A turn with no retained messages simply has no bucket.
  const realByTurn = new Map<string, TranscriptMessageView[]>();
  for (const m of messages) {
    const view = toTranscriptMessageView(m);
    const bucket = realByTurn.get(view.turnUuid);
    if (bucket) bucket.push(view);
    else realByTurn.set(view.turnUuid, [view]);
  }

  // Build the unified `(turn.seq desc, msg.seq desc)` stream. For each candidate turn
  // (already seq DESC) emit its real messages newest-first, then its `seq = 0` slot last
  // (smallest msgSeq sorts last within a turn under DESC). The slot is rendered for a
  // promptText turn, a placeholder otherwise — but ALWAYS present so every turn occupies
  // exactly one cursor position and no band is dropped.
  const stream: StreamEntry[] = [];
  for (const t of candidateTurns) {
    const reals = realByTurn.get(t.uuid) ?? [];
    for (let i = reals.length - 1; i >= 0; i--) {
      stream.push({ turnSeq: t.seq, msgSeq: reals[i].seq, rendered: reals[i] });
    }
    const promptText = t.promptText;
    // Operations retain the same seq=0 slot and stable turn UUID, but never fabricate
    // user input from their compatibility instruction. Real transcript rows are untouched.
    const hasPrompt = !isOperationTrigger(t.trigger) &&
      typeof promptText === "string" && promptText.length > 0;
    stream.push({
      turnSeq: t.seq,
      msgSeq: 0,
      rendered: hasPrompt
        ? {
            uuid: `synthetic:${t.uuid}`,
            turnUuid: t.uuid,
            role: "user",
            text: promptText as string,
            seq: 0,
            createdAt: t.createdAt.toISOString(),
          }
        : null,
    });
  }

  // Apply the composite `before` predicate: keep entries strictly older than the cursor
  // under `turn.seq < T OR (turn.seq = T AND msg.seq < M)`. With no cursor every entry
  // passes. The stream is already (turnSeq desc, msgSeq desc) by construction.
  const windowed =
    beforeTurnSeq !== null
      ? stream.filter(
          (e) =>
            e.turnSeq < beforeTurnSeq ||
            (e.turnSeq === beforeTurnSeq && e.msgSeq < (beforeMsgSeq ?? 0)),
        )
      : stream;

  // Take `limit + 1` newest entries: the extra entry (if present) proves an OLDER page
  // exists (hasMore) without a separate count query.
  const hasMore = windowed.length > limit;
  const pageDesc = hasMore ? windowed.slice(0, limit) : windowed;
  const pageAsc = [...pageDesc].reverse(); // ascending (turnSeq asc, msgSeq asc)

  // The next "load earlier" cursor = the page's OLDEST slot/message position (the last
  // entry of the newest-first page, i.e. the first of the ascending page). Read from the
  // SLOT, so an empty placeholder band still yields a usable cursor.
  const oldest = pageDesc.length > 0 ? pageDesc[pageDesc.length - 1] : null;

  // Group the page's entries back into their turns, preserving ascending order of first
  // appearance. A turn's band carries only this page's RENDERED messages (real ones plus
  // a rendered synthetic promptText); a placeholder-only slot yields an empty band.
  const turnMeta = new Map<string, DaemonSessionTurnRow>();
  for (const t of candidateTurns) turnMeta.set(t.uuid, t);
  const turnSeqToUuid = new Map<number, string>();
  for (const t of candidateTurns) turnSeqToUuid.set(t.seq, t.uuid);

  const renderedByTurnSeq = new Map<number, TranscriptMessageView[]>();
  const orderedTurnSeqs: number[] = [];
  for (const e of pageAsc) {
    if (!renderedByTurnSeq.has(e.turnSeq)) {
      renderedByTurnSeq.set(e.turnSeq, []);
      orderedTurnSeqs.push(e.turnSeq);
    }
    if (e.rendered) renderedByTurnSeq.get(e.turnSeq)!.push(e.rendered);
  }

  const turnsWithMessages: TurnWithMessagesView[] = orderedTurnSeqs.map((seq) => {
    const uuid = turnSeqToUuid.get(seq)!;
    return {
      ...toTurnView(turnMeta.get(uuid)!),
      messages: renderedByTurnSeq.get(seq) ?? [],
    };
  });

  return {
    session: toSessionView(sessionRow),
    turns: turnsWithMessages,
    hasMore,
    oldestTurnSeq: oldest ? oldest.turnSeq : null,
    oldestMsgSeq: oldest ? oldest.msgSeq : null,
  };
}

// ===== Continuation pinning =====

/** Outcome of `assertContinuable` so the caller maps a precise status code. */
export type ContinuableResult =
  | { ok: true; originConnectionUuid: string }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "origin_offline"; originConnectionUuid: string };

/**
 * The read-only error thrown when a session's origin connection is offline. A
 * continuation (a new turn dispatched to the session) requires `claude --resume
 * <sessionId>` in the SAME cwd on the SAME machine — i.e. the session's
 * `originConnectionUuid` must be effectively ONLINE. When it is not, the session is
 * READ-ONLY (its history stays visible) and the turn is NEVER routed to another
 * connection of the same agent. Callers (子2's send box) surface this as a disabled
 * input; the message is intentionally clear about why.
 */
export class SessionReadOnlyError extends Error {
  readonly code = "session_read_only";
  readonly originConnectionUuid: string;
  constructor(originConnectionUuid: string) {
    super(
      "This session is read-only: its origin connection is offline. " +
        "A daemon session can only be continued on the connection that holds its " +
        "on-disk transcript (claude --resume is cwd/machine-bound), so it is never " +
        "routed to another connection.",
    );
    this.name = "SessionReadOnlyError";
    this.originConnectionUuid = originConnectionUuid;
  }
}

/**
 * Assert that a session can be CONTINUED — i.e. a new turn may be dispatched to it.
 * Resolves the session's FIXED `originConnectionUuid` and checks that connection is
 * effectively ONLINE using the SAME verdict the connection read API renders:
 * `status === "online" && now - lastSeenAt <= STALE_THRESHOLD_MS` (the registry's
 * single staleness threshold, reused — NOT a new constant). It NEVER considers any
 * other connection of the same agent: continuation is pinned to the origin, full stop.
 *
 * cwd consistency (T3 — resume 按 (host+cwd) 路由, FR-7 / Module Contract 4): a
 * `DaemonConnection` is uniquely keyed by `(agentUuid, clientType, host, cwd)`, so the
 * session's `originConnectionUuid` ALREADY identifies one specific (host + cwd). Pinning
 * resume to that exact connection IS the (host+cwd) consistency check — a connection on
 * a DIFFERENT cwd is a DIFFERENT row with a different uuid, and is never considered.
 * Routing the resume anywhere else would `claude --resume` against the wrong working
 * directory and fail with `No conversation found`; we refuse with a structured
 * `SessionReadOnlyError` instead of falling back to another cwd. This is purely the
 * session's already-bound cwd — NOT derived from any project (DEC-5: cwd ⟂ project).
 *
 * HARD-1 (Module Contract 2): a session whose origin is an OLD daemon (cwd = null)
 * passes through unchanged — the cwd is "unknown / unconstrained", so the only gate is
 * the origin's online-ness, exactly as before. The null cwd never makes a continuable
 * session read-only.
 *
 * Throws `SessionReadOnlyError` when the origin is offline/stale (the caller renders a
 * read-only / origin-offline error and does not route elsewhere). Throws a plain
 * not-found Error when the session does not resolve in-company. companyUuid-scoped; a
 * READ that does NOT swallow.
 *
 * Returns the resolved `originConnectionUuid` on success so the dispatch path targets
 * exactly that connection (and only that one).
 */
export async function assertContinuable(
  companyUuid: string,
  sessionUuid: string,
): Promise<string> {
  const session = await prisma.daemonSession.findFirst({
    where: { uuid: sessionUuid, companyUuid },
    select: { originConnectionUuid: true, continuable: true },
  });
  if (!session) {
    throw new Error(`DaemonSession ${sessionUuid} not found`);
  }
  // cli-agent-session-sync: two distinct refusal reasons BEFORE the origin-online gate.
  // A not-continuable session (resume identity never established) can never be resumed;
  // an unbound session (no daemon served its launch host+cwd yet) may bind later.
  if (session.continuable === false) {
    throw new SessionNotContinuableError();
  }
  if (session.originConnectionUuid == null) {
    throw new SessionUnboundError();
  }

  // Resolve the origin connection by its uuid — which pins BOTH host AND cwd (the
  // registry key includes cwd). `cwd` is selected so the (host+cwd) binding is explicit
  // here even though uuid already encodes it; it is never used to route ELSEWHERE.
  const conn = await prisma.daemonConnection.findFirst({
    where: { uuid: session.originConnectionUuid, companyUuid },
    select: { status: true, lastSeenAt: true, cwd: true },
  });
  const online =
    conn != null &&
    conn.status === "online" &&
    Date.now() - conn.lastSeenAt.getTime() <= STALE_THRESHOLD_MS;
  if (!online) {
    // Read-only: origin offline/stale, or the origin (host+cwd) row no longer exists.
    // NEVER route to another connection / another cwd — that would resume against the
    // wrong working directory (`No conversation found`).
    throw new SessionReadOnlyError(session.originConnectionUuid);
  }
  return session.originConnectionUuid;
}

/**
 * Send refused: the session was registered by `chorus agents run` but no daemon connection
 * for its agent + host serves its launch cwd yet (D5 lazy origin binding). It becomes
 * sendable once a matching connection registers (or reports the cwd as discovered).
 */
export class SessionUnboundError extends Error {
  readonly code = "session_unbound";
  constructor() {
    super(
      "This conversation is not yet bound to a daemon: no Chorus daemon is running for this " +
        "agent on its origin machine and directory. Start a daemon there to continue it.",
    );
    this.name = "SessionUnboundError";
  }
}

/**
 * Send refused: the session's backend resume identity could not be established (the user
 * passed their own resume flag, or the backend session id was not discovered), so the daemon
 * could not continue the same conversation. Stored on `DaemonSession.continuable`.
 */
export class SessionNotContinuableError extends Error {
  readonly code = "session_not_continuable";
  constructor() {
    super(
      "This conversation cannot be continued from Chorus: its agent backend session could " +
        "not be identified when it was started from the terminal.",
    );
    this.name = "SessionNotContinuableError";
  }
}

// ===== CLI lease: expiry, CLI-turn end and queued-turn drain (cli-agent-session-sync D4) =====
//
// There is deliberately NO server timer. An expired lease is acted on by three idempotent
// triggers: (1) the CLI's explicit release, (2) the origin daemon's connection heartbeat
// (`sweepExpiredCliLeasesForConnection`), (3) a lazy check on session read / instruction
// send / pending-turns backfill (`drainExpiredCliLeases`). Each claims the lease with ONE
// conditional `updateMany` (holder + expiry fenced), so concurrent triggers drain once.

type CliLeaseRow = CliLeaseFields & { uuid: string };

/**
 * End the session's running `cli_session` turns (guarded on `running`, so a repeat is a no-op);
 * the first claimed turn gets `usage`, which is also added to the session totals.
 */
export async function endCliTurn(
  sessionUuid: string,
  now: Date = new Date(),
  usage: TokenUsage | null = null,
): Promise<TurnView[]> {
  const running = await prisma.daemonSessionTurn.findMany({
    where: { sessionUuid, trigger: CLI_SESSION_TRIGGER, status: "running" },
    select: { uuid: true },
  });
  if (running.length === 0) return [];
  const ended: TurnView[] = [];
  let pendingUsage = usage;
  for (const { uuid } of running) {
    const where = { uuid, trigger: CLI_SESSION_TRIGGER, status: "running" };
    const plainClaim = async () =>
      (await prisma.daemonSessionTurn.updateMany({ where, data: { status: "ended", endedAt: now } })).count > 0;
    let claimed: boolean;
    if (pendingUsage) {
      const turnUsage = pendingUsage;
      try {
        // Claim and roll up together so a lost claim (a repeat release) adds nothing.
        claimed = await prisma.$transaction(async (tx) => {
          const result = await tx.daemonSessionTurn.updateMany({
            where,
            data: { status: "ended", endedAt: now, usage: turnUsage as unknown as Prisma.InputJsonValue },
          });
          if (result.count === 0) return false;
          await tx.daemonSession.update({ where: { uuid: sessionUuid }, data: sessionTokenIncrement(turnUsage) });
          return true;
        });
      } catch (err) {
        // Usage must never block a release: end the turn without it.
        const { default: logger } = await import("@/lib/logger");
        logger.warn({ sessionUuid, error: err instanceof Error ? err.message : String(err) },
          "endCliTurn: storing usage failed; ending the CLI turn without it");
        pendingUsage = null;
        claimed = await plainClaim();
      }
    } else {
      claimed = await plainClaim();
    }
    if (!claimed) continue;
    pendingUsage = null;
    const row = await prisma.daemonSessionTurn.findUnique({ where: { uuid } });
    if (row) ended.push(toTurnView(row));
  }
  if (ended.length === 0) return ended;
  const session = await prisma.daemonSession.findUnique({
    where: { uuid: sessionUuid },
    select: {
      companyUuid: true, directIdeaUuid: true, agentUuid: true, originConnectionUuid: true,
      agent: { select: { ownerUuid: true } },
    },
  });
  if (session) {
    for (const turn of ended) {
      publishTranscriptEvent({
        companyUuid: session.companyUuid, sessionUuid, trigger: "turn_status_changed", turn, messages: [],
      });
      publishSessionActivityEvent({
        type: "session_ended", companyUuid: session.companyUuid, sessionUuid, activityUuid: turn.uuid,
        directIdeaUuid: session.directIdeaUuid, agentUuid: session.agentUuid,
        originConnectionUuid: session.originConnectionUuid, agentOwnerUuid: session.agent?.ownerUuid ?? null,
      });
    }
  }
  return ended;
}

/** `interruptedReason` of a queued turn retired because its session cannot be continued. */
export const NOT_CONTINUABLE_INTERRUPT_REASON = "session_not_continuable" as const;

/**
 * Retire the queued `human_instruction` turns of a NOT-continuable session: the backend
 * resume identity was never established, so delivering them would run each instruction in a
 * brand-new backend conversation with no context. They are settled `interrupted` with reason
 * `session_not_continuable` (a server-side terminal write, like `research_stage_changed`) so
 * the conversation reads honestly, and each change is published live. Returns the uuids.
 */
export async function retireNotContinuableQueuedTurns(
  companyUuid: string,
  sessionUuid: string,
  now: Date = new Date(),
): Promise<string[]> {
  const pending = await prisma.daemonSessionTurn.findMany({
    where: { sessionUuid, status: "pending", trigger: "human_instruction", session: { companyUuid } },
    orderBy: { seq: "asc" },
  });
  const retired: string[] = [];
  for (const row of pending) {
    const claimed = await prisma.daemonSessionTurn.updateMany({
      where: { uuid: row.uuid, status: "pending" },
      data: { status: "interrupted", interruptedReason: NOT_CONTINUABLE_INTERRUPT_REASON, endedAt: now },
    });
    if (claimed.count === 0) continue;
    retired.push(row.uuid);
    publishTranscriptEvent({
      companyUuid, sessionUuid, trigger: "turn_status_changed", messages: [],
      turn: toTurnView({ ...row, status: "interrupted", interruptedReason: NOT_CONTINUABLE_INTERRUPT_REASON, endedAt: now }),
    });
  }
  return retired;
}

/**
 * Deliver a session's queued (pending, daemon-owned) turns to its origin daemon connection —
 * the drain half of D4, shared by EVERY trigger (release, expiry sweep, lazy check, lazy
 * bind). A no-op (returns []) when the session is unbound, still leased, or its origin is
 * offline: those turns simply stay `pending` and the daemon's reconnect backfill delivers
 * them later. A NOT-continuable session never delivers — its queued instructions are retired
 * (`retireNotContinuableQueuedTurns`). When the origin is online, each pending turn is claimed
 * with a conditional `drainedAt` stamp and only the claimer pings it (the same precise
 * `deliver_turn` a live send emits, oldest first), so concurrent triggers deliver once; the
 * daemon's per-session wake queue coalesces them like back-to-back live sends. No pending
 * turns → nothing is woken. Returns the turn uuids pinged.
 */
export async function drainQueuedTurns(
  companyUuid: string,
  sessionUuid: string,
  now: Date = new Date(),
): Promise<string[]> {
  const session = await prisma.daemonSession.findFirst({
    where: { uuid: sessionUuid, companyUuid },
    select: {
      originConnectionUuid: true, runtimeCwd: true, cliLeaseHolder: true, cliLeaseExpiresAt: true, continuable: true,
    },
  });
  if (!session || isCliLeased(session, now)) return [];
  if (session.continuable === false) {
    await retireNotContinuableQueuedTurns(companyUuid, sessionUuid, now);
    return [];
  }
  if (!session.originConnectionUuid) return [];
  const pending = await prisma.daemonSessionTurn.findMany({
    where: { sessionUuid, status: "pending", drainedAt: null, ...DAEMON_OWNED_TURN },
    orderBy: { seq: "asc" },
    select: { uuid: true, wakeTargetConnectionUuid: true, wakeRuntimeCwd: true },
  });
  if (pending.length === 0) return [];
  const origin = await prisma.daemonConnection.findFirst({
    where: { uuid: session.originConnectionUuid, companyUuid },
    select: { status: true, lastSeenAt: true },
  });
  const online = origin != null && origin.status === "online" &&
    now.getTime() - origin.lastSeenAt.getTime() <= STALE_THRESHOLD_MS;
  if (!online) return [];
  const delivered: string[] = [];
  for (const turn of pending) {
    // Per-turn claim: a racing drain (e.g. a lazy bind against a release) loses here.
    const claimed = await prisma.daemonSessionTurn.updateMany({
      where: { uuid: turn.uuid, status: "pending", drainedAt: null },
      data: { drainedAt: now },
    });
    if (claimed.count === 0) continue;
    const target = turn.wakeTargetConnectionUuid ?? session.originConnectionUuid;
    const runtimeCwd = turn.wakeTargetConnectionUuid ? turn.wakeRuntimeCwd : session.runtimeCwd;
    try {
      dispatchControl({
        companyUuid, targetConnectionUuid: target, command: "deliver_turn", turnUuid: turn.uuid,
        ...(runtimeCwd ? { runtimeCwd } : {}),
      });
      delivered.push(turn.uuid);
    } catch (err) {
      const { default: logger } = await import("@/lib/logger");
      logger.warn({ err, sessionUuid, turnUuid: turn.uuid }, "CLI drain deliver_turn ping failed; reconnect backfill will recover it");
    }
  }
  return delivered;
}

/**
 * Claim an EXPIRED CLI lease (conditional clear fenced on holder AND expiry ≤ now), end the
 * CLI turn and drain. Returns true only for the single trigger that won the claim — a
 * concurrent sweep / lazy check / renewal makes this a no-op (idempotent, delivers once).
 */
export async function expireCliLeaseAndDrain(
  companyUuid: string,
  sessionUuid: string,
  leaseHolder: string,
  now: Date = new Date(),
): Promise<boolean> {
  const claimed = await prisma.daemonSession.updateMany({
    where: { uuid: sessionUuid, companyUuid, cliLeaseHolder: leaseHolder, cliLeaseExpiresAt: { lte: now } },
    data: { cliLeaseHolder: null, cliLeaseExpiresAt: null },
  });
  if (claimed.count === 0) return false;
  await endCliTurn(sessionUuid, now);
  await drainQueuedTurns(companyUuid, sessionUuid, now);
  return true;
}

/**
 * D4 lazy check over already-loaded session rows: every row whose lease has expired is
 * claimed + drained. Best-effort end to end — a failure is logged and never breaks the read
 * / send / backfill hosting it. Returns how many leases this call released.
 */
export async function drainExpiredCliLeases(
  companyUuid: string,
  sessions: Array<Partial<CliLeaseRow> & { uuid: string }>,
  now: Date = new Date(),
): Promise<number> {
  let released = 0;
  try {
    for (const s of sessions) {
      const lease = { cliLeaseHolder: s.cliLeaseHolder ?? null, cliLeaseExpiresAt: s.cliLeaseExpiresAt ?? null };
      if (!hasExpiredCliLease(lease, now)) continue;
      if (await expireCliLeaseAndDrain(companyUuid, s.uuid, lease.cliLeaseHolder as string, now)) released += 1;
    }
  } catch (err) {
    const { default: logger } = await import("@/lib/logger");
    logger.error({ err, companyUuid }, "Lazy CLI lease expiry failed (caller continues)");
  }
  return released;
}

/**
 * D4 trigger 2: on each daemon connection heartbeat, sweep expired CLI leases of the
 * sessions BOUND to that connection (draining only matters when the origin daemon is online,
 * and an online daemon heartbeats continuously). Bounded per call; best-effort.
 */
export async function sweepExpiredCliLeasesForConnection(
  companyUuid: string,
  connectionUuid: string,
  now: Date = new Date(),
): Promise<number> {
  try {
    const expired = await prisma.daemonSession.findMany({
      where: {
        companyUuid, originConnectionUuid: connectionUuid,
        cliLeaseHolder: { not: null }, cliLeaseExpiresAt: { lte: now },
      },
      select: { uuid: true, cliLeaseHolder: true, cliLeaseExpiresAt: true },
      take: 50,
    });
    return await drainExpiredCliLeases(companyUuid, expired, now);
  } catch (err) {
    const { default: logger } = await import("@/lib/logger");
    logger.error({ err, companyUuid, connectionUuid }, "CLI lease heartbeat sweep failed");
    return 0;
  }
}

// ===== Transcript ingest (append, text-only, rolling-window) =====
//
// The per-turn transcript relay. Where `daemon-execution.service.reconcileSnapshot`
// treats its body as the AUTHORITATIVE full state (rows flip to `ended` when absent),
// transcript ingest has APPEND semantics: each call ADDS messages to a turn and never
// removes a message because it was absent from this call. The only removal is the
// rolling-window trim (oldest-first) once the session's retained count exceeds
// `MAX_TRANSCRIPT_MESSAGES_PER_SESSION` — done here in application code, not a
// migration. Only `user`/`assistant` text survives the filter; tool-call /
// tool-result / thinking content is dropped (not stored). After a successful append it
// publishes the `transcript_appended` trigger on the SAME `transcript:{sessionUuid}`
// channel the turn-create/turn-status-change triggers use (one channel per
// conversation), additive to the existing notification/presence/execution events.

/**
 * A single inbound transcript message from the daemon. `role` is constrained to the
 * persisted roles at the route's zod boundary; any other role (tool/thinking) is
 * filtered out by the service rather than reaching this type. `text` is the plain
 * message body — empty/blank text is dropped (no empty rows persisted).
 */
export interface InboundTranscriptMessage {
  role: TranscriptRole;
  text: string;
}

/**
 * Read projection of a persisted `DaemonTranscriptMessage`, ordered within a turn by
 * `seq`. Returned to a viewer (子3) and echoed back from the ingest so the caller can
 * confirm what landed. `createdAt` is an ISO-8601 string across the wire.
 */
export interface TranscriptMessageView {
  uuid: string;
  turnUuid: string;
  role: string; // user | assistant
  text: string;
  seq: number;
  createdAt: string; // ISO-8601
}

interface DaemonTranscriptMessageRow {
  uuid: string;
  turnUuid: string;
  role: string;
  text: string;
  seq: number;
  createdAt: Date;
}

function toTranscriptMessageView(row: DaemonTranscriptMessageRow): TranscriptMessageView {
  return {
    uuid: row.uuid,
    turnUuid: row.turnUuid,
    role: row.role,
    text: row.text,
    seq: row.seq,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Outcome of an attempted transcript append, so the route maps a precise status code.
 * `not_found` is the SINGLE negative verdict for every non-disclosure case — the turn
 * does not exist, the session does not exist, or either belongs to a different
 * agent/company — so the route returns one 404 without revealing another agent's
 * session/turn exists (mirrors `daemon-execution.service.connectionBelongsToAgent`).
 */
export type AppendTranscriptResult =
  | { ok: true; appended: number; stored: number; messages: TranscriptMessageView[] }
  | { ok: false; reason: "not_found" };

// Keep only persistable messages: a recognized `user`/`assistant` role AND non-blank
// text. Tool-call / tool-result / thinking entries (any other role) are dropped, as is
// an empty/whitespace-only body — text-only, no empty rows. The route's zod schema
// already constrains `role`, but this is the service-level backstop so the filtering
// invariant holds regardless of caller.
function filterPersistableMessages(
  messages: InboundTranscriptMessage[],
): InboundTranscriptMessage[] {
  return messages.filter(
    (m) =>
      (TRANSCRIPT_ROLES as readonly string[]).includes(m.role) &&
      typeof m.text === "string" &&
      m.text.trim().length > 0,
  );
}

// Bare-Idea reports from pre-recovery clients lack a purpose/turn identifier. Once
// scoped sessions exist, resolve across the owned Idea family rather than silently
// writing/advancing the Idea FIFO. Multiple matching purposes fail closed: entity T
// cannot distinguish task:T from review:task:T. Within one purpose FIFO is retained;
// attributable Idea reports without a scoped match keep the original mode/origin FIFO.
// Transcripts have no entity at all: only a unique running conversation (or a unique
// settled conversation for a late flush) is safe. Exact IDs bypass this compatibility
// resolver, and families without scoped sessions retain their original paths.
async function resolveLegacyIdeaTurn(params: {
  companyUuid: string;
  agentUuid: string;
  sessionId: string;
  connectionUuid?: string;
  status?: TurnStatus;
  entityType?: string | null;
  entityUuid?: string | null;
}): Promise<{ handled: false } | { handled: true; turnUuid: string | null }> {
  const sessions = await prisma.daemonSession.findMany({
    where: {
      companyUuid: params.companyUuid, agentUuid: params.agentUuid,
      directIdeaUuid: params.sessionId,
    },
    select: { uuid: true, sessionId: true },
  });
  const scoped = sessions.filter((session) => {
    const anchor = parseSessionAnchor(session.sessionId ?? "");
    return anchor.kind === "task" || anchor.kind === "review";
  });
  if (scoped.length === 0) return { handled: false };

  const candidates = sessions.filter((session) => {
    if (session.sessionId === params.sessionId) return true;
    return scoped.some((candidate) => candidate.uuid === session.uuid);
  });
  const turns = await prisma.daemonSessionTurn.findMany({
    where: {
      sessionUuid: { in: candidates.map((session) => session.uuid) },
      // D8: a daemon's bare-key report never resolves to a foreground CLI turn.
      ...DAEMON_OWNED_TURN,
      ...(params.status ? {
        // Dedicated operations must never be admitted through legacy purpose inference.
        AND: [NON_OPERATION_TURN],
        status: params.status === "running" ? "pending" : "running",
        OR: [{ wakeTargetConnectionUuid: null }, { wakeTargetConnectionUuid: params.connectionUuid }],
      } : { status: { in: ["running", "ended", "interrupted"] } }),
    },
    orderBy: { seq: "asc" },
    select: { uuid: true, sessionUuid: true, status: true, wakeContext: true },
  });
  let matching = turns;
  if (params.status) {
    if (!params.entityType || !params.entityUuid) return { handled: true, turnUuid: null };
    matching = turns.filter((turn) => {
      const session = candidates.find((candidate) => candidate.uuid === turn.sessionUuid)!;
      const anchor = parseSessionAnchor(session.sessionId ?? "", params.sessionId);
      const notification = parseWakeContext(turn.wakeContext)?.notification;
      const entityMatches = notification?.entityType === params.entityType && notification?.entityUuid === params.entityUuid;
      if (anchor.kind === "task" || anchor.kind === "review") {
        return anchor.entityType === params.entityType && anchor.entityUuid === params.entityUuid &&
          (!notification || entityMatches);
      }
      return entityMatches || (!notification && params.entityType === "idea" && params.entityUuid === params.sessionId);
    });
    const scopedMatches = matching.filter((turn) => scoped.some((session) => session.uuid === turn.sessionUuid));
    if (scopedMatches.length === 0) {
      // Do not select an Idea turn using the scoped-purpose filter above: legacy
      // Idea FIFO may include research and operations according to client mode and
      // origin. Defer attributable Idea reports to that unchanged path, even when
      // no ordinary Idea turn is available (e.g. the research turn alone is running).
      if (matching.length > 0 || (params.entityType === "idea" && params.entityUuid === params.sessionId)) {
        return { handled: false };
      }
      return { handled: true, turnUuid: null };
    }
    matching = scopedMatches;
  } else {
    const running = turns.filter((turn) => turn.status === "running");
    // Pending siblings do not steal output from the conversation producing it.
    matching = running.length > 0 ? running : turns;
  }
  const sessionUuids = new Set(matching.map((turn) => turn.sessionUuid));
  if (sessionUuids.size !== 1) return { handled: true, turnUuid: null };
  return { handled: true, turnUuid: params.status || matching[0].status === "running"
    ? matching[0].uuid : matching[matching.length - 1].uuid };
}

/**
 * Append transcript messages to one turn of a session the authenticated agent owns.
 *
 * Resolution: EXACTLY one of `turnUuid` / `sessionId` identifies the target turn —
 *  - `turnUuid` appends to that specific turn (the daemon's normal path: it knows the
 *    turn it is executing), after verifying the turn's session belongs to the agent
 *    within its company; or
 *  - `sessionId` (the conversation business key — `directIdeaUuid` or the ad-hoc uuid,
 *    NOT the session's `uuid`) resolves the agent's `(agentUuid, sessionId)` session
 *    and appends to its running turn, falling back to its most-recent turn.
 *    Bare Idea keys with scoped conversations use resolveLegacyIdeaTurn instead.
 * Every negative case (unknown turn/session, foreign agent, cross-company, or a session
 * with no turn yet) yields the SAME `not_found` so the route is non-disclosing.
 *
 * Append semantics: messages are filtered to `user`/`assistant` text, then inserted
 * with a monotonic per-turn `seq` (max existing + 1, in order). Nothing is removed for
 * being absent from this call.
 *
 * Rolling-window trim: after insert, if the SESSION's total retained message count
 * exceeds `MAX_TRANSCRIPT_MESSAGES_PER_SESSION`, the oldest messages (across the
 * session's turns, ordered by createdAt then seq) are deleted back to the cap — in
 * application code. No migration mutates data.
 *
 * On success it publishes the `transcript_appended` trigger on
 * `transcript:{sessionUuid}` carrying the turn view, so a 子3 viewer patches that turn
 * live. A query/write failure propagates (no silent swallow): a lost transcript append
 * loses conversation history. An all-filtered (no persistable messages) call is a
 * success that appends 0 and does NOT emit (no change to show).
 */
export async function appendTranscriptMessages(params: {
  companyUuid: string;
  agentUuid: string;
  turnUuid?: string | null;
  sessionId?: string | null;
  messages: InboundTranscriptMessage[];
}): Promise<AppendTranscriptResult> {
  if (!params.turnUuid && params.sessionId) {
    const resolved = await resolveLegacyIdeaTurn({ ...params, sessionId: params.sessionId });
    if (resolved.handled) {
      if (!resolved.turnUuid) return { ok: false, reason: "not_found" };
      return appendTranscriptMessages({ ...params, turnUuid: resolved.turnUuid });
    }
  }
  // Resolve the target turn under the caller's ownership scope. Both paths fence on
  // the authenticated company + agent so a turn/session of another agent (or another
  // company) is indistinguishable from a non-existent one.
  let turn: { uuid: string; sessionUuid: string } | null = null;

  if (params.turnUuid) {
    // turnUuid path: the turn must exist AND its session must belong to this agent in
    // this company. A single owner-scoped query over the relation enforces both.
    const row = await prisma.daemonSessionTurn.findFirst({
      where: {
        uuid: params.turnUuid,
        session: { agentUuid: params.agentUuid, companyUuid: params.companyUuid },
      },
      select: { uuid: true, sessionUuid: true },
    });
    turn = row;
  } else if (params.sessionId) {
    // sessionId path: resolve the agent's own session by the (agentUuid, sessionId)
    // business key, then target its most-recent turn.
    const session = await prisma.daemonSession.findFirst({
      where: {
        agentUuid: params.agentUuid,
        companyUuid: params.companyUuid,
        sessionId: params.sessionId,
      },
      select: { uuid: true },
    });
    if (session) {
      // Attach transcript to the turn actively producing output — the `running` turn —
      // rather than the highest-seq turn. Under the per-session WakeQueue at most one
      // turn runs at a time, so this is unambiguous; targeting most-recent seq could
      // mis-attach a running turn's output to a newer `pending` turn created mid-run
      // (the transcript variant of the advanceTurnForWake fix). Fall back to the most-
      // recent turn when none is `running` (e.g. a late flush just after the turn ended),
      // so trailing lines still land on the turn they belong to.
      // D8: business-key attribution is the daemon's path; a foreground CLI turn (which the
      // CLI addresses by exact `turnUuid`) is excluded so daemon output never lands on it.
      const running = await prisma.daemonSessionTurn.findFirst({
        where: { sessionUuid: session.uuid, status: "running", ...DAEMON_OWNED_TURN },
        orderBy: { seq: "asc" },
        select: { uuid: true, sessionUuid: true },
      });
      turn =
        running ??
        (await prisma.daemonSessionTurn.findFirst({
          where: { sessionUuid: session.uuid, ...DAEMON_OWNED_TURN },
          orderBy: { seq: "desc" },
          select: { uuid: true, sessionUuid: true },
        }));
    }
  }

  if (!turn) return { ok: false, reason: "not_found" }; // non-disclosure 404

  const sessionUuid = turn.sessionUuid;

  // Text-only filter: drop tool/thinking and empty bodies. An all-dropped upload is a
  // valid no-op append (success, 0 appended) — it must not 4xx.
  const persistable = filterPersistableMessages(params.messages);

  let appendedViews: TranscriptMessageView[] = [];
  if (persistable.length > 0) {
    // Monotonic per-turn seq = max(existing) + 1, then increment per message so a
    // multi-message batch keeps insertion order within the turn.
    const last = await prisma.daemonTranscriptMessage.findFirst({
      where: { turnUuid: turn.uuid },
      orderBy: { seq: "desc" },
      select: { seq: true },
    });
    let nextSeq = (last?.seq ?? 0) + 1;

    const created: DaemonTranscriptMessageRow[] = [];
    for (const msg of persistable) {
      const row = await prisma.daemonTranscriptMessage.create({
        data: {
          turnUuid: turn.uuid,
          role: msg.role,
          text: msg.text,
          seq: nextSeq,
        },
      });
      created.push(row);
      nextSeq += 1;
    }
    appendedViews = created.map(toTranscriptMessageView);

    // Rolling-window trim, in application code (no migration). Count the session's
    // retained messages across all its turns; if over the cap, delete the oldest
    // (createdAt asc, then seq asc as a stable tiebreak) back down to the cap.
    await trimSessionTranscript(sessionUuid);
  }

  const stored = await prisma.daemonTranscriptMessage.count({
    where: { turn: { sessionUuid } },
  });

  // Publish trigger (3): transcript appended — only when something actually changed,
  // so a no-op (all-filtered) call does not wake viewers for nothing.
  if (appendedViews.length > 0) {
    const turnRow = await prisma.daemonSessionTurn.findUnique({
      where: { uuid: turn.uuid },
    });
    const session = await prisma.daemonSession.findUnique({
      where: { uuid: sessionUuid },
      select: { companyUuid: true },
    });
    if (turnRow) {
      publishTranscriptEvent({
        companyUuid: session?.companyUuid ?? params.companyUuid,
        sessionUuid,
        trigger: "transcript_appended",
        turn: toTurnView(turnRow),
        // Carry the appended message tail on the wire so a viewer patches the turn's
        // message list live without re-fetching the open session (the round-trip the
        // Tech Design's Risks section prefers to avoid). These are the SAME
        // `TranscriptMessageView`s already produced above (`toTranscriptMessageView`) —
        // no new message shape, and identical to what the read route returns.
        messages: appendedViews,
      });
    }
  }

  return { ok: true, appended: appendedViews.length, stored, messages: appendedViews };
}

/**
 * Trim a session's transcript to the rolling-window cap. Counts the messages retained
 * across ALL of the session's turns; if the count exceeds
 * `MAX_TRANSCRIPT_MESSAGES_PER_SESSION`, deletes the oldest overflow (ordered by
 * createdAt asc, then seq asc for a stable tiebreak within the same timestamp) so the
 * retained count returns to exactly the cap. Application-code trim — there is NO
 * data-mutating migration. A no-op when already within the cap. companyUuid-agnostic
 * (the session uuid already scopes it); a query/write failure propagates.
 */
async function trimSessionTranscript(sessionUuid: string): Promise<void> {
  const total = await prisma.daemonTranscriptMessage.count({
    where: { turn: { sessionUuid } },
  });
  const overflow = total - MAX_TRANSCRIPT_MESSAGES_PER_SESSION;
  if (overflow <= 0) return;

  // Oldest `overflow` messages across the session's turns. Tiebreak on the globally-
  // monotonic autoincrement `id`, NOT the per-turn `seq` (which resets to 1 each turn):
  // two messages in different turns can share a `createdAt` millisecond, and a per-turn
  // seq tiebreak could then delete a newer turn's message before an older turn's. `id`
  // is insertion-monotonic across the whole table, making oldest-first deterministic.
  const oldest = await prisma.daemonTranscriptMessage.findMany({
    where: { turn: { sessionUuid } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: overflow,
    select: { uuid: true },
  });
  if (oldest.length === 0) return;
  await prisma.daemonTranscriptMessage.deleteMany({
    where: { uuid: { in: oldest.map((m) => m.uuid) } },
  });
}

// ===== Daemon-driven turn advance (by session business key) =====
//
// The daemon advances a turn's lifecycle (`pending → running → ended`) over a REST
// write surface — it does NOT know the server-side `turnUuid`. Instead it identifies
// the turn the SAME way the transcript ingest's `sessionId` path does: by the agent's
// `(agentUuid, sessionId)` session business key (`sessionId` = the `directIdeaUuid`
// for an idea-anchored session, or the entity uuid for an ad-hoc one — exactly the
// deterministic Claude session anchor the daemon already computes in `waker.wake`).
// The most-recent turn (highest `seq`) of that session is the one being executed.
//
// This composes (never reimplements) `advanceTurn`, so the strict
// `pending → running → ended` ordering and the `turn_status_changed` SSE publish are
// enforced in the single chokepoint. The only addition here is RESOLUTION — finding
// the right turn from a business key the daemon owns — plus stamping the weak
// `executionUuid` link (resolved from the live `DaemonExecution` row for
// `(connection, entity)`) when the caller supplies an entity, so the conversation turn
// and the execution snapshot row are linked without the daemon needing to learn the
// server-generated execution uuid.

/**
 * Outcome of a daemon-driven turn advance, so the route maps a precise status code.
 * `not_found` is the SINGLE non-disclosure verdict (no session for this agent, or the
 * session has no turn yet) — the route returns one 404 without revealing whether
 * another agent's session exists, mirroring the transcript ingest.
 */
export type AdvanceTurnForWakeResult =
  | { ok: true; turn: TurnView }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "backend_session_conflict" }
  | { ok: false; reason: "invalid_operation_payload" }
  | { ok: false; reason: "invalid_transition"; from: string; to: string };

/**
 * Advance the most-recent turn of the agent's `(agentUuid, sessionId)` session to
 * `status`, scoped to the authenticated agent within its company. Resolution mirrors
 * `appendTranscriptMessages`' sessionId path (own session → its highest-`seq` turn);
 * a session that does not resolve for this agent, or that has no turn yet, yields
 * `not_found` (non-disclosure). The transition itself goes through `advanceTurn`, so
 * an illegal transition surfaces as `invalid_transition` (the route maps it to a 409)
 * rather than silently succeeding.
 *
 * When `entityType`/`entityUuid` are supplied AND the live `DaemonExecution` row for
 * `(companyUuid, connectionUuid, entity)` resolves, its uuid is stamped onto the turn
 * as the weak `executionUuid` link — recorded WITHOUT touching execution-state
 * reconcile semantics. `startedAt` defaults to the transition time on the `running`
 * edge and `endedAt` on either terminal edge (`ended`/`interrupted`) — the daemon's
 * spawn/exit/stop moment — unless the caller passes explicit timestamps.
 * `interruptedReason` is passed through to `advanceTurn` (persisted only on the
 * → interrupted edge). A query/write failure propagates (no swallow): a lost
 * transition would strand a turn's lifecycle.
 */
/**
 * Resolve the session business key a CONTROL command should settle, for the one caller
 * that has an entity key rather than a session id (`POST /api/daemon/control`).
 *
 * `sessionId === entityUuid` is an identity for a modern idea-anchored session and for an
 * ad-hoc `daemon_session`, but NOT for a LEGACY residual session, whose business key is
 * `${ideaUuid}::${connectionUuid}` (fix-daemon-conversation-split-cwd-agent). The client
 * derives `idea:<ideaUuid>` for both shapes — it healed the `::` away — so settling
 * `sessionId = entityUuid` blindly can address a DIFFERENT, modern session that merely
 * shares the idea uuid: it would clear an unrelated turn and leave the legacy one running.
 *
 * Candidates are therefore the exact-key session plus any legacy `${entityUuid}::…`
 * session ORIGINATING on the targeted connection, and the winner is decided by evidence:
 * the candidate that actually holds a `running` turn. Zero candidates with a running turn
 * → null (nothing to settle). More than one → null: the command is ambiguous and guessing
 * would write to the wrong conversation. Both cases are the caller's no-op.
 *
 * Read-only. Returns the session's `sessionId`, never a uuid.
 */
export async function resolveControlSessionId(params: {
  companyUuid: string;
  agentUuid: string;
  connectionUuid: string;
  entityUuid: string;
  sessionId?: string;
}): Promise<{ sessionId: string | null; ambiguous: boolean }> {
  if (params.sessionId) {
    const session = await prisma.daemonSession.findFirst({
      where: { companyUuid: params.companyUuid, agentUuid: params.agentUuid, sessionId: params.sessionId },
      select: { sessionId: true },
    });
    return { sessionId: session?.sessionId ?? null, ambiguous: false };
  }
  const candidates = await prisma.daemonSession.findMany({
    where: {
      companyUuid: params.companyUuid,
      agentUuid: params.agentUuid,
      OR: [
        { sessionId: params.entityUuid },
        {
          sessionId: { startsWith: `${params.entityUuid}::` },
          originConnectionUuid: params.connectionUuid,
        },
      ],
    },
    select: { uuid: true, sessionId: true },
  });
  if (candidates.length === 0) return { sessionId: null, ambiguous: false };
  if (candidates.length === 1) return { sessionId: candidates[0].sessionId, ambiguous: false };

  const running = await prisma.daemonSessionTurn.findMany({
    // D8: a CLI run's turn is not interruptible daemon state — never a control candidate.
    where: { sessionUuid: { in: candidates.map((c) => c.uuid) }, status: "running", ...DAEMON_OWNED_TURN },
    select: { sessionUuid: true },
    distinct: ["sessionUuid"],
  });
  if (running.length === 0) return { sessionId: null, ambiguous: false };
  if (running.length > 1) return { sessionId: null, ambiguous: true };
  const winner = candidates.find((c) => c.uuid === running[0].sessionUuid);
  return { sessionId: winner?.sessionId ?? null, ambiguous: false };
}

export async function advanceTurnForWake(params: {
  companyUuid: string;
  agentUuid: string;
  connectionUuid: string;
  sessionId: string;
  // The HTTP boundary always negotiates this. Default preserves internal callers.
  researchMode?: "isolated" | "legacy";
  operationProtocol?: boolean;
  turnUuid?: string | null;
  wakeRecoveryProtocol?: 1;
  turnUuids?: string[];
  admissionUuid?: string;
  backendSessionId?: string | null;
  status: TurnStatus;
  entityType?: string | null;
  entityUuid?: string | null;
  startedAt?: Date | null;
  endedAt?: Date | null;
  interruptedReason?: string | null;
  // Transcript-relay failure annotation forwarded from the daemon's exit-path report
  // (fix #444 follow-up). Persisted on the terminal edge only.
  relayError?: string | null;
  wakeError?: WakeError | null;
  // Per-turn token usage forwarded from the daemon's exit-path report (daemon-token-usage).
  // Persisted verbatim on the terminal edge only; ignored on → running.
  usage?: TokenUsage | null;
  // Number of same-session wakes the daemon coalesced into THIS one batch (daemon-wake-
  // coalescing). Reported on the running-transition; defaults to 1 (a single, non-coalesced
  // wake → no settlement, byte-identical to the pre-coalescing path). When > 1, after the
  // oldest pending turn advances to `running`, the next `coalescedCount − 1` pending turns of
  // the same session (by ascending seq) are settled to `merged` — see below.
  coalescedCount?: number;
}): Promise<AdvanceTurnForWakeResult> {
  if (params.wakeRecoveryProtocol === 1) return advanceExactWake(params);
  if (!params.turnUuid) {
    const resolved = await resolveLegacyIdeaTurn(params);
    if (resolved.handled) {
      if (!resolved.turnUuid) return { ok: false, reason: "not_found" };
      return advanceTurnForWake({ ...params, turnUuid: resolved.turnUuid });
    }
  }
  // Resolve the agent's OWN session by its business key (company + agent fenced).
  const session = await prisma.daemonSession.findFirst({
    where: {
      agentUuid: params.agentUuid,
      companyUuid: params.companyUuid,
      // The reported business key stays a fence. An old daemon reports the bare Idea
      // key for an anchored wake, so with an exact turn UUID the key may also be the
      // anchored session's direct Idea; any other key never matches.
      ...(params.turnUuid
        ? { turns: { some: { uuid: params.turnUuid } },
            OR: [{ sessionId: params.sessionId }, { directIdeaUuid: params.sessionId }] }
        : { sessionId: params.sessionId }),
    },
    select: {
      uuid: true, originConnectionUuid: true, sessionId: true,
      cliLeaseHolder: true, cliLeaseExpiresAt: true,
    },
  });
  if (!session) return { ok: false, reason: "not_found" }; // non-disclosure 404
  // isCliLeased admission gate (defense in depth behind the delivery gates): while a
  // foreground CLI holds the conversation no pending turn may start on a daemon — it stays
  // queued and is drained on release/expiry. Refused before any write.
  if (params.status === "running" && isCliLeased(session)) {
    return { ok: false, reason: "invalid_transition", from: "cli_leased", to: params.status };
  }

  // New daemons correlate terminal reports to the exact turn UUID returned by their
  // →running report. Older daemons omit it and retain status-based FIFO resolution:
  // Isolated mode excludes Research from FIFO; legacy mode retains ordinary FIFO
  // and coalescing so older clients can acknowledge the turns they actually execute.
  //   • → running     : the OLDEST still-`pending` turn (the next queued wake to start).
  //   • → ended       : the `running` turn (the one whose subprocess just exited).
  //   • → interrupted : the `running` turn too (the one whose subprocess was stopped —
  //                     both terminal edges leave from the same state).
  const isolateOperations = params.operationProtocol === true;
  const isolateResearch = isolateOperations || params.researchMode !== "legacy";
  const originFence = {
    companyUuid: params.companyUuid, agentUuid: params.agentUuid, originConnectionUuid: params.connectionUuid,
  };
  // Recheck origin in SQL, including settlement, if the session is repointed after
  // the initial read. Ordinary reports from an older origin keep their existing behavior.
  const originCompatible = { OR: [NON_OPERATION_TURN, { session: originFence }] };
  const operationFilter = isolateOperations || session.originConnectionUuid !== params.connectionUuid
    ? NON_OPERATION_TURN : isolateResearch
      ? { AND: [NON_RESEARCH_TURN, originCompatible] } : originCompatible;
  const legacyDeliveryFilter = { OR: [
    { wakeTargetConnectionUuid: null }, { wakeTargetConnectionUuid: params.connectionUuid },
  ] };
  // D8: every FIFO resolution (→running pick, →ended/interrupted running pick, coalesced
  // settlement) excludes the foreground CLI turn.
  const fifoFilter = { AND: [operationFilter, legacyDeliveryFilter, DAEMON_OWNED_TURN] };
  const fromStatus =
    params.status === "running"
      ? "pending"
      : params.status === "ended" || params.status === "interrupted"
        ? "running"
        : null;
  const turn = await prisma.daemonSessionTurn.findFirst({
    where: params.turnUuid
      ? { uuid: params.turnUuid, sessionUuid: session.uuid, ...legacyDeliveryFilter, ...DAEMON_OWNED_TURN }
      : {
          sessionUuid: session.uuid,
          ...(fromStatus ? { status: fromStatus } : {}),
          ...fifoFilter,
        },
    // Oldest-first so a `→running` advance picks up the next queued turn in FIFO order.
    orderBy: { seq: "asc" },
  });
  if (!turn) return { ok: false, reason: "not_found" };

  const isResearch = isResearchTurn(turn);
  const isOperation = isOperationTrigger(turn.trigger);
  const isolated = (isResearch && isolateResearch) || (isOperation && isolateOperations);
  if (isResearch || isOperation) {
    if (isolated && !params.turnUuid) return { ok: false, reason: "not_found" };
    const origin = await prisma.daemonSession.findFirst({
      where: { uuid: session.uuid, companyUuid: params.companyUuid, agentUuid: params.agentUuid },
      select: { originConnectionUuid: true },
    });
    if (origin?.originConnectionUuid !== params.connectionUuid) {
      return { ok: false, reason: "not_found" };
    }
    if (isolated && (params.coalescedCount ?? 1) !== 1) {
      return { ok: false, reason: "invalid_transition", from: turn.status, to: params.status };
    }
  }

  // Refuse duplicate admission before backend identity or any other state can change.
  if ((isResearch || isOperation) && params.status === "running" && turn.status !== "pending") {
    return { ok: false, reason: "invalid_transition", from: turn.status, to: params.status };
  }
  if (isOperation && params.status === "running") {
    const anchor = await prisma.daemonSession.findFirst({
      where: { uuid: session.uuid, companyUuid: params.companyUuid, agentUuid: params.agentUuid },
      select: { directIdeaUuid: true },
    });
    const idea = anchor?.directIdeaUuid ? await prisma.idea.findFirst({
      where: { uuid: anchor.directIdeaUuid, companyUuid: params.companyUuid }, select: { projectUuid: true },
    }) : null;
    try {
      validateOperationPayload(turn.trigger, turn.operationPayload, {
        directIdeaUuid: anchor?.directIdeaUuid ?? null, projectUuid: idea?.projectUuid ?? null,
      });
    } catch {
      return { ok: false, reason: "invalid_operation_payload" };
    }
  }

  const pendingOperationAbort = (isResearch || isOperation) && !!params.turnUuid && turn.status === "pending" &&
    params.status === "interrupted" &&
    (params.interruptedReason === "crash" || params.interruptedReason === "invalid_path" || params.interruptedReason === "user") &&
    !params.backendSessionId && !turn.backendSessionId &&
    (params.coalescedCount ?? 1) === 1 && params.usage == null;
  // Reject pending terminal reports before any backend binding can mutate state.
  if (turn.status === "pending" &&
    (params.status === "ended" || params.status === "interrupted") && !pendingOperationAbort) {
    return { ok: false, reason: "invalid_transition", from: turn.status, to: params.status };
  }

  const isTerminal = params.status === "ended" || params.status === "interrupted";
  // A correlated retry can address an already-terminal row after the original 2xx was
  // lost. Return the existing projection without calling advanceTurn, so usage rollups,
  // timestamps, and SSE side effects are not applied twice. A different backend ID is a
  // genuine same-turn conflict; a different terminal status remains invalid.
  if (params.turnUuid && isTerminal && turn.status === params.status) {
    if (
      (turn.backendSessionId ?? null) !== (params.backendSessionId ?? null)
    ) {
      return { ok: false, reason: "backend_session_conflict" };
    }
    return { ok: true, turn: toTurnView(turn) };
  }

  if (params.backendSessionId && !isResearch && !isOperation) {
    // Ordinary reports retain their compatibility path. Operations bind both
    // identities inside advanceTurn's status-claim transaction below.
    // The turn is the conflict authority. First assignment and an identical repeat
    // succeed atomically; a different ID on this exact turn cannot overwrite it.
    const bound = await prisma.daemonSessionTurn.updateMany({
      where: {
        uuid: turn.uuid,
        OR: [
          { backendSessionId: null },
          { backendSessionId: params.backendSessionId },
        ],
      },
      data: { backendSessionId: params.backendSessionId },
    });
    if (bound.count === 0) {
      return { ok: false, reason: "backend_session_conflict" };
    }

    await prisma.daemonSession.updateMany({
      where: {
        uuid: session.uuid,
        OR: [{ backendSessionId: null }, { backendSessionId: params.sessionId }],
      },
      data: { backendSessionId: params.backendSessionId },
    });
  }

  // Weak executionUuid link: resolve the live DaemonExecution row for this
  // connection + entity (when the caller named one). Recorded on the turn without
  // altering execution-state reconcile semantics. A missing row is fine — the link is
  // optional and a queued/ended execution may simply not be present.
  let executionUuid: string | null | undefined;
  if (params.entityType && params.entityUuid) {
    const execution = await prisma.daemonExecution.findFirst({
      where: {
        companyUuid: params.companyUuid,
        connectionUuid: params.connectionUuid,
        entityType: params.entityType,
        entityUuid: params.entityUuid,
        sessionId: executionSessionId(session.sessionId ?? params.sessionId),
      },
      select: { uuid: true },
    });
    executionUuid = execution?.uuid ?? null;
  }

  // Default the lifecycle timestamps to the transition moment for the matching edge,
  // unless the caller passed explicit ones.
  const now = new Date();
  const startedAt =
    params.startedAt !== undefined
      ? params.startedAt
      : params.status === "running"
        ? now
        : undefined;
  const endedAt =
    params.endedAt !== undefined
      ? params.endedAt
      : params.status === "ended" || params.status === "interrupted"
        ? now
        : undefined;

  const result = await advanceTurn(turn.uuid, params.status, {
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(endedAt !== undefined ? { endedAt } : {}),
    ...(executionUuid !== undefined ? { executionUuid } : {}),
    ...(params.interruptedReason !== undefined
      ? { interruptedReason: params.interruptedReason }
      : {}),
    ...(params.relayError !== undefined ? { relayError: params.relayError } : {}),
    ...(params.wakeError !== undefined ? { wakeError: params.wakeError } : {}),
    ...(params.usage !== undefined ? { usage: params.usage } : {}),
    expectedStatus: turn.status as TurnStatus,
    ...((isResearch || isOperation) ? { originFence, backendSessionId: params.backendSessionId } : {}),
    ...(pendingOperationAbort ? { [OPERATION_LAUNCH_ABORT]: true as const } : {}),
  });

  if (!result.ok) {
    if (result.reason === "not_found") return { ok: false, reason: "not_found" };
    if (result.reason === "backend_session_conflict") return { ok: false, reason: "backend_session_conflict" };
    if (params.turnUuid && isTerminal) {
      const latest = await prisma.daemonSessionTurn.findFirst({
        where: { uuid: params.turnUuid, sessionUuid: session.uuid },
      });
      if (
        latest &&
        latest.status === params.status &&
        (latest.backendSessionId ?? null) === (params.backendSessionId ?? null)
      ) {
        return { ok: true, turn: toTurnView(latest) };
      }
      if (
        latest &&
        latest.status === params.status &&
        (latest.backendSessionId ?? null) !== (params.backendSessionId ?? null)
      ) {
        return { ok: false, reason: "backend_session_conflict" };
      }
    }
    return { ok: false, reason: "invalid_transition", from: result.from, to: result.to };
  }

  // ── Coalesced-away pending-turn settlement (daemon-wake-coalescing) ────────────────────
  // The daemon merges the wakes that piled up during the previous turn into ONE batch and
  // reports how many it coalesced (`coalescedCount = N`). We have JUST advanced the OLDEST
  // pending turn (seq `turn.seq`) to `running`; the remaining N−1 turns of that same batch
  // are the NEXT N−1 pending turns allowed by this client mode (isolated mode skips
  // Research; legacy mode includes it) by ascending seq. Settle them to
  // the terminal `merged` status so they do not linger `pending` and re-dispatch as duplicate
  // wakes on reconnect (`getPendingTurnsForConnection` filters `status = "pending"`).
  //
  // Race-safety: the daemon drains its per-key queue FIFO and the server assigns `seq`
  // monotonically in arrival order, so "the N oldest pending turns" IS the coalesced batch.
  // A notification that arrives AFTER the drain has a higher seq beyond the first N — the
  // `take: N−1` cap never selects it, so it correctly survives for the next batch. The
  // `seq > turn.seq` fence + same-session scope also guarantee the running turn itself and
  // every OTHER session are never touched. `coalescedCount` defaults to 1 → no settlement,
  // byte-identical to the pre-coalescing single-wake path.
  const coalescedCount = params.coalescedCount ?? 1;
  if (params.status === "running" && coalescedCount > 1) {
    const superseded = await prisma.daemonSessionTurn.findMany({
      where: {
        sessionUuid: session.uuid,
        status: "pending",
        seq: { gt: turn.seq },
        ...fifoFilter,
      },
      orderBy: { seq: "asc" },
      take: coalescedCount - 1,
    });
    if (superseded.length > 0) {
      await prisma.daemonSessionTurn.updateMany({
        where: { uuid: { in: superseded.map((t) => t.uuid) }, status: "pending", ...fifoFilter },
        data: { status: MERGED_TURN_STATUS },
      });
      // ── Live convergence (daemon-merged-turn-transcript) ───────────────────────────────
      // The settlement above is a raw `updateMany`, so — unlike EVERY other turn transition,
      // which routes through `advanceTurn` and publishes a `turn_status_changed` event
      // (see the emit near the top of this file) — it emits NOTHING. A viewer watching the
      // session live therefore keeps its in-memory copy of these turns stuck at their last
      // `pending` (`turn_created`) state until a manual refetch re-reads them as `merged`.
      // Emit one `turn_status_changed` per settled turn on the existing
      // `transcript:{sessionUuid}` channel so a live viewer's `applyTranscriptEvent` flips
      // it pending→merged and the front-end collapse rendering applies without a reload. We
      // just wrote `MERGED_TURN_STATUS` to these rows, so project the view with that status
      // (avoids a second read). This reuses the existing `TranscriptEvent` shape and
      // `publishTranscriptEvent` — NO new field, NO migration. `coalescedCount === 1` never
      // enters this block, so the single-wake path stays byte-identical (no extra emit).
      for (const row of superseded) {
        publishTranscriptEvent({
          companyUuid: params.companyUuid,
          sessionUuid: session.uuid,
          trigger: "turn_status_changed",
          turn: toTurnView({ ...row, status: MERGED_TURN_STATUS }),
          // No messages changed on a settlement — empty tail (always-array contract).
          messages: [],
        });
      }
    }
  }

  return { ok: true, turn: result.turn };
}

// ===== Backfill read: unstarted (pending) turns for a connection's sessions =====

/**
 * A pending turn surfaced to the daemon's reconnect-backfill, with just enough to
 * RE-DERIVE the wake from the turn table (the canonical source) rather than from a
 * possibly-lost notification ping. Carries the session's business key + idea anchor so
 * the daemon can re-key the wake on the same `(agent, session)` lane the live path
 * uses, plus the `trigger`/`promptText` so a `human_instruction` re-runs with its
 * canonical free-text body.
 */
/**
 * `promptText` of a server-created `resume` continuation turn (POST /api/daemon/resume,
 * turn-gated clients only). WIRE CONTRACT: pending-turn replay maps these exact strings
 * back to `resumedFrom` (see `resumeView`), and resume turns already stored carry them.
 * Changing a value would make stored crash turns replay as user resumes — add a new entry
 * and keep the old one in `RESUME_TURN_REASON_BY_TEXT` instead.
 */
export const RESUME_TURN_PROMPT_TEXT = {
  user: "Resumed after an interrupt.",
  crash: "Resumed after the previous run exited abnormally.",
} as const;

const RESUME_TURN_REASON_BY_TEXT: ReadonlyMap<string, "user" | "crash"> = new Map([
  [RESUME_TURN_PROMPT_TEXT.user, "user"],
  [RESUME_TURN_PROMPT_TEXT.crash, "crash"],
]);

/**
 * Create the pending `resume` continuation turn for a turn-gated client, linked to the
 * execution it resumes. Older still-pending resume turns of the session are settled as
 * `merged` first (superseded), so at most one resume turn is ever pending per session and
 * none is left behind for a later FIFO admission to pick up.
 */
export async function createResumeTurn(params: {
  sessionUuid: string;
  executionUuid: string;
  resumedFrom: "user" | "crash";
}): Promise<TurnView> {
  const superseded = await prisma.daemonSessionTurn.findMany({
    where: { sessionUuid: params.sessionUuid, trigger: "resume", status: "pending" },
  });
  if (superseded.length > 0) {
    await prisma.daemonSessionTurn.updateMany({
      where: { uuid: { in: superseded.map((t) => t.uuid) }, status: "pending" },
      data: { status: MERGED_TURN_STATUS },
    });
    const session = await prisma.daemonSession.findUnique({
      where: { uuid: params.sessionUuid },
      select: { companyUuid: true },
    });
    // Same live convergence as coalesced turns: a raw updateMany emits nothing on its own.
    if (session) {
      for (const row of superseded) {
        publishTranscriptEvent({
          companyUuid: session.companyUuid,
          sessionUuid: params.sessionUuid,
          trigger: "turn_status_changed",
          turn: toTurnView({ ...row, status: MERGED_TURN_STATUS }),
          messages: [],
        });
      }
    }
  }
  return createPendingTurn({
    sessionUuid: params.sessionUuid,
    trigger: "resume",
    executionUuid: params.executionUuid,
    promptText: RESUME_TURN_PROMPT_TEXT[params.resumedFrom],
  });
}

class ExactWakeConflict extends Error {}

async function advanceExactWake(params: Parameters<typeof advanceTurnForWake>[0]): Promise<AdvanceTurnForWakeResult> {
  const conflict = (from = "admission_conflict"): AdvanceTurnForWakeResult => ({
    ok: false, reason: "invalid_transition", from, to: params.status,
  });
  if (!params.turnUuid || !params.admissionUuid ||
    !["running", "ended", "interrupted"].includes(params.status)) return conflict();
  const requested = params.turnUuids;
  if (params.status === "running" && !requested) return conflict();
  if (requested && (!requested.length ||
    new Set(requested).size !== requested.length || !requested.includes(params.turnUuid))) return conflict();
  const changed: TurnView[] = [];
  let activity: Parameters<typeof publishSessionActivityEvent>[0] | undefined;
  let result: AdvanceTurnForWakeResult;
  try {
    result = await prisma.$transaction(async (tx): Promise<AdvanceTurnForWakeResult> => {
      const fence = {
        companyUuid: params.companyUuid, agentUuid: params.agentUuid,
      };
      const sessions = await tx.$queryRaw<Array<{ uuid: string }>>`
        SELECT "uuid" FROM "DaemonSession"
        WHERE "companyUuid" = ${params.companyUuid} AND "agentUuid" = ${params.agentUuid}
          AND "uuid" IN (SELECT "sessionUuid" FROM "DaemonSessionTurn" WHERE "uuid" = ${params.turnUuid})
          AND ("sessionId" = ${params.sessionId} OR "directIdeaUuid" = ${params.sessionId})
        FOR UPDATE`;
      if (!sessions.length) return { ok: false, reason: "not_found" };
      const session = await tx.daemonSession.findFirst({
        where: { uuid: sessions[0].uuid, ...fence }, include: { agent: { select: { ownerUuid: true } } },
      });
      const connection = await tx.daemonConnection.findFirst({
        where: { uuid: params.connectionUuid, companyUuid: params.companyUuid, agentUuid: params.agentUuid },
        select: { uuid: true },
      });
      if (!session || !connection) return { ok: false, reason: "not_found" };
      // isCliLeased admission gate: no exact admission while the CLI holds the session.
      if (params.status === "running" && isCliLeased(session)) return conflict("cli_leased");
      const primary = await tx.daemonSessionTurn.findFirst({ where: { uuid: params.turnUuid!, sessionUuid: session.uuid } });
      if (!primary) return { ok: false, reason: "not_found" };
      const stored = primary.admissionTurnUuids;
      const members = requested ?? (Array.isArray(stored) && stored.every((value) => typeof value === "string") ? stored as string[] : []);
      if (!members.length || !members.includes(primary.uuid)) return conflict();
      const rows = await tx.daemonSessionTurn.findMany({ where: { uuid: { in: members }, sessionUuid: session.uuid } });
      if (rows.length !== members.length) return { ok: false, reason: "not_found" };
      // D8: a daemon can never admit, merge or terminate the foreground CLI turn.
      if (rows.some((row) => !isDaemonOwnedTurn(row))) return { ok: false, reason: "not_found" };
      for (const row of rows) {
        if (params.status === "running" && (row.wakeTargetConnectionUuid ?? session.originConnectionUuid) !== params.connectionUuid) {
          return { ok: false, reason: "not_found" };
        }
        if (!await canAgentReceiveSessionTurn(params.companyUuid, params.agentUuid, { ...row, session }, tx)) {
          return { ok: false, reason: "not_found" };
        }
      }
      if (primary.admissionUuid) {
        if (primary.admissionConnectionUuid !== params.connectionUuid) return { ok: false, reason: "not_found" };
        if (primary.admissionUuid !== params.admissionUuid || JSON.stringify(stored) !== JSON.stringify(members) ||
          rows.some((row) => row.uuid !== primary.uuid && row.status !== MERGED_TURN_STATUS)) return conflict();
        if ((primary.backendSessionId ?? null) !== (params.backendSessionId ?? null) &&
          !(primary.status === "running" && params.status !== "running" && !primary.backendSessionId)) {
          return { ok: false, reason: "backend_session_conflict" };
        }
        if (params.status === "running") {
          return primary.status === "running" ? { ok: true, turn: toTurnView(primary) } : conflict(primary.status);
        }
        if (primary.status === params.status) return { ok: true, turn: toTurnView(primary) };
        if (primary.status !== "running") return conflict(primary.status);
      } else {
        if (params.status !== "running" || rows.some((row) => row.status !== "pending" || row.admissionUuid)) return conflict(primary.status);
        const isolated = rows.some((row) => isResearchTurn(row) || isOperationTrigger(row.trigger));
        if (isolated && rows.length !== 1) return conflict();
        if (isOperationTrigger(primary.trigger)) {
          const idea = session.directIdeaUuid ? await tx.idea.findFirst({
            where: { uuid: session.directIdeaUuid, companyUuid: params.companyUuid }, select: { projectUuid: true },
          }) : null;
          try {
            validateOperationPayload(primary.trigger, primary.operationPayload, {
              directIdeaUuid: session.directIdeaUuid, projectUuid: idea?.projectUuid ?? null,
            });
          } catch { return { ok: false, reason: "invalid_operation_payload" }; }
        }
        if (isResearchTurn(primary)) {
          if (!session.directIdeaUuid) return conflict();
          const idea = await tx.idea.findFirst({ where: { uuid: session.directIdeaUuid, companyUuid: params.companyUuid }, select: { projectUuid: true } });
          if (!idea) return conflict();
          await lockResearchProject(tx, params.companyUuid, idea.projectUuid);
          if (!(await getResearchEligibility(params.companyUuid, session.directIdeaUuid, tx)).eligible) return conflict("research_stage_changed");
        }
        if (primary.backendSessionId && primary.backendSessionId !== params.backendSessionId) {
          return { ok: false, reason: "backend_session_conflict" };
        }
      }
      const terminal = params.status !== "running";
      const wakeError = params.status === "interrupted" &&
        (params.interruptedReason === "crash" || params.interruptedReason === "invalid_path") ? normalizeWakeError(params.wakeError) : null;
      const execution = !terminal && params.entityType && params.entityUuid ? await tx.daemonExecution.findFirst({
        where: {
          companyUuid: params.companyUuid, connectionUuid: params.connectionUuid,
          entityType: params.entityType, entityUuid: params.entityUuid,
          sessionId: executionSessionId(session.sessionId),
        },
        select: { uuid: true },
      }) : null;
      const data: Prisma.DaemonSessionTurnUpdateManyMutationInput = terminal ? {
        status: params.status, endedAt: params.endedAt ?? new Date(),
        ...(params.backendSessionId ? { backendSessionId: params.backendSessionId } : {}),
        interruptedReason: params.status === "interrupted" ? params.interruptedReason ?? null : null,
        ...(params.relayError !== undefined ? { relayError: params.relayError } : {}),
        ...(wakeError ? { wakeError: wakeError as unknown as Prisma.InputJsonValue } : {}),
        ...(params.usage ? { usage: params.usage as unknown as Prisma.InputJsonValue } : {}),
      } : {
        status: "running", startedAt: params.startedAt ?? new Date(), admissionUuid: params.admissionUuid,
        admissionTurnUuids: members, admissionConnectionUuid: params.connectionUuid, backendSessionId: params.backendSessionId ?? null,
        ...(execution ? { executionUuid: execution.uuid } : {}),
      };
      const claimed = await tx.daemonSessionTurn.updateMany({
        where: { uuid: primary.uuid, sessionUuid: session.uuid, status: primary.status, session: fence }, data,
      });
      if (claimed.count !== 1) throw new ExactWakeConflict();
      if (!terminal) {
        const secondary = members.filter((uuid) => uuid !== primary.uuid);
        if (secondary.length) {
          const settled = await tx.daemonSessionTurn.updateMany({
            where: { uuid: { in: secondary }, sessionUuid: session.uuid, status: "pending", session: fence },
            data: { status: MERGED_TURN_STATUS },
          });
          if (settled.count !== secondary.length) throw new ExactWakeConflict();
          changed.push(...rows.filter((row) => secondary.includes(row.uuid)).map((row) => toTurnView({ ...row, status: MERGED_TURN_STATUS })));
        }
      } else if (params.usage) {
        await tx.daemonSession.update({ where: { uuid: session.uuid }, data: sessionTokenIncrement(params.usage) });
      }
      if (params.backendSessionId) await tx.daemonSession.updateMany({
        where: {
          uuid: session.uuid,
          OR: [{ backendSessionId: null }, { backendSessionId: params.sessionId }],
        }, data: { backendSessionId: params.backendSessionId },
      });
      const updated = await tx.daemonSessionTurn.findUniqueOrThrow({ where: { uuid: primary.uuid } });
      const view = toTurnView(updated);
      changed.unshift(view);
      activity = {
        type: terminal ? "session_ended" : "session_started", companyUuid: params.companyUuid,
        sessionUuid: session.uuid, activityUuid: primary.uuid, directIdeaUuid: session.directIdeaUuid,
        agentUuid: session.agentUuid, originConnectionUuid: session.originConnectionUuid, agentOwnerUuid: session.agent?.ownerUuid ?? null,
      };
      return { ok: true, turn: view };
    }, { isolationLevel: "Serializable" });
  } catch (error) {
    if (error instanceof ExactWakeConflict || (typeof error === "object" && error !== null && "code" in error && error.code === "P2002")) return conflict();
    throw error;
  }
  if (result.ok) {
    for (const turn of changed) publishTranscriptEvent({ companyUuid: params.companyUuid, sessionUuid: turn.sessionUuid, trigger: "turn_status_changed", turn, messages: [] });
    if (activity) publishSessionActivityEvent(activity);
  }
  return result;
}

export interface PendingTurnView {
  wakeContext?: WakeContext | null;
  turnUuid: string;
  sessionUuid: string;
  sessionId: string;
  directIdeaUuid: string | null;
  runtimeCwd: string | null;
  seq: number;
  trigger: string;
  promptText: string | null;
  operationPayload?: unknown;
  // ISO-8601 creation time. The wake bridge creates a turn right after its Notification row,
  // so clients correlate a pending turn with the notification (and comment) that produced it.
  createdAt: string | null;
  // `resume` turns only: the resumed execution's entity and why it was interrupted, so a
  // client can replay a resume whose control event was lost or whose admission failed.
  resume?: { entityType: string; entityUuid: string; resumedFrom: "user" | "crash" };
}

interface TurnDeliveryAnchor {
  wakeContext?: unknown;
  sessionUuid: string;
  trigger: string;
  session: { sessionId: string; directIdeaUuid: string | null };
}

async function canAgentReceiveSessionTurn(
  companyUuid: string, agentUuid: string, turn: TurnDeliveryAnchor,
  db: SessionTransactionClient = prisma,
): Promise<boolean> {
  const actor = { type: "agent", uuid: agentUuid };
  if (turn.wakeContext != null) {
    const context = parseWakeContext(turn.wakeContext);
    if (!context || context.notification.recipientUuid !== agentUuid) return false;
    const notification = context.notification;
    if (notification.projectUuid) {
      const currentProject = await resolveEntityProjectUuid(companyUuid, notification.entityType, notification.entityUuid, db);
      if (!currentProject ||
        !await canActorAccessProject(companyUuid, actor, currentProject, "viewer", db) ||
        !await canActorAccessProject(companyUuid, actor, notification.projectUuid, "viewer", db)) return false;
    } else if (notification.action !== "human_instruction" || notification.entityType !== "daemon_session") {
      return false;
    }
  }
  if (turn.session.directIdeaUuid) {
    const projectUuid = await resolveEntityProjectUuid(companyUuid, "idea", turn.session.directIdeaUuid, db);
    return !!projectUuid && canActorAccessProject(companyUuid, actor, projectUuid, "viewer", db);
  }

  // No idea ancestor does not mean no project: standalone task/comment wakes
  // keep their originating entity UUID as the session key. Older per-connection
  // sessions append ::connectionUuid to that same key.
  const entityUuid = turn.session.sessionId?.split("::")[0];
  if (!entityUuid) return false;
  const projects = await Promise.all(
    ["task", "comment", "idea", "proposal", "document", "project"].map((type) =>
      resolveEntityProjectUuid(companyUuid, type, entityUuid, db)),
  );
  const projectUuids = [...new Set(projects.filter((uuid): uuid is string => !!uuid))];
  if (projectUuids.length) {
    return (await Promise.all(projectUuids.map((uuid) =>
      canActorAccessProject(companyUuid, actor, uuid, "viewer", db)))).every(Boolean);
  }

  // Autonomous turns always originate in project content; an unresolved or
  // deleted entity must not degrade to an ad-hoc conversation.
  if (turn.trigger !== "human_instruction") return false;
  const [projectNotification, autonomousTurn] = await Promise.all([
    db.notification.findFirst({
      where: {
        companyUuid, recipientType: "agent", recipientUuid: agentUuid,
        entityUuid, projectUuid: { not: "" },
      },
      select: { uuid: true },
    }),
    db.daemonSessionTurn.findFirst({
      where: {
        // A foreground CLI turn (D8) is not autonomous project provenance either.
        sessionUuid: turn.sessionUuid, trigger: { notIn: ["human_instruction", CLI_SESSION_TRIGGER] },
        session: { companyUuid, agentUuid },
      },
      select: { uuid: true },
    }),
  ]);
  // Human instructions with a server-generated key and no project history are
  // genuinely projectless. Existing notification/turn provenance also protects
  // follow-up instructions after a standalone entity has been deleted.
  return !projectNotification && !autonomousTurn;
}

// A persisted pending turn is not a permanent access grant. Live delivery and
// reconnect backfill must both resolve its current idea OR originating entity.
export async function canAgentReceiveTurn(companyUuid: string, agentUuid: string, turnUuid: string, connectionUuid?: string): Promise<boolean> {
  const turn = await prisma.daemonSessionTurn.findFirst({
    where: {
      uuid: turnUuid, ...DAEMON_OWNED_TURN,
      // isCliLeased delivery gate (SSE layer): a deliver_turn for a leased session is dropped.
      session: { companyUuid, agentUuid, ...notCliLeasedWhere(), continuable: true },
      ...(connectionUuid ? wakeTargetFilter(connectionUuid) : {}),
    },
    select: {
      sessionUuid: true, trigger: true, wakeContext: true,
      session: { select: { sessionId: true, directIdeaUuid: true } },
    },
  });
  return !!turn && canAgentReceiveSessionTurn(companyUuid, agentUuid, turn);
}

export async function getWakeRecoveryDelivery(companyUuid: string, agentUuid: string, connectionUuid: string, turnUuid: string) {
  const turn = await prisma.daemonSessionTurn.findFirst({
    where: {
      uuid: turnUuid, status: "pending", ...DAEMON_OWNED_TURN,
      // isCliLeased delivery gate (SSE layer): a leased session's queued turn is not delivered.
      session: { companyUuid, agentUuid, ...notCliLeasedWhere(), continuable: true },
      ...wakeTargetFilter(connectionUuid),
    },
    select: { uuid: true, sessionUuid: true, trigger: true, wakeContext: true, wakeTargetConnectionUuid: true, wakeRuntimeCwd: true, session: { select: { sessionId: true, directIdeaUuid: true, runtimeCwd: true } } },
  });
  if (!turn || !await canAgentReceiveSessionTurn(companyUuid, agentUuid, turn)) return null;
  const wakeContext = parseWakeContext(turn.wakeContext);
  return { turnUuid: turn.uuid, wakeContext, ...(wakeContext ? { notificationUuid: wakeContext.notificationUuid } : {}), runtimeCwd: turn.wakeTargetConnectionUuid ? turn.wakeRuntimeCwd : turn.session.runtimeCwd, targetConnectionUuid: connectionUuid };
}

function wakeTargetFilter(connectionUuid: string): Prisma.DaemonSessionTurnWhereInput {
  return { OR: [
    { wakeTargetConnectionUuid: connectionUuid },
    { wakeTargetConnectionUuid: null, session: { originConnectionUuid: connectionUuid } },
  ] };
}

/**
 * List the UNSTARTED (`status = "pending"`) turns of every session whose origin is the
 * given connection, for the authenticated agent within its company. This is the
 * reconnect-backfill source of truth: a lost delivery ping never loses an instruction,
 * because the turn was persisted at the notification chokepoint before/at notification
 * creation and is re-derived HERE from the turn table — NOT from notifications.
 *
 * Scoped to the caller's OWN sessions (`agentUuid === actorUuid`) AND pinned to the
 * sessions this connection OWNS (`originConnectionUuid === connectionUuid`) — exactly
 * the origin-pinning the continuation rule enforces: a daemon only ever re-runs turns
 * for sessions whose on-disk transcript lives on its cwd/machine. Ordered oldest-first
 * (`session.createdAt`, then turn `seq`) so a re-run respects arrival order. A READ
 * that does NOT swallow — a query failure propagates.
 */
export async function getPendingTurnsForConnection(params: {
  companyUuid: string;
  agentUuid: string;
  connectionUuid: string;
  operationProtocol?: boolean;
  wakeRecoveryProtocol?: 1;
}): Promise<PendingTurnView[]> {
  // D4 lazy check: release expired CLI leases of sessions bound to this connection first,
  // so their queued turns are part of THIS backfill rather than waiting for a heartbeat.
  const now = new Date();
  await sweepExpiredCliLeasesForConnection(params.companyUuid, params.connectionUuid, now);
  const rows = await prisma.daemonSessionTurn.findMany({
    where: {
      status: "pending",
      ...DAEMON_OWNED_TURN,
      session: {
        companyUuid: params.companyUuid,
        agentUuid: params.agentUuid,
        // isCliLeased backfill gate: a leased session's queued turns stay pending.
        ...notCliLeasedWhere(now),
        // A not-continuable session's queued turns never reach a daemon (they are retired).
        continuable: true,
      },
      ...wakeTargetFilter(params.connectionUuid),
      // A swarm attempt is useless (and its credential unavailable) to a client that
      // does not speak the payload protocol: never hand it out without it.
      // (AND: DAEMON_OWNED_TURN already constrains `trigger`.)
      ...(params.operationProtocol ? {} : { AND: [{ trigger: { not: SWARM_WORKER_TRIGGER } }] }),
    },
    orderBy: [{ session: { createdAt: "asc" } }, { seq: "asc" }],
    select: {
      uuid: true,
      sessionUuid: true,
      seq: true,
      trigger: true,
      promptText: true,
      operationPayload: true,
      wakeContext: true,
      wakeTargetConnectionUuid: true,
      wakeRuntimeCwd: true,
      executionUuid: true,
      createdAt: true,
      session: { select: { sessionId: true, directIdeaUuid: true, runtimeCwd: true } },
    },
  });
  const resumeExecutionUuids = rows
    .filter((r) => r.trigger === "resume" && r.executionUuid)
    .map((r) => r.executionUuid as string);
  const resumeEntities = new Map<string, { entityType: string; entityUuid: string }>();
  if (resumeExecutionUuids.length > 0) {
    const executions = await prisma.daemonExecution.findMany({
      where: { companyUuid: params.companyUuid, uuid: { in: resumeExecutionUuids } },
      select: { uuid: true, entityType: true, entityUuid: true },
    });
    for (const e of executions) resumeEntities.set(e.uuid, { entityType: e.entityType, entityUuid: e.entityUuid });
  }

  const deliverable = [];
  const accessBySession = new Map<string, Promise<boolean>>();
  for (const row of rows) {
    const key = row.wakeContext != null ? row.uuid : `${row.sessionUuid}:${row.trigger}`;
    if (!accessBySession.has(key)) {
      accessBySession.set(key, canAgentReceiveSessionTurn(params.companyUuid, params.agentUuid, row));
    }
    if (!await accessBySession.get(key)) continue;
    if (isResearchTurn(row) &&
      (!row.session.directIdeaUuid || !await recheckResearchTurn(params.companyUuid, row.session.directIdeaUuid, row.uuid))) {
      await publishResearchRetirement(params.companyUuid, row.uuid);
      continue;
    }
    deliverable.push(row);
  }
  return deliverable.map((r) => ({
    turnUuid: r.uuid,
    ...(params.wakeRecoveryProtocol === 1 ? { wakeContext: parseWakeContext(r.wakeContext) } : {}),
    sessionUuid: r.sessionUuid,
    sessionId: r.session.sessionId,
    directIdeaUuid: r.session.directIdeaUuid,
    runtimeCwd: r.wakeTargetConnectionUuid ? r.wakeRuntimeCwd : r.session.runtimeCwd,
    seq: r.seq,
    trigger: !params.operationProtocol && isOperationTrigger(r.trigger) ? "human_instruction" : r.trigger,
    ...(params.operationProtocol ? { operationPayload: r.operationPayload ?? null } : {}),
    promptText: r.promptText,
    createdAt: r.createdAt ? new Date(r.createdAt).toISOString() : null,
    ...resumeView(r, resumeEntities),
  }));
}

function resumeView(
  r: { trigger: string; executionUuid: string | null; promptText: string | null },
  entities: Map<string, { entityType: string; entityUuid: string }>,
): Pick<PendingTurnView, "resume"> {
  const entity = r.trigger === "resume" && r.executionUuid ? entities.get(r.executionUuid) : undefined;
  if (!entity) return {};
  const resumedFrom = RESUME_TURN_REASON_BY_TEXT.get(r.promptText ?? "") ?? "user";
  return { resume: { ...entity, resumedFrom } };
}
