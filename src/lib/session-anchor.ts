// Shared session business keys. Idea and ad-hoc keys remain unchanged.
export type SessionAnchorEntityType = "task" | "proposal" | "idea";
export type SessionAnchor =
  | { kind: "idea"; sessionId: string }
  | { kind: "task"; sessionId: string; entityType: "task"; entityUuid: string }
  | { kind: "review"; sessionId: string; entityType: SessionAnchorEntityType; entityUuid: string }
  // add-swarm-run-single-agent §3.6: one top-level session per swarm worker attempt.
  | { kind: "swarm"; sessionId: string; workerUuid: string; attempt: number }
  | { kind: "adhoc"; sessionId: string };

const SWARM_ANCHOR_RE = /^swarm:([^:\s]+):([1-9]\d*)$/;

export function formatSessionAnchor(
  kind: "idea" | "task" | "review",
  entityType: SessionAnchorEntityType,
  entityUuid: string,
): string {
  if (kind === "idea") return entityUuid;
  return kind === "task" ? `task:${entityUuid}` : `review:${entityType}:${entityUuid}`;
}

/** `swarm:<workerUuid>:<attempt>` — the session key of one swarm worker attempt. */
export function formatSwarmAnchor(workerUuid: string, attempt: number): string {
  return `swarm:${workerUuid}:${attempt}`;
}

export function parseSessionAnchor(sessionId: string, directIdeaUuid?: string | null): SessionAnchor {
  const task = /^task:([^:\s]+)$/.exec(sessionId);
  if (task) return { kind: "task", sessionId, entityType: "task", entityUuid: task[1] };
  const review = /^review:(task|proposal|idea):([^:\s]+)$/.exec(sessionId);
  if (review) return { kind: "review", sessionId, entityType: review[1] as SessionAnchorEntityType, entityUuid: review[2] };
  const swarm = SWARM_ANCHOR_RE.exec(sessionId);
  if (swarm) return { kind: "swarm", sessionId, workerUuid: swarm[1], attempt: Number(swarm[2]) };
  return { kind: sessionId === directIdeaUuid ? "idea" : "adhoc", sessionId };
}
