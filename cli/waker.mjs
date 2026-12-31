// cli/waker.mjs
// Executes a single wake: resolve the event to its idea attribution, derive the
// business anchor and agent-scoped backend identity, build the --mcp-config, spawn
// the configured headless agent, and
// fire the (no-op) upload hooks. The WakeQueue schedules these per DIRECT idea so
// two wakes for the same idea never run concurrently against the same session.
//
// TWO-ID CONTRACT (do not conflate): the session is anchored on the DIRECT idea
// for Chorus attribution, while the execution snapshot
// reports the ROOT idea (for the observability UI). Both ids come from one lineage
// resolution and are threaded SEPARATELY — the root reported in the snapshot is
// the server-resolved root, NEVER re-derived from the (direct-idea) serialization
// key.
//
// Module contract (design.md): Waker.wakeBatch(notifications, key, attribution) →
// Promise<void> runs ONE coalesced turn for a batch of same-session notifications
// (add-daemon-wake-coalescing); Waker.wake(n, key, attribution) is a thin wrapper =
// wakeBatch([n], ...) so a batch of one is byte-identical to the pre-coalescing single
// wake. A failure is logged and swallowed — it must never crash the daemon
// (no-silent-errors: visible log, no throw).

import { randomUUID } from "node:crypto";
import { deliveryRequest, deliveryError } from "./delivery-request.mjs";
import { OPERATION_ACTIONS, isExactOperation, validateOperation } from "./operation.mjs";
import { buildBatchPrompt } from "./prompts.mjs";
import { writeMcpConfig } from "./mcp-config.mjs";
import { isNewSession, SESSION_CONFLICT_FAILURE } from "./claude-spawner.mjs";
import { backendSessionKey } from "./backend-session-identity.mjs";
import { killProcessTree, DEFAULT_SIGINT_TIMEOUT_MS } from "./process-killer.mjs";
import { createWakeError } from "./wake-error.mjs";
import { executionKey, parseScopedAnchor } from "./session-anchor.mjs";
import {
  SWARM_HEARTBEAT_INTERVAL_MS, SwarmPrepareError, classifyAttemptReport, classifySwarmExit,
  createBudgetProbe, prepareSwarmAttempt, readProcessIdentity, reportSwarmExit, swarmExitWakeError,
} from "./swarm-worker.mjs";

const NOOP_LOGGER = { info() {}, warn() {}, error() {} };
/** How long an interrupt for a not-yet-known swarm attempt is remembered (markSwarmCancelPending). */
const PENDING_SWARM_CANCEL_TTL_MS = 6 * 60 * 60 * 1000;
const PENDING_SWARM_CANCEL_MAX = 500;

export class Waker {
  /**
   * @param {{
   *   creds: { url: string, apiKey: string },
   *   lineage: { resolve: (event: any) => Promise<{ rootIdeaUuid: string|null, directIdeaUuid: string|null }> },
   *   spawner: { wakeErrorSource?: string, env?: object, creds?: {apiKey:string}, wake: (params: any) => Promise<{ sessionId: string, backendSessionId?: string|null, exitCode: number|null, isNew: boolean, failureClassification?: string, wakeError?: ReturnType<typeof import("./wake-error.mjs").createWakeError>|null }> },
   *   cwd?: string,  The connection/session-bound working directory this Waker serves; resolveCwd() is the single source the probe + spawn + resume use. `undefined` ⇒ the process default cwd (HARD-1 / single-path).
   *   validateRuntimeCwd?: (cwd: string) => Promise<{normalizedPath?: string}>,
   *   hooks?: import("./upload-hooks.mjs").UploadHooks,
   *   logger?: { info(m:string):void, warn(m:string):void, error(m:string):void },
   *   writeMcpConfigFn?: typeof writeMcpConfig,
   *   isNewSessionFn?: typeof isNewSession,  Injectable for tests (disk probe).
   *   reportInterrupt?: (entityType: string, entityUuid: string, reason: "user"|"crash") => Promise<void>,
   *     Injectable interrupt reporter (子3). Called when a wake's subprocess exits in
   *     an interrupted (user) or crashed (non-zero, no interrupt flag) state. Defaults
   *     to a no-op that logs — the daemon wires the REST reporter (interrupt-reporter.mjs).
   *   advanceTurn?: (params: { sessionId: string, turnUuid?: string|null, backendSessionId?: string|null, status: "running"|"ended"|"interrupted", entityType?: string|null, entityUuid?: string|null, interruptedReason?: "user"|"crash"|"shutdown"|"invalid_path", transcriptRelayError?: string|null, wakeError?: ReturnType<typeof import("./wake-error.mjs").createWakeError>|null, usage?: import("./upload-hooks.mjs").TokenUsage|null }) => Promise<import("./daemon-rest-client.mjs").DaemonRestResult|undefined>,
   *     Injectable turn-lifecycle reporter (子1 — daemon-session-conversation). Called
   *     on spawn (→ running) and on subprocess exit (→ ended on a clean exit, or
   *     → interrupted with the classified reason otherwise) to advance the server-side
   *     DaemonSessionTurn the notification chokepoint created (status `pending`). The
   *     server resolves the turn by the session business key (`sessionId`) and stamps
   *     the weak executionUuid link from entityType/entityUuid. Defaults to a no-op that
   *     logs — the daemon wires the REST reporter (turn-reporter.mjs).
   *   killer?: (child: any, opts: any) => Promise<any>,  Injectable kill escalation for
   *     interruptAll(); defaults to process-killer.killProcessTree (cross-platform).
   *   sigintTimeoutMs?: number,  Escalation window interruptAll passes the killer.
   * }} opts
   */
  constructor(opts) {
    this.creds = opts.creds;
    this.lineage = opts.lineage;
    this.spawner = opts.spawner;
    // Verbose per-wake logging (daemon-startup-output). Default: one compact
    // line per lifecycle event (arrival / session decision / completion).
    // When true, additional detail is emitted alongside those lines.
    this.verbose = opts.verbose ?? false;
    // The connection/session-bound working directory this Waker serves (T3 — 单
    // daemon 多路径引擎). A daemon process may run SEVERAL Wakers, one per declared
    // path, each pinned to its own cwd; the daemon process's OWN cwd never changes
    // (NFR-3). `opts.cwd` is that bound path; `undefined` (unspecified / old daemon /
    // single-path default) degrades to the process cwd via resolveCwd(). Stored raw
    // so resolveCwd() is the SINGLE place the process-default fallback is applied
    // (Module Contract 1 — one cwd source of truth, no scattered process.cwd()).
    this.cwd = opts.cwd;
    this.validateRuntimeCwd = opts.validateRuntimeCwd;
    this.hooks = opts.hooks;
    this.logger = opts.logger ?? NOOP_LOGGER;
    this.postComment = opts.postComment;
    this.onAdmissionCancelled = opts.onAdmissionCancelled ?? (() => {});
    this.onAdmissionRejected = opts.onAdmissionRejected ?? (() => {});
    this.getConnectionUuid = opts.getConnectionUuid;
    this.writeMcpConfigFn = opts.writeMcpConfigFn ?? writeMcpConfig;
    this.isNewSessionFn = opts.isNewSessionFn ?? isNewSession;
    // Interrupt reporter (子3): default no-op-with-log so a Waker built without one
    // (existing tests) keeps working; the daemon injects the REST reporter.
    this.reportInterrupt =
      opts.reportInterrupt ??
      (async (entityType, entityUuid, reason) => {
        this.logger.info(
          `[Chorus] (no reporter wired) would report ${entityType}:${entityUuid} interrupted (reason=${reason})`
        );
      });
    // Turn-lifecycle reporter (子1): default no-op-with-log so a Waker built without one
    // (existing tests) keeps working; the daemon injects the REST reporter
    // (turn-reporter.mjs). Advances the server-side turn pending→running on spawn and
    // running→ended on subprocess exit, identified by the session business key.
    this.advanceTurn =
      opts.advanceTurn ??
      (async ({ sessionId, status }) => {
        this.logger.info(
          `[Chorus] (no turn reporter wired) would advance turn for session ${sessionId} → ${status}`
        );
      });
    // Per-entity "interrupting" flags, set by the control handler the moment an
    // authorized interrupt is verified for a running child (markInterrupting). The
    // wake's exit path reads + clears it to decide reason=user vs reason=crash.
    /** @type {Set<string>} */
    this.interrupting = new Set();
    // Swarm attempts interrupted before this Waker knew them (the interrupt beat `received`
    // / markQueued): execKey → expiry ms. #wakeSwarm consumes the flag before prepare, so the
    // attempt is reported `interrupted` and never spawns. Bounded (TTL + size cap).
    /** @type {Map<string, number>} */
    this.pendingSwarmCancels = new Map();
    // Session/entity lanes whose deterministic Claude conflict survived the one-shot
    // resume fallback. Only a synthetic crash resume for the same lane is suppressed;
    // unrelated wakes continue, and a fresh human instruction clears the lane so one
    // new bounded recovery cycle is allowed. Daemon-local by design: construction
    // (including daemon restart) starts with an empty guard.
    /** @type {Set<string>} */
    this.deterministicConflictGuards = new Set();
    // Retry exact launch-abort reports after a network outage. These timers carry
    // delivery cleanup only; the existing server turn remains the lifecycle authority.
    this.operationRecoveryTimers = new Set();
    this.admissionController = new AbortController();
    // Daemon graceful-shutdown flag (fix-daemon-exit-orphan-running-turn). Set once
    // by interruptAll() and never cleared — a shutting-down Waker is on its way out.
    // The wake exit path reads it to report the TURN as interrupted(shutdown), and to
    // SUPPRESS the execution interrupt report (a shutdown-kill would otherwise read as
    // a dirty exit → sticky interrupted(crash) execution row that reconcileOffline
    // deliberately skips — stranded in the UI on every Ctrl-C).
    this.shuttingDown = false;
    // Injectable killer for interruptAll (defaults to the shared cross-platform
    // escalation; tests inject a spy). Kill logic itself stays in process-killer.mjs.
    this.killer = opts.killer ?? killProcessTree;
    this.sigintTimeoutMs = opts.sigintTimeoutMs ?? DEFAULT_SIGINT_TIMEOUT_MS;
    // Swarm worker execution (add-swarm-run-single-agent §3.7). Absent → this Waker cannot
    // run swarm attempts (the router then never hands it one).
    /** @type {null|{ rest: ReturnType<typeof import("./swarm-worker.mjs").createSwarmRestClient>, backend: string,
     *   store?: ReturnType<typeof import("./swarm-worker.mjs").createSwarmAttemptStore>, agentUuid?: string|null,
     *   permissionMode?: string, resolveReadonlyLevel?: () => Promise<string>, getCliVersion?: () => Promise<string|null>,
     *   prepareWorktree?: Function, heartbeatIntervalMs?: number, command?: string|null, sleep?: (ms:number)=>Promise<void>,
     *   onRunCompletionWake?: () => Promise<unknown>, readProcessIdentity?: (pid: number) => { startTime: string|null, bootId: string|null } }} */
    this.swarm = opts.swarm ?? null;

    // Per-resource execution registry — the source of truth for the execution
    // snapshot uploaded to the server. Keyed by `${entityType}:${entityUuid}`
    // (the wake-triggering notification's target resource), so a resource appears
    // at most once regardless of how many notifications target it. EVERY wake is
    // tracked — task, idea (@-mention / elaboration under an idea), proposal, and
    // document — not only task dispatches, so the server/UI can show "this daemon
    // is processing <resource>" for any wake. Each entry carries the rootIdeaUuid
    // the waker ALREADY resolved (reused, never re-walked) plus the daemon-side
    // status/startedAt.
    // The entry also holds the live `child` ChildProcess while RUNNING (子3) so the
    // control handler can target it for an interrupt. `child` is null while queued.
    // buildExecutionSnapshot() maps ONLY the serializable fields and NEVER emits
    // `child` — the handle stays daemon-local and never leaks onto the wire.
    // The entry also carries the `directIdeaUuid` the waker ALREADY resolved (the
    // entity's directly-attached idea — the same value used as the session anchor)
    // so the UI can match a conversation's execution by the DIRECT idea rather than
    // the root — surfacing a child idea's wake on the child conversation, not its
    // parent.
    /** @type {Map<string, { entityType: string, entityUuid: string, rootIdeaUuid: string|null, directIdeaUuid: string|null, status: "running"|"queued", startedAt: string|null, child: import("node:child_process").ChildProcess|null }>} */
    this.executions = new Map();
  }

  /**
   * The SINGLE source of truth for this Waker's working directory (Module Contract
   * 1 — 不变式安全 / cwd 事实源统一). transcript probing (new-vs-resume), spawn, and
   * resume ALL resolve cwd through here, so they can never diverge — a divergence
   * would make the on-disk transcript probe decide new-vs-resume against a different
   * directory than the one we spawn in (`claude --resume` is cwd-bound).
   *
   * Returns the connection/session-bound cwd when one was declared, else the daemon
   * process's own cwd. The process-default fallback lives ONLY here: `this.cwd` is
   * stored raw (possibly `undefined`) and `process.cwd()` is read at exactly this one
   * site — Module Contract 2's HARD-1 degrade path (an old daemon / unspecified cwd
   * behaves exactly as today, spawning at the process default). No other code in the
   * wake path reads `process.cwd()`.
   * @returns {string}
   */
  resolveCwd(runtimeCwd) {
    return runtimeCwd ?? this.cwd ?? process.cwd();
  }

  /**
   * Mark a running entity as INTERRUPTING (子3) — called by the control handler the
   * moment an authorized interrupt is verified, BEFORE the killer signals the child.
   * The wake's exit path reads this flag to report reason="user" (vs "crash"). Keyed
   * the same as the execution registry so a control event and a wake agree on the
   * entity. Idempotent; never throws.
   * @param {string} entityType @param {string} entityUuid
   */
  markInterrupting(entityType, entityUuid, sessionId = "") {
    const key = this.#execKey(entityType, entityUuid, sessionId);
    this.interrupting.add(key);
    const entry = this.executions.get(key);
    if (!entry?.child) entry?.cancelAdmission?.();
  }

  /**
   * Record an interrupt for a swarm attempt this Waker does not know yet (not queued, not
   * running): when its wake arrives it is reported `interrupted` and never spawned. The
   * attempt's session anchor (`swarm:<workerUuid>:<attempt>`) makes the key attempt-exact,
   * so a later attempt of the same worker is unaffected. Idempotent; never throws.
   */
  markSwarmCancelPending(entityType, entityUuid, sessionId = "") {
    const now = Date.now();
    for (const [k, expires] of this.pendingSwarmCancels) {
      if (expires <= now) this.pendingSwarmCancels.delete(k);
    }
    while (this.pendingSwarmCancels.size >= PENDING_SWARM_CANCEL_MAX) {
      this.pendingSwarmCancels.delete(this.pendingSwarmCancels.keys().next().value);
    }
    this.pendingSwarmCancels.set(this.#execKey(entityType, entityUuid, sessionId), now + PENDING_SWARM_CANCEL_TTL_MS);
  }

  #takePendingSwarmCancel(key) {
    const expires = this.pendingSwarmCancels.get(key);
    if (expires === undefined) return false;
    this.pendingSwarmCancels.delete(key);
    return expires > Date.now();
  }

  /**
   * Daemon graceful shutdown (fix-daemon-exit-orphan-running-turn): mark this Waker
   * SHUTTING DOWN and kill every live wake subprocess via the shared graceful
   * escalation (SIGINT → SIGKILL after `sigintTimeoutMs`). The in-flight wake()
   * promises then run their normal exit path, which — seeing `shuttingDown` —
   * reports each turn `interrupted(shutdown)` and suppresses the execution
   * interrupt report. Idempotent; never throws (a failed kill is logged and left
   * to the server-side offline reconcile as the backstop).
   *
   * Returns after the kill signals are DISPATCHED — completion of the subprocesses
   * (and their turn reports) is observed by awaiting the wake promises, which the
   * daemon's stop() does with a bounded cap.
   */
  interruptAll() {
    this.shuttingDown = true;
    this.cancelPendingAdmissions();
    for (const timer of this.operationRecoveryTimers) clearTimeout(timer);
    this.operationRecoveryTimers.clear();
    for (const [key, entry] of this.executions) {
      if (entry.status !== "running" || !entry.child) continue;
      try {
        Promise.resolve(
          this.killer(entry.child, { sigintTimeoutMs: this.sigintTimeoutMs, logger: this.logger }),
        ).catch((err) => {
          this.logger.warn(`[Chorus] shutdown: killProcessTree rejected for ${key}: ${err}`);
        });
      } catch (err) {
        this.logger.warn(`[Chorus] shutdown: kill dispatch failed for ${key}: ${err}`);
      }
    }
  }

  stop() {
    this.interruptAll();
  }

  cancelPendingAdmissions() {
    this.admissionController.abort();
    if (!this.shuttingDown) this.admissionController = new AbortController();
  }

  /** Recognized wake-triggering resource kinds the server's DaemonExecution accepts. */
  // `daemon_session` is the ad-hoc conversation's own execution entity (子3 follow-up):
  // an ad-hoc human_instruction wake has no task/idea/proposal/document behind it, so
  // its running/interrupted state is reported against the DaemonSession itself, keyed by
  // the session BUSINESS id (`sessionId`), not the agent-scoped backend resume id.
  static #EXECUTION_ENTITY_TYPES = new Set([
    "task",
    "idea",
    "proposal",
    "document",
    "daemon_session",
  ]);

  /**
   * Extract the resource an execution row keys on for this notification — its
   * `{ entityType, entityUuid }` — or null when the notification has no reportable
   * target (missing fields, or an entityType outside the recognized set). Every
   * recognized wake (task/idea/proposal/document) is reported, not only tasks.
   * @param {{ entityType?: string, entityUuid?: string }} notification
   * @returns {{ entityType: string, entityUuid: string }|null}
   */
  #entityOf(notification) {
    const anchor = parseScopedAnchor(notification?.sessionId);
    if (anchor) return { entityType: anchor.entityType, entityUuid: anchor.entityUuid };
    const { entityType, entityUuid } = notification ?? {};
    if (
      typeof entityType === "string" &&
      typeof entityUuid === "string" &&
      entityUuid.length > 0 &&
      Waker.#EXECUTION_ENTITY_TYPES.has(entityType)
    ) {
      return { entityType, entityUuid };
    }
    return null;
  }

  /** Registry key for a resource. */
  #execKey(entityType, entityUuid, sessionId = "") {
    return executionKey(entityType, entityUuid, sessionId);
  }

  /**
   * Build the current execution snapshot for upload: one entry per tracked
   * resource (running or queued), carrying entityType/entityUuid, the reused
   * rootIdeaUuid, and the daemon-side status/startedAt. Returns a fresh array each
   * call so the caller can't mutate internal state. Never throws.
   * @returns {Array<{ entityType: string, entityUuid: string, sessionId: string, rootIdeaUuid: string|null, directIdeaUuid: string|null, status: "running"|"queued", startedAt: string|null }>}
   */
  buildExecutionSnapshot() {
    // Swarm attempts are tracked here (so interrupt control reaches them) but reported
    // through their own SwarmAttempt state, never as a DaemonExecution row.
    return [...this.executions.values()].filter((e) => e.entityType !== "swarm_worker").map((e) => ({
      entityType: e.entityType,
      entityUuid: e.entityUuid,
      sessionId: e.sessionId ?? "",
      rootIdeaUuid: e.rootIdeaUuid,
      directIdeaUuid: e.directIdeaUuid,
      status: e.status,
      startedAt: e.startedAt,
    }));
  }

  /**
   * Record the wake's resource as QUEUED and emit a fresh snapshot. Called by the
   * router at enqueue time (before the wake runs), so the server sees the resource
   * waiting even while it sits behind a same-direct-idea wake. The rootIdeaUuid is
   * the SERVER-RESOLVED root from `attribution` (NOT sliced from `key`, which now
   * carries the direct idea) — the two-id contract. A notification with no
   * reportable resource (missing fields, or an entityType outside the recognized
   * task/idea/proposal/document set) is ignored. Never throws.
   * @param {{ entityType?: string, entityUuid?: string }} notification
   * @param {string} key  The serialization key from keyFor (idea:<direct> | entity:…).
   * @param {{ rootIdeaUuid?: string|null, directIdeaUuid?: string|null }} [attribution]
   *   Server-resolved ids: `rootIdeaUuid` → execution snapshot grouping; `directIdeaUuid`
   *   → the session anchor the UI matches a conversation's execution by. Both threaded
   *   from `attribution`, NEVER sliced from `key`.
   */
  markQueued(notification, key, attribution) {
    const entity = this.#entityOf(notification);
    if (!entity) return;
    const sessionId = parseScopedAnchor(notification.sessionId) ? notification.sessionId : "";
    const execKey = this.#execKey(entity.entityType, entity.entityUuid, sessionId);
    const rootIdeaUuid = attribution?.rootIdeaUuid ?? null;
    // The DIRECT idea (session anchor) the UI matches a conversation's execution by
    // — carried from the SAME server-resolved attribution as rootIdeaUuid, never
    // sliced from the key.
    const directIdeaUuid = attribution?.directIdeaUuid ?? null;
    const existing = this.executions.get(execKey);
    // Don't downgrade a running resource to queued if a duplicate dispatch
    // arrives while it's mid-wake; only (re)mark queued when not already running.
    if (existing && existing.status === "running") return;
    this.executions.set(execKey, {
      entityType: entity.entityType,
      entityUuid: entity.entityUuid,
      sessionId,
      rootIdeaUuid,
      directIdeaUuid,
      status: "queued",
      startedAt: existing?.startedAt ?? null,
      // Queued entries hold no live child yet — only the running entry does (子3).
      child: null,
    });
    this.#emitExecutionChange();
  }

  /** Fire-and-forget snapshot upload. Never throws into the wake path. */
  #emitExecutionChange() {
    try {
      this.hooks?.onExecutionChange?.();
    } catch (err) {
      this.logger.warn(`[Chorus] execution-change hook failed: ${err}`);
    }
  }

  /**
   * Resolve an event to its serialization key + idea attribution WITHOUT running
   * the wake. Used by the router to enqueue under the right key and to pass the
   * resolved root down to markQueued/wake (so the snapshot's root is never derived
   * from the key). The Chorus session anchor is the DIRECT idea;
   * falls back to a per-entity key when there's no direct idea (so unrelated
   * entities still get their own serial lane). One lineage resolution (cached).
   * @param {any} notification
   * @returns {Promise<{ key: string, rootIdeaUuid: string|null, directIdeaUuid: string|null }>}
   */
  async keyFor(notification) {
    const { rootIdeaUuid, directIdeaUuid } = await this.lineage.resolve(notification);
    const key = parseScopedAnchor(notification.sessionId)
      ? `session:${notification.sessionId}`
      : directIdeaUuid
        ? `idea:${directIdeaUuid}`
        : `entity:${notification.entityType}:${notification.entityUuid}`;
    return { key, rootIdeaUuid, directIdeaUuid };
  }

  /**
   * Run one wake. Never throws. Thin wrapper over {@link wakeBatch} with a batch of one,
   * so a single wake is byte-identical to the pre-coalescing behavior (prompt, execution
   * row, turn accounting, coalescedCount = 1).
   * @param {import("./prompts.mjs").NotificationDetail} notification
   * @param {string} key  The serialization key (from keyFor) — anchored on the direct idea.
   * @param {{ rootIdeaUuid?: string|null, directIdeaUuid?: string|null }} [attribution]
   */
  async wake(notification, key, attribution) {
    return this.wakeBatch([notification], key, attribution);
  }

  /**
   * Run ONE coalesced turn for a batch of same-session notifications
   * (add-daemon-wake-coalescing, Tech Design §C3). The WakeQueue drains all same-key
   * pending wakes and hands them here as one batch; this composes their single combined
   * prompt (buildBatchPrompt), spawns ONE subprocess (one `claude --resume <anchor>`), and
   * accounts for the whole thing as ONE running turn. Never throws.
   *
   * A batch of ONE is byte-identical to the pre-coalescing single wake: `buildBatchPrompt`
   * delegates to `buildPrompt`, the execution row + turn-advance carry the item's OWN
   * entity, and `coalescedCount = 1` (so the wire is unchanged).
   *
   * Execution snapshot (Q6): a coalesced batch (> 1) is anchored on the SESSION, so it emits
   * ONE running row synthesized from `attribution` — `idea:<directIdeaUuid>` (NOT necessarily
   * one of the merged items — a batch of mentions on child tasks A+B under idea D has no
   * `idea:D` item, yet the anchor IS `idea:D`), else the ad-hoc entity. Every drained/merged
   * resource is removed from the executions map so the server reconcile ends its queued row.
   *
   * @param {import("./prompts.mjs").NotificationDetail[]} notifications  Arrival-ordered batch.
   * @param {string} key  The serialization key (from keyFor) — shared by every item.
   * @param {{ rootIdeaUuid?: string|null, directIdeaUuid?: string|null }} [attribution]
   *   Server-resolved ids (shared across the batch — the key IS `idea:<directIdeaUuid>`, so
   *   all items carry the same ids). `rootIdeaUuid` → snapshot; `directIdeaUuid` → session anchor.
   */
  async wakeBatch(notifications, key, attribution) {
    if (this.admissionController.signal.aborted) return;
    if (parseScopedAnchor(notifications?.[0]?.sessionId)?.kind === "swarm") {
      return this.#wakeSwarm(notifications[0], key);
    }
    // A swarm completion wake is where the main agent merges and finalizes: afterwards,
    // let the daemon remove the worktrees the server now marks merged (never throws).
    if (this.swarm?.onRunCompletionWake && Array.isArray(notifications) &&
        notifications.some((n) => n?.action === "swarm_run_completed")) {
      try {
        return await this.#wakeBatch(notifications, key, attribution);
      } finally {
        try { Promise.resolve(this.swarm.onRunCompletionWake()).catch(() => {}); } catch { /* best-effort */ }
      }
    }
    return this.#wakeBatch(notifications, key, attribution);
  }

  async #wakeBatch(notifications, key, attribution) {
    const wakeAdmissionController = new AbortController();
    const admissionSignal = AbortSignal.any([this.admissionController.signal, wakeAdmissionController.signal]);
    let cfg;
    let operationTurnUuid = null;
    const receivedList = Array.isArray(notifications) ? notifications : [];
    const backed = receivedList.filter((notification) => notification?.action !== "resource_resumed");
    if (backed.some((notification) => notification?.wakeRecoveryProtocol != null &&
        (notification.wakeRecoveryProtocol !== 1 || typeof notification.turnUuid !== "string" || !notification.turnUuid))) {
      this.logger.warn(`[Chorus] invalid exact wake identity/protocol for ${key}; refusing legacy downgrade`);
      return;
    }
    // Defense in depth for callers bypassing the router: malformed operations
    // never clear a conflict guard, request admission or settle a pending turn.
    try {
      for (const n of receivedList.filter((n) => OPERATION_ACTIONS.has(n?.action))) {
        validateOperation(n.action, n.operationPayload, {
          sessionId: n.sessionId, directIdeaUuid: attribution?.directIdeaUuid,
          projectUuid: n.projectUuid,
        });
        if (n.entityUuid !== n.directIdeaUuid || n.entityType !== "idea" ||
            n.directIdeaUuid !== attribution?.directIdeaUuid) {
          throw new Error("Operation protocol error: execution identity mismatch");
        }
      }
    } catch (err) {
      this.logger.warn(`[Chorus] operation remains pending and retryable: ${err}`);
      return;
    }
    const hasFreshHumanInstruction = receivedList.some(
      (n) => n?.action === "human_instruction" || OPERATION_ACTIONS.has(n?.action),
    );
    if (hasFreshHumanInstruction && this.deterministicConflictGuards.delete(key)) {
      this.logger.info(
        `[Chorus] cleared deterministic session-conflict guard for ${key} on fresh human instruction`,
      );
    }
    const list =
      !hasFreshHumanInstruction && this.deterministicConflictGuards.has(key)
        ? receivedList.filter((n) => {
            const suppress =
              n?.action === "resource_resumed" && n?.resumedFrom === "crash";
            if (suppress) {
              this.logger.warn(
                `[Chorus] suppressed automatic crash resume for ${key}: deterministic session conflict fallback already exhausted`,
              );
            }
            return !suppress;
          })
        : receivedList;
    // Physical batch size — how many wakes were coalesced into this one turn. Drives the
    // session-anchor synthesis (a coalesced batch shows ONE synthesized idea row) and the
    // arrival log label. Independent of the wire count below.
    const batchSize = list.length;
    // The number of coalesced wakes reported to the server on the running-transition so it can
    // settle the next (coalescedCount − 1) same-session pending turns. Counted as ONLY the
    // TURN-BACKED items: each notification-backed wake created a server-side pending
    // DaemonSessionTurn at the chokepoint, so those are the turns the server can settle.
    //
    // A synthetic `resource_resumed` (子3 control-channel resume) is EXCLUDED: it is NEVER a
    // persisted notification and creates NO server pending turn (src/services/notification-turn.ts
    // deliberately omits it from the trigger map), so counting it would inflate N. An inflated N
    // lets the server's `take: coalescedCount-1` seq-window settlement over-reach and mark a
    // genuinely-separate post-drain pending turn as `merged` — which getPendingTurnsForConnection
    // then never re-dispatches, silently dropping a piled-up chat message (defeats Q3).
    // `resource_resumed` is the ONLY synthetic, non-notification wake action; every other
    // WAKE_ACTIONS entry (incl. human_instruction) is notification-backed and turn-creating. A
    // batch that reduces to 0 or 1 turn-backed items reports ≤ 1, which the client omits from the
    // wire (see #advanceTurn) so no settlement runs.
    const coalescedCount = list.filter((n) => n?.action !== "resource_resumed").length;
    const first = list[0];
    const scopedAnchor = parseScopedAnchor(first?.sessionId);
    const scopedSessionId = scopedAnchor ? first.sessionId : "";
    // Both ids come from the resolved `attribution` (supplied by keyFor via the
    // router) and are threaded SEPARATELY — NEVER sliced from `key`. The ROOT idea
    // is reported in the snapshot; the DIRECT idea is the preferred session anchor.
    const rootIdeaUuid = attribution?.rootIdeaUuid ?? null;
    const directIdeaUuid = attribution?.directIdeaUuid ?? null;
    // The resources markQueued tracked for THIS batch — every item's own entity. They must
    // all leave the executions map when the batch settles so the server reconcile ends the
    // queued rows the batch coalesced away (a coalesced batch shows only ONE running row).
    const drainedExecKeys = [];
    for (const n of receivedList) {
      const e = this.#entityOf(n);
      if (e) drainedExecKeys.push(this.#execKey(e.entityType, e.entityUuid,
        parseScopedAnchor(n.sessionId) ? n.sessionId : ""));
    }
    // The session-anchor resource for the ONE running row:
    //  - a coalesced batch (> 1) is anchored on the SESSION, synthesized from attribution:
    //    idea:<directIdeaUuid> when idea-anchored (NOT necessarily one of the merged items),
    //    else the ad-hoc entity (all ad-hoc items share one entity → the first item's entity).
    //  - a single wake (batch of one) keeps the item's OWN entity — byte-identical to before.
    const entity =
      !scopedAnchor && batchSize > 1 && directIdeaUuid
        ? { entityType: "idea", entityUuid: directIdeaUuid }
        : this.#entityOf(first);
    const execKey = entity ? this.#execKey(entity.entityType, entity.entityUuid, scopedSessionId) : null;
    // Per-wake lifecycle logging: stamp the start so completion can report a
    // duration. `Date.now()` is fine here (runtime metric, not a resume seed).
    const startMs = Date.now();
    const target = entity ? `${entity.entityType}:${entity.entityUuid}` : key;
    const sessionId = first?.sessionId ?? directIdeaUuid ?? first?.entityUuid ?? null;
    const backendKey = backendSessionKey(sessionId, this.creds?.agentUuid);
    const operations = list.filter(isExactOperation);
    const operationRequestUuid = batchSize === 1 && operations.length ? first.turnUuid : null;
    const turnUuids = [...new Set(list.filter((notification) => notification?.action !== "resource_resumed")
      .map((notification) => notification?.turnUuid).filter((turnUuid) => typeof turnUuid === "string" && turnUuid))];
    const exactAdmission = !operations.length && turnUuids.length > 0;
    const admission = exactAdmission ? {
      ...(this.getConnectionUuid ? { connectionUuid: this.getConnectionUuid() } : {}),
      deliveryAdmissions: Object.fromEntries(list.filter((notification) => notification.turnUuid)
        .map((notification) => [notification.turnUuid, notification.admissionUuid])),
      turnUuid: turnUuids[0], turnUuids,
      admissionUuid: first.admissionUuid ?? randomUUID(), wakeRecoveryProtocol: 1,
    } : null;
    const transcriptIdentity = admission?.turnUuid || operationRequestUuid
      ? { turnUuid: admission?.turnUuid ?? operationRequestUuid } : {};
    const requestedRuntimeCwd =
      typeof first?.runtimeCwd === "string" && first.runtimeCwd
        ? first.runtimeCwd
        : null;
    // Arrival label: the single action for a batch of one, else a batch count (the physical
    // number of merged events — includes any resource_resumed, which is a real wake even
    // though it is not turn-backed for settlement).
    const arrivalAction =
      batchSize > 1 ? `coalesced batch of ${batchSize}` : first?.action;
    // Keep admission across setup/spawn exceptions. Once requested, never resolve
    // another FIFO running edge for the same attempted wake.
    let turnAdvancedToRunning = false;
    let runningTurnUuidPromise = Promise.resolve(null);
    let childStarted = false;
    let validatingRuntimeCwd = false;
    let sessionStartAttempted = false;
    let rejectedAdmission;
    const admitOrdinaryTurn = () => {
      if (sessionId && !turnAdvancedToRunning) {
        turnAdvancedToRunning = true;
        runningTurnUuidPromise = admission
          ? this.#admitExact({ ...admission, sessionId, status: "running",
              entityType: entity?.entityType ?? null, entityUuid: entity?.entityUuid ?? null }, admissionSignal,
              (report) => { rejectedAdmission = report; })
          : this.#advanceTurn({ sessionId, status: "running", entity, coalescedCount });
      }
      return runningTurnUuidPromise;
    };
    const flushSession = async () => {
      if (!sessionId || !sessionStartAttempted) return {};
      try {
        return await this.hooks?.onSessionEnd?.({ sessionId, ...transcriptIdentity }) ?? {};
      } catch (err) {
        this.logger.warn(`[Chorus] onSessionEnd flush failed for ${key}: ${err}`);
        return {};
      }
    };
    try {
      if (operations.length && (!operationRequestUuid || !sessionId || batchSize !== 1)) {
        this.logger.warn(`[Chorus] Operation requires an isolated, exact pending turn — skipping ${key}`);
        return;
      }
      const prompt = buildBatchPrompt(list);
      if (!prompt) {
        this.logger.info(`[Chorus] no wake prompt for ${arrivalAction} on ${key} — skipping`);
        return;
      }

      // Lifecycle line 1 — arrival: which action(s) target which idea/task/entity.
      this.logger.info(`[Chorus] ▶ wake: ${arrivalAction} → ${target}`);

      // Transition to RUNNING and emit a fresh snapshot. First REMOVE every merged/drained
      // resource (so the server reconcile ends their queued rows), then set the ONE
      // synthesized anchor running row with a start timestamp — so the server/UI sees the
      // batch as a single running entry with no leftover queued entries. Report the
      // server-resolved ROOT idea (not the direct-idea key). `child` starts null and is
      // filled in by the spawner's onChild the moment the subprocess spawns (子3) — so the
      // control handler can target it for interrupt.
      if (entity && execKey) {
        for (const dk of drainedExecKeys) {
          if (dk !== execKey) this.executions.delete(dk);
        }
        this.executions.set(execKey, {
          entityType: entity.entityType,
          entityUuid: entity.entityUuid,
          sessionId: scopedSessionId,
          rootIdeaUuid,
          directIdeaUuid,
          status: "running",
          startedAt: new Date().toISOString(),
          child: null,
          ...(admission ? { admission, cancelAdmission: () => wakeAdmissionController.abort("user") } : {}),
          ...(operationRequestUuid ? { operationTurnUuid: operationRequestUuid } : {}),
        });
        this.#emitExecutionChange();
      }

      // Session anchor: the DIRECT idea uuid when the entity has an idea ancestor;
      // otherwise the entity's OWN uuid (quick task, standalone doc, non-idea
      // proposal). The backend key additionally scopes this anchor to the agent,
      // so same-agent wakes continue their own session without sharing context.
      // We never drop a wake just because there's no idea
      // (the daemon's headline `task_assigned` for a quick task must still spawn).
      // Decide new-vs-resume by probing the on-disk transcript in the SAME cwd we
      // spawn in. The spawner re-validates the id is a lowercase UUID before
      // spawning, so a garbage id surfaces visibly rather than misanchoring.
      // Resolve the connection/session-bound cwd ONCE for this wake (Module Contract
      // 1). The transcript probe and the spawn below BOTH use this same value, so a
      // session's repeated wakes/probes always land the same cwd (NFR-3) — and a
      // multi-path daemon's other Wakers (other cwds) never bleed in.
      let cwd = this.resolveCwd(requestedRuntimeCwd);
      if (requestedRuntimeCwd) {
        validatingRuntimeCwd = true;
        if (!this.validateRuntimeCwd) {
          throw new Error("Directed runtime cwd cannot be validated by this daemon");
        }
        const validation = await this.validateRuntimeCwd(requestedRuntimeCwd);
        if (!validation?.normalizedPath) {
          throw new Error("Directed runtime cwd validation returned no normalized path");
        }
        cwd = validation.normalizedPath;
        validatingRuntimeCwd = false;
      }
      const isNew = backendKey ? this.isNewSessionFn(backendKey, cwd) : true;

      // Spawners declare whether the shared transcript probe is authoritative
      // for their session decision. Missing metadata preserves the established
      // Claude-compatible logging contract for injected/third-party spawners.
      const sessionDecision = this.spawner.sessionDecision;
      const probeIsAuthoritative = sessionDecision?.probeIsAuthoritative !== false;
      if (probeIsAuthoritative) {
        const takeoverCommand = sessionDecision?.takeoverCommand ?? "claude --resume";
        if (isNew && backendKey !== sessionId && !this.isNewSessionFn(sessionId, cwd)) {
          this.logger.warn(`[Chorus] legacy backend session ${sessionId} has unknown or shared agent ownership; starting isolated session ${backendKey}. The original conversation is preserved for manual recovery with ${takeoverCommand} ${sessionId} in ${cwd}. See docs/DAEMON.md#backend-session-isolation; it is not automatically imported.`);
        }
        this.logger.info(
          `[Chorus] ${isNew ? "spawning new" : "resuming"} session ${backendKey ?? "(none)"}` +
            (backendKey !== sessionId ? ` (Chorus anchor ${sessionId})` : "") +
            (backendKey && takeoverCommand ? ` — take over with: ${takeoverCommand} ${backendKey}` : "")
        );
      } else {
        this.logger.info(`[Chorus] dispatching session ${sessionId ?? "(none)"}`);
      }
      if (this.verbose) {
        this.logger.info(`[Chorus]   cwd=${cwd} action=${arrivalAction} root=${rootIdeaUuid ?? "(none)"}`);
      }

      // The server's atomic pending->running edge rechecks Research eligibility
      // under the same lock as development acceptance. Await admission BEFORE any
      // backend can spawn; an offline/rejected/missing reporter must fail closed.
      if (operations.length) {
        if (execKey && this.interrupting.has(execKey)) {
          await this.#retireUnstartedOperation({
            sessionId, turnUuid: operationRequestUuid, status: "interrupted",
            interruptedReason: "user",
          });
          return;
        }
        const admission = await this.advanceTurn({
          sessionId, turnUuid: first.turnUuid, status: "running", coalescedCount: 1,
          entityType: entity?.entityType ?? null,
          entityUuid: entity?.entityUuid ?? null,
        });
        if (!admission?.ok || admission.data?.turnUuid !== first.turnUuid) {
          this.logger.warn(`[Chorus] Operation admission rejected or unavailable for ${key} — no subprocess started`);
          // A conflict may belong to an already-running consumer; never abort it.
          // Otherwise the response may have been lost AFTER admission committed.
          // Retire this exact unstarted request whether it is pending or running.
          if ((execKey && this.interrupting.has(execKey)) || ![404, 409].includes(admission?.status)) {
            await this.#retireUnstartedOperation({
              sessionId, turnUuid: operationRequestUuid, status: "interrupted",
              interruptedReason: execKey && this.interrupting.has(execKey) ? "user"
                : this.shuttingDown ? "shutdown" : "crash",
              ...(!this.shuttingDown && !(execKey && this.interrupting.has(execKey))
                ? { wakeError: this.#setupWakeError("Operation launch admission unavailable; no subprocess started") }
                : {}),
            });
          }
          return;
        }
        operationTurnUuid = first.turnUuid;
        turnAdvancedToRunning = true;
        runningTurnUuidPromise = Promise.resolve(operationTurnUuid);
      }

      if (admission && !await admitOrdinaryTurn()) return;
      if (!admission && !operations.length) {
        this.logger.info(`[Chorus] legacy wake admission for ${key}: exact turn identity unavailable`);
      }
      cfg = this.writeMcpConfigFn(this.creds);

      sessionStartAttempted = true;
      await this.hooks?.onSessionStart?.({ rootIdeaKey: key, sessionId: sessionId ?? "", isNew, ...transcriptIdentity });

      // Turn lifecycle (子1): the server created a `pending` turn for this wake at the
      // notification chokepoint, keyed on the Chorus business key
      // (`sessionId` = directIdeaUuid, or the entity uuid
      // for an ad-hoc session). Advance it pending→running the moment the subprocess
      // spawns (in onChild — guaranteed to fire only on a successful spawn), and
      // running→ended after it exits. A failed startup requests the same admission
      // after wake() returns, then settles only the UUID returned by that edge.

      const onChild = (child) => {
        childStarted = true;
        const entry = execKey ? this.executions.get(execKey) : null;
        if (entry && entry.status === "running") entry.child = child;
        if ((operationTurnUuid || admission) && (this.shuttingDown || (admission && admissionSignal.aborted) || (execKey && this.interrupting.has(execKey)))) {
          // Some backends await binary discovery before onChild. A stop during
          // that interval must still terminate the child as soon as it exists.
          try {
            Promise.resolve(this.killer(child, {
              sigintTimeoutMs: this.sigintTimeoutMs, logger: this.logger,
            })).catch((err) => this.logger.warn(`[Chorus] cancelled operation child kill failed: ${err}`));
          } catch (err) {
            this.logger.warn(`[Chorus] cancelled operation child kill failed: ${err}`);
          }
        }
        // Runs alongside the child; the terminal path awaits the correlation.
        admitOrdinaryTurn();
      };
      const onMessage = (message) => {
        // Fire-and-forget transcript hook (子1): keeps only user/assistant text and
        // batch-POSTs to /api/daemon/transcript for the current turn. Warn-not-throw
        // inside the hook; the trailing .catch is belt-and-braces so a rejected hook
        // promise can never surface as an unhandled rejection in the wake path.
        this.hooks
          ?.onTranscriptMessage?.({ rootIdeaKey: key, sessionId: sessionId ?? "", message, ...transcriptIdentity })
          .catch(() => {});
      };
      const wakeParams = {
        prompt,
        sessionId,
        isNew,
        cwd,
        mcpConfigPath: cfg.path,
        // Capture the live child into the running execution entry the instant it
        // spawns (子3) so the control handler can interrupt it mid-wake. Guarded so
        // a re-keyed/dropped entry never throws here. ALSO advance the server turn
        // pending→running here (子1) — same hook keying, no parallel registry — since
        // this is the precise moment the subprocess actually started.
        onChild,
        onMessage,
      };
      if ((operationTurnUuid || admission) && (this.shuttingDown || (admission && admissionSignal.aborted) || (execKey && this.interrupting.has(execKey)))) {
        await this.#retireUnstartedOperation({
          sessionId, turnUuid: operationTurnUuid, ...admission, status: "interrupted",
          interruptedReason: execKey && this.interrupting.has(execKey) ? "user" : "shutdown",
        });
        return;
      }
      let result = await this.spawner.wake(wakeParams);

      // Claude can still reject a new-session launch when its durable session exists
      // but the transcript probe missed it. Retry that classified conflict exactly once
      // as a resume. The shared callbacks preserve transcript flow and replace the live
      // child for interrupt handling; onChild's gate keeps pending→running exactly once.
      if (
        isNew &&
        !this.shuttingDown && !(execKey && this.interrupting.has(execKey)) &&
        result?.failureClassification === SESSION_CONFLICT_FAILURE
      ) {
        this.logger.warn(
          `[Chorus] new-session conflict for ${key}; retrying once with resume`,
        );
        result = await this.spawner.wake({ ...wakeParams, isNew: false });
        if (result?.failureClassification === SESSION_CONFLICT_FAILURE) {
          this.deterministicConflictGuards.add(key);
          this.logger.warn(
            `[Chorus] deterministic session conflict fallback exhausted for ${key}; future automatic crash resumes will be suppressed`,
          );
        }
      }

      if (!childStarted && !operationTurnUuid) await admitOrdinaryTurn();
      const wakeError = result?.wakeError ?? (!childStarted
        ? this.#setupWakeError("Backend subprocess did not start") : null);

      if (result && !probeIsAuthoritative) {
        this.logger.info(
          `[Chorus] backend ${result.isNew ? "started new" : "resumed"} session ${result.sessionId ?? sessionId ?? "(none)"}`
        );
      }

      // Backend identity persistence belongs to the spawner. Just log a
      // non-zero exit visibly (no-silent-errors).
      if (result && result.exitCode !== 0) {
        this.logger.warn(
          `[Chorus] wake for ${key} exited non-zero (${result.exitCode})`
        );
      }

      // Outcome classification for the exit reports below. A structured failure
      // remains a failure with raw exit zero. Cancellation flags are read after
      // flushing/admission so the turn and execution reports share the outcome:
      //   • clean exit (code 0)              → turn ended            (unchanged)
      //   • interrupting flag (user)         → turn interrupted(user)
      //   • shuttingDown (daemon SIGINT/TERM) → turn interrupted(shutdown)
      //   • dirty exit otherwise             → turn interrupted(crash)
      // User-interrupt outranks shutdown: the flag was set by an explicit authorized
      // interrupt before the shutdown began, and its execution-row semantics (sticky,
      // resumable) must be preserved.
      const cleanExit = childStarted && result && result.exitCode === 0 && !wakeError;

      // Transcript flush-on-exit (fix #444): the subprocess has exited, but the transcript
      // hook batches user/assistant text on a short debounce — the LAST batch may still be
      // buffered right now. Flush it and AWAIT it BEFORE advancing the turn to a terminal
      // status, so the trailing reply is persisted while the turn is still `running` (the
      // server attaches transcript to the running turn). Without this, a clean-exiting wake
      // advanced straight to `ended` and the buffered reply was dropped → the "该回合没有
      // 保留对话记录" empty turn in #444. Guarded + non-throwing (onSessionEnd swallows its
      // own failures; this try is belt-and-braces) so a flush error never crashes the wake.
      // `onSessionEnd` returns `{ relayError }` — the final transcript-upload failure
      // reason (retry exhausted / non-2xx / network) when the reply was produced but never
      // reached Chorus, else null. Forwarded onto the terminal turn-advance below so the UI
      // can say "reply couldn't be uploaded (reason)" rather than the misleading "no reply
      // received" (fix #444 follow-up). Guarded — a hook failure never crashes the exit path
      // and simply leaves the annotation absent.
      // The turn's authoritative per-turn token usage (daemon-token-usage), captured from
      // the Claude Code `result` frame by the transcript hook and returned alongside
      // relayError from the SAME onSessionEnd call. Forwarded onto the terminal turn-advance
      // below so the server persists it. Null when the run emitted no result frame.
      const flushOutcome = await flushSession();
      const transcriptRelayError = flushOutcome.relayError ?? null;
      const turnUsage = flushOutcome.usage ?? null;
      const turnRateLimits = flushOutcome.rateLimits ?? null;
      const runningTurnUuid = await runningTurnUuidPromise;
      // Cancellation may arrive during the transcript flush or admission response.
      const wasInterrupting = entity && execKey ? this.interrupting.has(execKey) : false;

      if (operationTurnUuid && !childStarted) {
        const reason = wasInterrupting ? "user" : this.shuttingDown ? "shutdown" : "crash";
        await this.#retireUnstartedOperation({
          sessionId, turnUuid: operationTurnUuid, status: "interrupted",
          interruptedReason: reason,
          ...(reason === "crash" && wakeError ? { wakeError } : {}),
          ...(transcriptRelayError ? { transcriptRelayError } : {}),
          ...(turnUsage ? { usage: turnUsage } : {}),
          ...(turnRateLimits ? { rateLimits: turnRateLimits } : {}),
        });
        return;
      }

      // Turn lifecycle: the subprocess has exited — advance the server turn from
      // `running` to its OUTCOME-AWARE terminal state (fix-daemon-exit-orphan-running-
      // turn): `ended` on a clean exit, `interrupted` with the classified reason
      // otherwise — mirroring what the execution row records, so the conversation
      // history says WHY a turn stopped. Never send an uncorrelated terminal
      // report: a failed admission might leave a different turn running.
      if (sessionId && turnAdvancedToRunning) {
        // Correlate the terminal report to the exact row resolved by →running. Awaiting
        // here does not delay child spawn: the request started in onChild and ran in
        // parallel with the subprocess.
        if (!runningTurnUuid) {
          this.logger.warn(`[Chorus] terminal report skipped for session ${sessionId}: running admission returned no turn UUID`);
        } else if (cleanExit) {
          // A clean exit with a KNOWN relay drop is the exact #444 signature: the reply
          // ran but its transcript never landed. Annotate the (still-clean) `ended` turn.
          // `turnUsage` rides the same terminal advance (daemon-token-usage).
          await this.#advanceTurn({
            sessionId, status: "ended", entity, transcriptRelayError, usage: turnUsage,
            backendSessionId: result?.backendSessionId, turnUuid: runningTurnUuid, admission,
            rateLimits: turnRateLimits,
          });
        } else {
          const reason = wasInterrupting ? "user" : this.shuttingDown ? "shutdown" : "crash";
          await this.#advanceTurn({
            sessionId, status: "interrupted", entity, interruptedReason: reason, transcriptRelayError,
            usage: turnUsage, backendSessionId: result?.backendSessionId, turnUuid: runningTurnUuid,
            wakeError, admission, rateLimits: turnRateLimits,
          });
        }
      }

      // Interrupt-vs-crash EXECUTION reporting (子3, Tech Design "Interrupt vs crash
      // reporting"). Decide from the same flags as the turn report above:
      //   • interrupting flag set            → interrupted(reason="user")
      //   • no flag AND non-zero/null exit    → interrupted(reason="crash")
      //   • clean exit (code 0)               → nothing (unchanged)
      // EXCEPT during shutdown (fix-daemon-exit-orphan-running-turn, review blocker
      // 2): a shutdown-killed subprocess exits dirty with no user flag, which would
      // record the STICKY execution state interrupted(crash) — a state the execution
      // offline-reconcile deliberately SKIPS and the read gate keeps showing, so
      // every Ctrl-C would strand a crash-interrupted row in the UI. During shutdown
      // report NO execution interrupt (user-interrupt still reports — its sticky
      // resumability is the point); the row is left for reconcileOffline to flip
      // `ended` when this connection's stream drops.
      if (entity && execKey) {
        if (wasInterrupting) {
          await this.#report(entity, "user", scopedSessionId);
        } else if (!cleanExit && !this.shuttingDown) {
          // No interrupt requested but the subprocess did not exit cleanly (non-zero
          // code, or null from a spawn/transport failure) → treat as a crash.
          await this.#report(entity, "crash", scopedSessionId);
        }
      }

      // Lifecycle line 3 — completion: duration + exit code, one compact line.
      if (result?.backgroundTasksTerminated && ["idea", "task"].includes(first.entityType)) {
        try {
          if (!this.postComment) throw new Error("comment reporter unavailable");
          await this.postComment({
            targetType: first.entityType,
            targetUuid: first.entityUuid,
            content: `Daemon wake ${sessionId}: Claude terminated unfinished background agents after its post-turn wait ceiling. This wake is abnormal even if the process exited with code 0. Review unfinished work before resuming; no task statuses were automatically changed.`,
          });
        } catch {
          this.logger.warn("[Chorus] Could not post the background-agent termination comment; wake failure remains recorded");
        }
      }
      const durationMs = Date.now() - startMs;
      this.logger.info(
        `[Chorus] ${cleanExit ? "✓" : "!"} wake done: ${target} (exit=${result?.exitCode ?? "?"}, ${durationMs}ms)`
      );
      if (this.verbose) {
        this.logger.info(
          `[Chorus]   action=${arrivalAction} session=${result?.sessionId} key=${key}`
        );
      }
    } catch (err) {
      this.logger.warn(`[Chorus] wake failed for ${key}: ${err}`);
      const runningTurnUuid = operationRequestUuid ? null : await admitOrdinaryTurn();
      const flushOutcome = await flushSession();
      const reason = execKey && this.interrupting.has(execKey) ? "user"
        : this.shuttingDown ? "shutdown" : validatingRuntimeCwd ? "invalid_path" : "crash";
      const wakeError = ["crash", "invalid_path"].includes(reason) ? this.#setupWakeError(err) : null;
      if (operationRequestUuid && sessionId) {
        // Setup/admission/spawn threw: preserve the operation's existing exact
        // launch-abort path, including pre-admission cwd failures.
        await this.#retireUnstartedOperation({
          sessionId, turnUuid: operationRequestUuid, status: "interrupted",
          interruptedReason: reason,
          ...(wakeError ? { wakeError } : {}),
          ...(flushOutcome.relayError ? { transcriptRelayError: flushOutcome.relayError } : {}),
          ...(flushOutcome.usage ? { usage: flushOutcome.usage } : {}),
          ...(flushOutcome.rateLimits ? { rateLimits: flushOutcome.rateLimits } : {}),
        });
      } else if (sessionId && runningTurnUuid) {
        await this.#advanceTurn({
          sessionId, status: "interrupted", entity, interruptedReason: reason,
          transcriptRelayError: flushOutcome.relayError, usage: flushOutcome.usage,
          turnUuid: runningTurnUuid, wakeError, admission, rateLimits: flushOutcome.rateLimits,
        });
      } else if (sessionId) {
        this.logger.warn(`[Chorus] terminal report skipped for session ${sessionId}: running admission returned no turn UUID`);
      }
    } finally {
      // Wake finished (cleanly or not): EVERY resource this batch touched leaves the active
      // set — the running anchor AND any drained/merged resources that were never promoted to
      // the running row (e.g. a null-prompt batch that returned before the running transition,
      // so their queued rows still linger). Drop them all and emit ONE fresh snapshot so the
      // server ends their running/queued rows. The server reconcile is snapshot-authoritative,
      // so absence == ended. Also clear the anchor's interrupting flag so it can never leak
      // into a later wake of the same entity.
      let changed = false;
      for (const dk of drainedExecKeys) {
        if (this.executions.delete(dk)) changed = true;
      }
      if (execKey) {
        this.interrupting.delete(execKey);
        if (this.executions.delete(execKey)) changed = true;
      }
      if (changed) this.#emitExecutionChange();
      try {
        cfg?.cleanup?.();
      } catch {
        // best-effort
      }
      if (rejectedAdmission) this.onAdmissionRejected(rejectedAdmission);
    }
  }

  /**
   * Run ONE swarm worker attempt (add-swarm-run-single-agent §3.7). Never throws.
   * received was already posted at enqueue (createSwarmWorkerDispatcher). Here:
   * prepare → exact turn admission → spawn → `ack` at the real process start →
   * heartbeat every 30 s with the attempt's chw_ token → `exit` on termination → cleanup.
   *
   * Lifecycle invariants:
   *  - an attempt the server no longer treats as current (ack `current:false`, heartbeat
   *    401 / `accepted:false`) is killed and reported `exit` once — never retried;
   *  - the deadline (`timeoutSec` from start) always kills; a token budget overrun kills
   *    (budget_exceeded); Claude's native USD cap maps to budget_exceeded;
   *  - the started attempt is recorded locally until its exit is reported, so a restarted
   *    daemon kills leftovers and reports them `daemon_restart`.
   * @param {any} n  The queued swarm notification (createSwarmWorkerDispatcher).
   * @param {string} key  `session:swarm:<workerUuid>:<attempt>`.
   */
  async #wakeSwarm(n, key) {
    const swarm = n?.swarm;
    const deps = this.swarm;
    const sessionId = n?.sessionId;
    if (!deps || !swarm || !sessionId) {
      this.logger.warn(`[Chorus] swarm attempt on ${key} cannot run on this waker — skipped`);
      return;
    }
    const attemptUuid = swarm.attemptUuid;
    const execKey = this.#execKey("swarm_worker", swarm.workerUuid, sessionId);
    const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    const label = `swarm worker ${swarm.workerIndex} attempt ${swarm.attempt}`;
    const startMs = Date.now();
    let prepared = null;
    let child = null;
    let childStarted = false;
    let killReason = null;
    let heartbeat = null;
    let deadline = null;
    let recorded = false;
    let turnUuid = null;
    const timers = () => {
      if (heartbeat) clearInterval(heartbeat);
      if (deadline) clearTimeout(deadline);
      heartbeat = deadline = null;
    };
    const kill = (reason) => {
      killReason ??= reason;
      if (!child) return;
      try {
        Promise.resolve(this.killer(child, { sigintTimeoutMs: this.sigintTimeoutMs, logger: this.logger }))
          .catch((err) => this.logger.warn(`[Chorus] ${label}: kill failed: ${err}`));
      } catch (err) {
        this.logger.warn(`[Chorus] ${label}: kill failed: ${err}`);
      }
    };
    const finish = async (exitReason, detail = null, wakeError = null) => {
      const settled = await reportSwarmExit(deps.rest, attemptUuid,
        { exitReason, pidGone: true, ...(detail ? { detail } : {}), ...(wakeError ? { wakeError } : {}) }, {
          logger: this.logger, sleep,
          // Writable: the server names the delivered commit; check THAT SHA in the worktree
          // (still under our lock) and report it — the worker's own flag is never enough.
          // A verify that did not settle (transient failures) resolves false: the attempt
          // record is kept, so the restart reconcile re-sends the exit and verifies again.
          onAccepted: async (data) => {
            // A LATE exit: the attempt had already ended on the server (e.g. its executor was
            // revoked mid-run). The writer is gone and we still hold the tree: report the
            // branch's final HEAD (the server ignores a worker without a retained branch).
            if (data?.outcome === "late_exit" && prepared?.worktreeHandle?.reportRetainedHead) {
              await prepared.worktreeHandle.reportRetainedHead(deps.rest);
            }
            return data?.verify && prepared?.worktreeHandle?.verifyDelivery
              ? prepared.worktreeHandle.verifyDelivery(deps.rest, attemptUuid, data.verify) : true;
          },
        });
      if (settled && recorded) deps.store?.remove(attemptUuid);
    };

    // A redelivered wake for an attempt this Waker is already running: never a second
    // writer, and no exit report (that would end the live attempt on the server).
    if (attemptUuid && this.executions.get(execKey)?.swarmAttemptUuid === attemptUuid) {
      this.logger.warn(`[Chorus] ${label}: already running here — duplicate wake ignored`);
      return;
    }
    // An interrupt that arrived before this attempt was known here (control-handler).
    if (this.#takePendingSwarmCancel(execKey)) this.interrupting.add(execKey);
    this.executions.set(execKey, {
      entityType: "swarm_worker", entityUuid: swarm.workerUuid, sessionId,
      rootIdeaUuid: swarm.rootIdeaUuid ?? null, directIdeaUuid: swarm.rootIdeaUuid ?? null,
      status: "running", startedAt: new Date().toISOString(), child: null, swarmAttemptUuid: attemptUuid,
    });
    try {
      if (this.interrupting.has(execKey) || this.shuttingDown) {
        await finish(this.interrupting.has(execKey) ? "interrupted" : "daemon_shutdown");
        return;
      }
      this.logger.info(`[Chorus] ▶ ${label} (${swarm.mode}) → run ${swarm.runUuid}`);
      let cwd = this.resolveCwd();
      if (typeof n.runtimeCwd === "string" && n.runtimeCwd) {
        try {
          const validation = this.validateRuntimeCwd ? await this.validateRuntimeCwd(n.runtimeCwd) : null;
          if (!validation?.normalizedPath) throw new Error("no normalized path");
          cwd = validation.normalizedPath;
        } catch (err) {
          this.logger.warn(`[Chorus] ${label}: run cwd cannot be used here (${err?.message ?? err})`);
          await finish("invalid_cwd");
          return;
        }
      }
      try {
        prepared = await prepareSwarmAttempt({
          payload: swarm, creds: this.creds, cwd, backend: deps.backend,
          permissionMode: deps.permissionMode, resolveReadonlyLevel: deps.resolveReadonlyLevel,
          prepareWorktree: deps.prepareWorktree, command: deps.command ?? null, writeMcpConfigFn: this.writeMcpConfigFn,
        });
      } catch (err) {
        const reason = err instanceof SwarmPrepareError ? err.exitReason : "prepare_failed";
        if (reason === "attempt_already_running") {
          // The same attempt holds the worktree (another Waker / daemon process): it owns the
          // attempt's lifecycle, so this duplicate neither starts nor reports anything.
          this.logger.warn(`[Chorus] ${label}: already running — duplicate wake ignored`);
          return;
        }
        this.logger.warn(`[Chorus] ${label}: not started (${reason})`);
        await finish(reason);
        return;
      }
      const cliVersion = deps.getCliVersion ? await Promise.resolve(deps.getCliVersion()).catch(() => null) : null;

      // Exact turn admission (pending → running) BEFORE any spawn: a turn that is no
      // longer pending (already run, or retired) is never started twice.
      const admission = {
        ...(this.getConnectionUuid ? { connectionUuid: this.getConnectionUuid() } : {}),
        sessionId, status: "running", turnUuid: n.turnUuid, turnUuids: [n.turnUuid],
        admissionUuid: n.admissionUuid ?? randomUUID(), wakeRecoveryProtocol: 1,
        deliveryAdmissions: { [n.turnUuid]: n.admissionUuid },
      };
      const cancel = new AbortController();
      const entry = this.executions.get(execKey);
      if (entry) entry.cancelAdmission = () => cancel.abort("user");
      const admitSignal = AbortSignal.any([this.admissionController.signal, cancel.signal]);
      turnUuid = await this.#admitExact(admission, admitSignal, () => {});
      if (!turnUuid) {
        await finish(this.interrupting.has(execKey) ? "interrupted" : this.shuttingDown ? "daemon_shutdown" : "superseded");
        return;
      }

      const probe = createBudgetProbe({
        budgetTokens: prepared.budget.tokens,
        onExceeded: (tokens) => {
          this.logger.warn(`[Chorus] ${label}: token budget exceeded (${tokens} > ${prepared.budget.tokens}) — killing`);
          kill("budget_exceeded");
        },
      });
      const transcriptIdentity = { turnUuid };
      await this.hooks?.onSessionStart?.({ rootIdeaKey: key, sessionId, isNew: true, ...transcriptIdentity });
      const backendKey = backendSessionKey(sessionId, this.creds?.agentUuid);
      const isNew = backendKey ? this.isNewSessionFn(backendKey, prepared.cwd) : true;

      const onChild = (spawned) => {
        child = spawned;
        childStarted = true;
        const running = this.executions.get(execKey);
        if (running) running.child = spawned;
        // The process identity (start time + boot id) a later daemon must match before it
        // may kill this pid — a bare pid can be reused after a crash or reboot.
        let identity = null;
        if (Number.isSafeInteger(spawned?.pid)) {
          try { identity = (deps.readProcessIdentity ?? readProcessIdentity)(spawned.pid); } catch { /* unreadable */ }
        }
        // The worktree lock now names the writer process (a later daemon's identity check).
        try { prepared.worktreeHandle?.setPid?.(spawned?.pid, spawned, identity); } catch { /* best-effort */ }
        if (deps.store && Number.isSafeInteger(spawned?.pid)) {
          deps.store.record({
            attemptUuid, agentUuid: this.creds?.agentUuid ?? null,
            connectionUuid: this.getConnectionUuid?.() ?? null, pid: spawned.pid,
            startTime: identity?.startTime ?? null, bootId: identity?.bootId ?? null,
            command: deps.command ?? null, startedAt: new Date().toISOString(),
            // Writable: the worktree plus the daemon's OWN startHead and branch, the values a
            // restart-time verify checks the delivered SHA against (never the server's echo).
            ...(prepared.worktree?.path ? {
              worktree: prepared.worktree.path, startHead: prepared.startHead ?? null, branch: prepared.worktree.branch ?? null,
            } : {}),
          });
          recorded = true;
        }
        if (killReason || this.interrupting.has(execKey) || this.shuttingDown) {
          kill(killReason ?? (this.interrupting.has(execKey) ? "interrupted" : "daemon_shutdown"));
          return;
        }
        // The deadline always kills (the server's own deadline is ackAt + timeoutSec).
        deadline = setTimeout(() => {
          this.logger.warn(`[Chorus] ${label}: deadline (${swarm.timeoutSec}s) reached — killing`);
          kill("deadline_exceeded");
        }, Math.max(1, swarm.timeoutSec) * 1000);
        deadline.unref?.();
        // ack = the process really started; it reports the enforcement levels.
        Promise.resolve(deps.rest.ack(attemptUuid, {
          ...prepared.levels, ...(cliVersion ? { cliVersion } : {}),
          ...(prepared.startHead ? { startHead: prepared.startHead } : {}),
          ...(prepared.worktree ? { worktree: prepared.worktree } : {}),
        })).then((result) => {
          if (classifyAttemptReport(result) === "final") {
            this.logger.warn(`[Chorus] ${label}: the server no longer treats this attempt as current — stopping it`);
            kill("superseded");
          }
        }, () => {});
        heartbeat = setInterval(() => {
          Promise.resolve(deps.rest.heartbeat(swarm.token)).then((result) => {
            if (result?.ok && result.data?.accepted === false) kill("superseded");
            else if (!result?.ok && (result?.status === 401 || result?.status === 403)) kill("token_revoked");
          }, () => {});
        }, deps.heartbeatIntervalMs ?? SWARM_HEARTBEAT_INTERVAL_MS);
        heartbeat.unref?.();
      };
      const onMessage = (message) => {
        probe.observeClaudeFrame(message);
        if (message?.type === "stream_event") return; // probe-only frames, never transcript
        this.hooks?.onTranscriptMessage?.({ rootIdeaKey: key, sessionId, message, ...transcriptIdentity })
          ?.catch?.(() => {});
      };
      let result = null;
      try {
        result = await this.spawner.wake({
          prompt: swarm.mode === "readonly" && swarm.reportExecutionCapability ? `${n.promptText ?? ""}\nReported execution capability: ${prepared.levels.executionCapability ?? "unconfirmed"}.` : n.promptText ?? "", sessionId, isNew, cwd: prepared.cwd,
          mcpConfigPath: prepared.mcpConfigPath, onChild, onMessage,
          swarm: { ...prepared.spawn, onProtocolMessage: (m) => probe.observeCodexMessage(m) },
        });
      } catch (err) {
        this.logger.warn(`[Chorus] ${label}: spawn failed: ${err}`);
      }
      timers();
      const interrupted = this.interrupting.has(execKey);
      const exitReason = classifySwarmExit({
        killReason, nativeBudgetHit: probe.nativeBudgetHit, interrupted,
        shuttingDown: this.shuttingDown, childStarted, exitCode: result?.exitCode ?? null,
      });
      let flush = {};
      try {
        flush = await this.hooks?.onSessionEnd?.({ sessionId, ...transcriptIdentity }) ?? {};
      } catch (err) {
        this.logger.warn(`[Chorus] ${label}: transcript flush failed: ${err}`);
      }
      const clean = exitReason === "exited";
      await this.#advanceTurn({
        sessionId, status: clean ? "ended" : "interrupted", entity: null,
        interruptedReason: interrupted ? "user" : this.shuttingDown ? "shutdown" : "crash",
        transcriptRelayError: flush.relayError ?? null, usage: flush.usage ?? null,
        backendSessionId: result?.backendSessionId ?? null, turnUuid, admission,
        wakeError: clean ? null : result?.wakeError ?? null, rateLimits: flush.rateLimits ?? null,
      });
      const detail = {
        ...(probe.costUsd !== null ? { costUsd: probe.costUsd } : {}),
        ...(probe.tokens > 0 ? { usageTokens: probe.tokens } : {}),
      };
      // A non-clean exit carries its redacted diagnostic (exit code, signal, error and the
      // stderr tail) — the only failure detail the run's initiator can read.
      const exitWakeError = clean ? null : swarmExitWakeError({
        wakeError: result?.wakeError ?? null, exitCode: result?.exitCode ?? null, cwd: prepared?.cwd ?? null,
      });
      await finish(exitReason, Object.keys(detail).length ? detail : null, exitWakeError);
      this.logger.info(`[Chorus] ${clean ? "✓" : "!"} ${label} done (${exitReason}, exit=${result?.exitCode ?? "?"}, ${Date.now() - startMs}ms)`);
    } catch (err) {
      timers();
      this.logger.warn(`[Chorus] ${label} failed: ${err}`);
      await finish(killReason ?? "crashed", null,
        swarmExitWakeError({ wakeError: { message: String(err?.message ?? err) }, cwd: prepared?.cwd ?? null }));
    } finally {
      timers();
      try { prepared?.cleanup(); } catch { /* best-effort */ }
      this.interrupting.delete(execKey);
      if (this.executions.delete(execKey)) this.#emitExecutionChange();
    }
  }

  async #admitExact(report, signal, onRejected) {
    let attempt = 0;
    while (!signal.aborted) {
      attempt++;
      let result;
      try {
        result = await deliveryRequest(
          async (requestSignal) => {
            const outcome = await this.advanceTurn({ ...report, signal: requestSignal });
            if (signal.aborted && outcome?.ok && outcome.data?.turnUuid === report.turnUuid) {
              await this.#retireUnstartedOperation({
                ...report, status: "interrupted", interruptedReason: signal.reason === "user" ? "user" : "shutdown",
              });
            }
            return outcome;
          }, { signal },
        );
      } catch (error) {
        this.logger.warn(`[Chorus] exact admission turn=${report.turnUuid} attempt=${attempt}: ${deliveryError(error)}`);
      }
      if (signal.aborted) break;
      if (result?.ok && result.data?.turnUuid === report.turnUuid) return report.turnUuid;
      const status = result?.status;
      if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
        this.logger.warn(`[Chorus] exact admission refused turn=${report.turnUuid} status=${status}; no subprocess started`);
        if ([404, 409].includes(status) && report.turnUuids.length > 1) onRejected(report);
        return null;
      }
      const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt - 1, 5));
      this.logger.warn(`[Chorus] exact admission unconfirmed turn=${report.turnUuid} attempt=${attempt} status=${Number(status) || "unknown"} retryInMs=${delay}`);
      await new Promise((resolve) => {
        const finish = () => {
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, delay);
        signal.addEventListener("abort", finish, { once: true });
        if (signal.aborted) finish();
      });
    }
    this.logger.info(`[Chorus] exact admission cancelled turn=${report.turnUuid}; no subprocess started`);
    await this.#retireUnstartedOperation({
      ...report, status: "interrupted", interruptedReason: signal.reason === "user" ? "user" : "shutdown",
    });
    if (signal.reason !== "user") this.onAdmissionCancelled(report.turnUuids, report.deliveryAdmissions);
    return null;
  }

  #setupWakeError(error) {
    // Additive spawner metadata is available before binary discovery/child creation.
    // Older injected spawners may omit it; do not invent a backend for their errors.
    if (!this.spawner.wakeErrorSource) return null;
    return createWakeError({
      source: this.spawner.wakeErrorSource, kind: "startup", message: error,
    }, { env: this.spawner.env, creds: this.spawner.creds ?? this.creds, secrets: [this.creds?.apiKey] });
  }

  async #retireUnstartedOperation(report) {
    try {
      const result = await deliveryRequest(signal => this.advanceTurn({ ...report, signal }));
      // Terminal retries are idempotent. A 404/409 means this exact row is gone
      // or already settled differently; no other turn is selected or changed.
      if (result?.ok || [404, 409].includes(result?.status)) return;
    } catch (err) {
      this.logger.warn(`[Chorus] Operation launch cleanup failed for ${report.turnUuid}: ${report.wakeRecoveryProtocol === 1 ? deliveryError(err) : err}`);
    }
    if (this.shuttingDown) return; // offline reconcile / pending backfill owns restart
    this.logger.warn(`[Chorus] Operation launch cleanup deferred for ${report.turnUuid}; retrying in 30s`);
    const timer = setTimeout(() => {
      this.operationRecoveryTimers.delete(timer);
      void this.#retireUnstartedOperation(report);
    }, 30_000);
    timer.unref?.();
    this.operationRecoveryTimers.add(timer);
  }

  /**
   * Report an interrupted/crashed outcome via the injected reporter. Never throws
   * into the wake path — a reporter failure is logged and swallowed (the reporter
   * itself already swallows, this is belt-and-braces).
   * @param {{ entityType: string, entityUuid: string }} entity
   * @param {"user"|"crash"} reason
   */
  async #report(entity, reason, sessionId = "") {
    try {
      await this.reportInterrupt(entity.entityType, entity.entityUuid, reason, ...(sessionId ? [sessionId] : []));
    } catch (err) {
      this.logger.warn(
        `[Chorus] reportInterrupt failed for ${entity.entityType}:${entity.entityUuid} (${reason}): ${err}`
      );
    }
  }

  /**
   * Advance the server-side DaemonSessionTurn for this wake (子1) via the injected
   * reporter. Identified server-side by the session business key (`sessionId`); the
   * optional `entity` ({ entityType, entityUuid }) lets the server stamp the weak
   * executionUuid link from the live execution row. An `interrupted` status carries
   * its classified `interruptedReason` (user/crash/shutdown). Never throws into the
   * wake path — a reporter failure is logged and swallowed (the REST reporter
   * already swallows; this is belt-and-braces, matching #report).
   *
   * `transcriptRelayError` (fix #444 follow-up) annotates a terminal turn whose transcript
   * upload finally failed — the reply was produced but never reached Chorus. Forwarded only
   * when set (a clean relay leaves it null so the field stays absent from the payload).
   * @param {{
   *   sessionId: string, status: "running"|"ended"|"interrupted",
   *   entity: { entityType: string, entityUuid: string }|null,
   *   interruptedReason?: "user"|"crash"|"shutdown"|"invalid_path"|null,
   *   transcriptRelayError?: string|null,
   *   usage?: import("./upload-hooks.mjs").TokenUsage|null,  forwarded only on a terminal edge
   *   backendSessionId?: string|null,
   *   coalescedCount?: number,  wakes coalesced into this turn; sent on → running only when > 1
   *   turnUuid?: string|null,   exact server turn correlation returned by → running
   *   wakeError?: ReturnType<typeof createWakeError>|null,
   *   admission?: object|null,
   *   rateLimits?: object[]|null,  plan-limit snapshots (Agents page v2); sent only on a terminal edge
   * }} report
   * @returns {Promise<string|null>} The resolved turn UUID on → running, else null.
   */
  async #advanceTurn({
    sessionId, status, entity, interruptedReason = null, transcriptRelayError = null, usage = null,
    backendSessionId = null, coalescedCount = 1, turnUuid = null, wakeError = null, admission = null, rateLimits = null,
  }) {
    try {
      const outcome = await this.advanceTurn({
        sessionId,
        ...(turnUuid ? { turnUuid } : {}),
        ...admission,
        status,
        entityType: entity?.entityType ?? null,
        entityUuid: entity?.entityUuid ?? null,
        ...(status === "interrupted" && interruptedReason ? { interruptedReason } : {}),
        ...(status === "interrupted" && ["crash", "invalid_path"].includes(interruptedReason) && wakeError
          ? { wakeError } : {}),
        ...(transcriptRelayError ? { transcriptRelayError } : {}),
        ...(usage ? { usage } : {}),
        ...(rateLimits ? { rateLimits } : {}),
        ...(backendSessionId ? { backendSessionId } : {}),
        ...(status === "running" && coalescedCount > 1 ? { coalescedCount } : {}),
      });
      return outcome?.ok && typeof outcome.data?.turnUuid === "string" && outcome.data.turnUuid
        ? outcome.data.turnUuid : null;
    } catch (err) {
      this.logger.warn(
        `[Chorus] advanceTurn failed for session ${sessionId} → ${status}: ${err}`
      );
      return null;
    }
  }
}
