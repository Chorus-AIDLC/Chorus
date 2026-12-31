"use client";

import { SwarmMark } from "@/components/swarm/swarm-mark";

// src/components/swarm/swarm-session-link.tsx
// "Part of swarm: {goal}" back-link on a swarm worker's session in the Agent Session modal
// (redesign-swarm-ui §4.4). The session id `swarm:<workerUuid>:<attempt>` names the worker,
// not the run, so the run is found client-side: the session's Idea → that Idea's runs →
// the run whose workers include this worker (newest first, a bounded number of reads).
// Clicking it closes the session modal and opens the run view on that worker.

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Button } from "@/components/ui/button";
import { parseSessionAnchor } from "@/lib/session-anchor";
import { useAgentPresenceOptional } from "@/contexts/agent-presence-context";
import { fetchIdeaSwarmRuns, fetchSwarmRun } from "./swarm-client";
import { useSwarmModalOptional } from "./swarm-modal-context";

/** At most this many of the Idea's newest runs are read, all in parallel (one round trip). */
const MAX_RUNS_SCANNED = 8;
const cache = new Map<string, { runUuid: string; goal: string }>();

export async function resolveWorkerRun(ideaUuid: string, workerUuid: string): Promise<{ runUuid: string; goal: string } | null> {
  const cached = cache.get(workerUuid);
  if (cached) return cached;
  const list = await fetchIdeaSwarmRuns(ideaUuid);
  if (!list.ok || !Array.isArray(list.data)) return null;
  // A requested run has no workers yet; the list item carries no worker uuids, so the
  // candidates' details are read together rather than one after another.
  const candidates = list.data.filter((r) => r.status !== "requested").slice(0, MAX_RUNS_SCANNED);
  const details = await Promise.all(candidates.map((candidate) => fetchSwarmRun(candidate.uuid)));
  const match = details.find((d) => d.ok && d.data.workers.some((w) => w.uuid === workerUuid));
  const found = match && match.ok ? { runUuid: match.data.uuid, goal: match.data.requestGoal ?? match.data.goal } : null;
  if (found) cache.set(workerUuid, found);
  return found;
}

export function SwarmSessionBackLink({ sessionId, directIdeaUuid }: { sessionId: string; directIdeaUuid: string | null }) {
  const swarm = useSwarmModalOptional();
  // Outside the dashboard shell (no swarm modal) there is nothing to link to.
  if (!swarm || parseSessionAnchor(sessionId, directIdeaUuid).kind !== "swarm") return null;
  return <BackLink sessionId={sessionId} directIdeaUuid={directIdeaUuid} swarm={swarm} />;
}

function BackLink({ sessionId, directIdeaUuid, swarm }: {
  sessionId: string;
  directIdeaUuid: string | null;
  swarm: NonNullable<ReturnType<typeof useSwarmModalOptional>>;
}) {
  const t = useTranslations("swarm");
  const presence = useAgentPresenceOptional();
  const anchor = parseSessionAnchor(sessionId, directIdeaUuid);
  const workerUuid = anchor.kind === "swarm" ? anchor.workerUuid : null;
  const [run, setRun] = useState<{ key: string; value: { runUuid: string; goal: string } | null } | null>(null);

  useEffect(() => {
    if (!workerUuid || !directIdeaUuid) return;
    let cancelled = false;
    void resolveWorkerRun(directIdeaUuid, workerUuid).then((value) => {
      if (!cancelled) setRun({ key: workerUuid, value });
    });
    return () => {
      cancelled = true;
    };
  }, [workerUuid, directIdeaUuid]);

  const resolved = run && run.key === workerUuid ? run.value : null;
  if (!workerUuid || !resolved) return null;
  return (
    <div className="flex min-w-0 shrink-0 items-center gap-2 border-b border-border bg-secondary/60 px-4 py-1.5 text-xs" data-testid="swarm-session-backlink">
      <SwarmMark className="h-3.5 w-3.5 shrink-0" />
      <Button
        variant="link"
        className="h-auto min-w-0 shrink justify-start p-0 text-xs text-foreground"
        title={t("sessionLink.partOf", { goal: resolved.goal })}
        onClick={() => {
          presence?.setModalOpen(false);
          swarm.openSwarmRun(resolved.runUuid, { workerUuid });
        }}
      >
        <span className="truncate">{t("sessionLink.partOf", { goal: resolved.goal })}</span>
      </Button>
    </div>
  );
}
