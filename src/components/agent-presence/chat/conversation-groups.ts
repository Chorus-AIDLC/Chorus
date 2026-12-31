import { parseSessionAnchor } from "@/lib/session-anchor";
import type { ConversationRow } from "./conversation-list";

// Child conversations of an Idea: Task / Review sessions and swarm worker attempts.
function isChildAnchor(kind: string): boolean {
  return kind === "task" || kind === "review" || kind === "swarm";
}

/**
 * "worker n · attempt k" label parts of a swarm attempt session (null for any other
 * session). The attempt comes from the anchor; the worker's 1-based index from the
 * session title the dispatcher writes (`Swarm worker <n> · attempt <k>`).
 */
export function swarmSessionLabel(session: { sessionId: string; title?: string | null }): { worker: number | null; attempt: number } | null {
  const anchor = parseSessionAnchor(session.sessionId);
  if (anchor.kind !== "swarm") return null;
  const worker = /worker\s+(\d+)/i.exec(session.title ?? "");
  return { worker: worker ? Number(worker[1]) : null, attempt: anchor.attempt };
}

export function conversationKey(session: { sessionId: string; directIdeaUuid: string | null }): string {
  const anchor = parseSessionAnchor(session.sessionId, session.directIdeaUuid);
  if (isChildAnchor(anchor.kind)) return `daemon_session:${session.sessionId}`;
  return session.directIdeaUuid ? `idea:${session.directIdeaUuid}` : `daemon_session:${session.sessionId}`;
}

export interface ConversationGroup {
  key: string;
  ideaUuid: string | null;
  ideaTitle: string | null;
  parents: ConversationRow[];
  children: ConversationRow[];
}

// Loaded pages can contain children before (or without) their Idea session. Keep
// a stable Idea group in either case, ordered by its most recent loaded activity.
export function groupConversationRows(rows: ConversationRow[]): ConversationGroup[] {
  const groups = new Map<string, ConversationGroup>();
  for (const row of rows) {
    const ideaUuid = row.session.directIdeaUuid;
    const key = ideaUuid ? `idea:${ideaUuid}` : conversationKey(row.session);
    let group = groups.get(key);
    if (!group) {
      group = { key, ideaUuid, ideaTitle: null, parents: [], children: [] };
      groups.set(key, group);
    }
    group.ideaTitle ??= row.session.ideaTitle?.trim() || null;
    const anchor = parseSessionAnchor(row.session.sessionId, ideaUuid);
    if (ideaUuid && isChildAnchor(anchor.kind)) {
      group.children.push(row);
    } else {
      group.parents.push(row);
    }
  }
  return [...groups.values()];
}
