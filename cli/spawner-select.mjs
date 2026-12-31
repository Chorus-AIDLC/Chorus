// cli/spawner-select.mjs
// Backend selection seam: maps the resolved agent type (daemon-agent.mjs) to a
// concrete Spawner instance. This is the ONLY place the daemon branches on the
// backend — the wake pipeline above it (queue, waker, directed delivery, headless
// guard, reporters) stays backend-agnostic and drives whichever spawner is
// injected purely through the shared wake(...) contract.
//
// The function is TOTAL: resolveAgentType has already rejected unknown values
// before this runs, so an UNRECOGNIZED type here is not a user error path — we
// fall back to the safe default (claude-code) rather than throw.
//
// The `offline` type is the ONE known value that must NEVER reach that default:
// it is a non-wakeable classification (an agent parked in daemon.json only for the
// `chorus mcp` proxy key), so it gets an explicit branch returning the
// OfflineSpawner — a fail-closed no-op that logs and never spawns a subprocess.
// Without this branch, adding `offline` to KNOWN_AGENTS would let it fall through
// and silently wake Claude — the exact fail-open bug this guards against.

import { ClaudeSpawner } from "./claude-spawner.mjs";
import { CodexSpawner } from "./codex-spawner.mjs";
import { CODEX_FAMILY } from "./codex-family.mjs";
import { DshSpawner } from "./dsh-spawner.mjs";
import { KiroSpawner } from "./kiro-spawner.mjs";
import { PiSpawner } from "./pi-spawner.mjs";
import { AgySpawner } from "./agy-spawner.mjs";
import { verifyKiroSessionOwnership, recordKiroSessionOwnership } from "./kiro-session-ownership.mjs";
import { workspaceUnsupportedReason } from "./workspace-settings.mjs";

/**
 * A fail-closed spawner for the `offline` agentType. It satisfies the shared
 * wake(...) contract so the daemon's pipeline stays backend-agnostic, but it never
 * spawns a process, never invokes `onChild` (so no server turn advances to
 * running), and never falls through to a real backend. It simply logs that the
 * agent is offline and resolves with a terminal no-op result (exitCode: null —
 * matching the "skipping wake" convention of the real backends when their CLI is
 * absent). An offline agent exists in daemon.json solely so `chorus mcp` can proxy
 * through its key; the daemon must not wake it.
 */
export class OfflineSpawner {
  /** @param {{ logger?: any }} [opts] */
  constructor({ logger } = {}) {
    this.logger = logger;
  }

  /**
   * @param {{ sessionId?: string }} [params]
   * @returns {Promise<{ sessionId: string, exitCode: null, isNew: false }>}
   */
  async wake({ sessionId } = {}) {
    this.logger?.warn?.(
      "[Chorus] agent backend is 'offline' — no local agent to wake; dropping this wake " +
        "(offline agents are proxied via `chorus mcp` only, never spawned).",
    );
    return { sessionId: sessionId ?? "", exitCode: null, isNew: false };
  }
}

/**
 * Construct the spawner backend for `agentType`.
 * @param {string} agentType  "claude-code" | "codex" | "trae" | "kiro" | "dsh" | "pi" | "agy" | "offline"
 *   (already validated upstream). "offline" → OfflineSpawner (fail-closed no-op).
 * @param {{ logger?: any, permissionMode?: "chorus"|"workspace"|"yolo", creds?: { url: string, apiKey: string } }} [opts]
 * @returns {import("./codex-spawner.mjs").Spawner}
 */
export function selectSpawner(agentType, opts = {}) {
  const { logger } = opts;
  if (agentType === "offline") {
    // Fail-closed: an offline agent has no local backend. Return the no-op spawner
    // explicitly so we NEVER fall through to the claude-code default below and wake
    // Claude for an agent the operator classified as offline.
    return new OfflineSpawner({ logger });
  }
  // Never let a backend without the posture run a "workspace" wake as something else.
  const unsupported = opts.permissionMode === "workspace" ? workspaceUnsupportedReason(agentType) : null;
  if (unsupported) throw new Error(unsupported);
  if (agentType === "codex") {
    return new CodexSpawner(opts);
  }
  if (agentType === "trae") {
    // TRAE CLI is a Codex fork speaking the same App Server protocol: the shared
    // CodexSpawner with the TRAE profile (traecli, TRAE_HOME, trae-* local maps).
    return new CodexSpawner({ ...opts, profile: CODEX_FAMILY.trae });
  }
  if (agentType === "kiro") {
    // Mapped Kiro sessions resume only when ~/.chorus/kiro-session-owners.json records
    // them as owned by this agent for this anchor (written by `chorus agents run` sync
    // and refreshed by the daemon after each resumed run). Injectable overrides win.
    return new KiroSpawner({
      verifySessionOwnershipFn: (o) => verifyKiroSessionOwnership(o, { logger }),
      recordSessionOwnershipFn: (rec) => { recordKiroSessionOwnership(rec, { logger }); },
      ...opts,
    });
  }
  if (agentType === "dsh") {
    return new DshSpawner(opts);
  }
  if (agentType === "pi") {
    // pi is a first-class wakeable backend — an explicit branch so it NEVER falls
    // through to the claude-code default below (nor is treated as offline).
    return new PiSpawner(opts);
  }
  if (agentType === "agy") {
    // Google Antigravity CLI: headless stream-json turn; conversation ids are
    // captured from its own stdout (agy-session-map.mjs), so no ownership store.
    return new AgySpawner(opts);
  }
  return new ClaudeSpawner(opts);
}
