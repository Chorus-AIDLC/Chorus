"use client";

// src/components/agent-team/idea-team-section.tsx
// add-swarm-cross-agent-delegation §9 / spec swarm-delegation-ui "Team section on the Idea
// panel". A compact card above the Idea's swarm runs: the orchestrator, the product delegate,
// the active / paused state (with its reason) and the online count per Team role. Private to
// the Team owner — on a managed Idea it renders only when the context carries `routing`; on an
// unmanaged Idea it renders from `viewerTeam` (the viewer's own Team on the project, which swarm
// recommendations read) with an "Unmanaged" state and no orchestrator / product delegate. The
// server returns either roster to the owner only, so anyone without a Team there sees nothing.

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Badge } from "@/components/ui/badge";
import { AgentAvatar } from "@/components/ui/agent-avatar";
import { cn } from "@/lib/utils";
import { AGENT_TEAM_ROLES } from "@/lib/agent-team-roles";
import { useRealtimeEntityTypeEvent } from "@/contexts/realtime-context";
import type { IdeaTeamContextDto } from "@/types/idea-team";
import { fetchIdeaTeamContext } from "@/components/swarm/swarm-client";
import { Users } from "lucide-react";
import { SWARM_TONE } from "@/components/swarm/swarm-status";
import { roleIcons } from "./role-icons";

const STATE_PILL: Record<"active" | "paused" | "unmanaged", string> = {
  active: SWARM_TONE.running.pill,
  paused: SWARM_TONE.attention.pill,
  unmanaged: SWARM_TONE.queued.pill,
};

export function IdeaTeamSection({ ideaUuid }: { ideaUuid: string }) {
  const t = useTranslations("ideaTeamSection");
  const roles = useTranslations("settings.teams.roles");
  const [context, setContext] = useState<IdeaTeamContextDto | null>(null);

  const load = useCallback(async () => {
    const result = await fetchIdeaTeamContext(ideaUuid);
    setContext(result.ok ? result.data : null);
  }, [ideaUuid]);

  useEffect(() => {
    setContext(null);
    void load();
  }, [load]);

  // Reassignment / delegation changes the Idea; re-read its Team state then.
  useRealtimeEntityTypeEvent("idea", (event) => {
    if (event.entityUuid === ideaUuid) void load();
  });

  if (!context) return null;
  const state = context.state;
  const managed = state !== "unmanaged";
  const routing = managed ? context.routing : null;
  const roster = managed ? routing?.roles : context.viewerTeam?.roles;
  if (!roster) return null;
  const product = routing?.productAgentUuid
    ? routing.roles.product.find((m) => m.agentUuid === routing.productAgentUuid) ?? null
    : null;

  return (
    <section className="mt-5" data-testid="idea-team-section">
      <div className="flex items-center gap-2">
        <Users className="size-4 text-muted-foreground" aria-hidden />
        <span className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">{t("title")}</span>
        <Badge className={cn("text-[10px]", STATE_PILL[state])} data-testid="idea-team-state" data-state={state}>
          {t(`state.${state}`)}
        </Badge>
      </div>
      <div className="mt-2 flex min-w-0 flex-col gap-2 rounded-md border border-border bg-card p-3 text-xs">
        {state === "paused" && (
          <p className="text-muted-foreground [overflow-wrap:anywhere]" data-testid="idea-team-reason">
            {t("pausedBecause", { reason: context.reason && t.has(`reason.${context.reason}`) ? t(`reason.${context.reason}`) : (context.reason ?? t("reason.unknown")) })}
          </p>
        )}
        {!managed && (
          <p className="text-muted-foreground [overflow-wrap:anywhere]" data-testid="idea-team-unmanaged-hint">
            {t("unmanagedHint")}
          </p>
        )}
        {managed && <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1.5">
          <dt className="text-muted-foreground">{t("orchestrator")}</dt>
          <dd className="flex min-w-0 items-center gap-1.5 text-foreground" data-testid="idea-team-orchestrator">
            {context.orchestrator ? (
              <>
                <AgentAvatar name={context.orchestrator.agentName} size="xs" animate={false} className="shrink-0" />
                <span className="truncate" title={context.orchestrator.agentName}>{context.orchestrator.agentName}</span>
              </>
            ) : t("none")}
          </dd>
          <dt className="text-muted-foreground">{t("productDelegate")}</dt>
          <dd className="flex min-w-0 items-center gap-1.5 text-foreground" data-testid="idea-team-product">
            {product ? (
              <>
                <AgentAvatar name={product.agentName} size="xs" animate={false} className="shrink-0" />
                <span className="truncate" title={product.agentName}>{product.agentName}</span>
              </>
            ) : <span className="text-muted-foreground">{t("noProductDelegate")}</span>}
          </dd>
        </dl>}
        <ul className="flex min-w-0 flex-wrap gap-1.5" aria-label={t("onlinePerRole")} data-testid="idea-team-roles">
          {AGENT_TEAM_ROLES.map((role) => {
            const members = roster[role] ?? [];
            const online = members.filter((m) => m.online).length;
            const Icon = roleIcons[role];
            return (
              <li
                key={role}
                className="flex items-center gap-1 rounded-md border border-border bg-secondary px-1.5 py-0.5 text-[11px] text-muted-foreground"
                title={roles(`${role}.description`)}
                data-testid="idea-team-role"
                data-role={role}
              >
                <Icon className="h-3 w-3" aria-hidden />
                <span className="text-foreground">{roles(`${role}.name`)}</span>
                <span className="tabular-nums">{t("onlineCount", { online, total: members.length })}</span>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}
