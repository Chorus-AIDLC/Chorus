"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { useRelativeTime } from "@/components/agent-presence/hooks";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { DashboardAgent } from "@/services/agent-dashboard.service";
import { AgentLimits, AgentUsage } from "../agent-usage";
import { getAgentBackLink, getAgentTab } from "../navigation";
import { SessionList } from "../session-list";

export type AgentSummary = Pick<
  DashboardAgent,
  "online" | "lastHeartbeatAt" | "busyPct" | "historyComplete" | "activeSessions" | "tokens" | "planLimits" | "limits"
> & {
  ownerName: string | null;
  generatedAt: string;
};

function SummaryMetrics({ summary }: { summary: AgentSummary }) {
  const t = useTranslations("agentsDashboard");
  const page = useTranslations("agentPage");
  const common = useTranslations("common");
  const format = useFormatter();
  const relativeTime = useRelativeTime();
  const generatedAt = new Date(summary.generatedAt);

  return (
    <Card className="py-4">
      <CardContent className="space-y-3 px-4">
        <dl className="grid grid-cols-2 gap-x-4 gap-y-3 text-sm lg:grid-cols-5">
          <div className="min-w-0">
            <dt className="text-muted-foreground">{t("owner")}</dt>
            <dd className="[overflow-wrap:anywhere]">{summary.ownerName ?? common("unknown")}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{t("activeSessions")}</dt>
            <dd className="tabular-nums">{format.number(summary.activeSessions.length)}</dd>
          </div>
          <div>
            <dt className="text-muted-foreground">{t("heartbeat")}</dt>
            <dd>{summary.lastHeartbeatAt ? (
              <time dateTime={summary.lastHeartbeatAt}>{relativeTime(summary.lastHeartbeatAt, generatedAt.getTime())}</time>
            ) : common("unknown")}</dd>
          </div>
          {(["24h", "7d"] as const).map(window => (
            <div key={window}>
              <dt className="text-muted-foreground">{t(window === "24h" ? "busy24h" : "busy7d")}</dt>
              <dd className="tabular-nums">
                {format.number(summary.busyPct[window], { style: "unit", unit: "percent" })}
                {!summary.historyComplete[window] && <div className="text-xs text-muted-foreground">{t("partialHistory")}</div>}
              </dd>
            </div>
          ))}
        </dl>
        <time dateTime={summary.generatedAt} className="block text-xs text-muted-foreground">
          {page("asOf", { time: format.dateTime(generatedAt, { dateStyle: "medium", timeStyle: "medium" }) })}
        </time>
      </CardContent>
    </Card>
  );
}

export function AgentDetail({ name, summary, backLink, capabilities, children }: {
  name: string;
  summary: AgentSummary | null;
  backLink: ReturnType<typeof getAgentBackLink>;
  capabilities: ReactNode;
  children: ReactNode;
}) {
  const t = useTranslations("agentPage");
  const dashboard = useTranslations("agentsDashboard");
  const searchParams = useSearchParams();
  const requestedTab = getAgentTab({ tab: searchParams?.get("tab") ?? undefined });
  const activeTab = requestedTab === "sessions" && !summary ? "capabilities" : requestedTab;
  const generatedAt = summary && new Date(summary.generatedAt);

  function updateTab(value: string) {
    const url = new URL(window.location.href);
    if (value === "capabilities") url.searchParams.delete("tab");
    else url.searchParams.set("tab", value);
    window.history.replaceState(null, "", url);
  }

  return (
    <section className="min-w-0 space-y-4 p-4 md:p-6" aria-labelledby="agent-heading">
      <Link href={backLink.href} className="inline-flex items-center gap-2 rounded-sm text-sm text-muted-foreground hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
        <ArrowLeft className="size-4" aria-hidden="true" />
        {t(backLink.destination === "agents" ? "backToAgents" : "backToSettings")}
      </Link>
      <header className="space-y-4">
        <div className="flex flex-wrap items-center gap-3">
          <h1 id="agent-heading" className="min-w-0 text-2xl font-semibold tracking-tight [overflow-wrap:anywhere]">{name}</h1>
          {summary && <Badge variant={summary.online ? "success" : "secondary"}>{dashboard(summary.online ? "online" : "offline")}</Badge>}
        </div>
        {summary && <SummaryMetrics summary={summary} />}
      </header>
      {summary && generatedAt && (
        <>
          <AgentUsage tokens={summary.tokens} planLimits={summary.planLimits} now={generatedAt} />
          <Card className="py-4">
            <CardContent className="px-4"><AgentLimits limits={summary.limits} now={generatedAt} /></CardContent>
          </Card>
        </>
      )}
      {capabilities ? (
        <Tabs value={activeTab} onValueChange={updateTab} className="gap-4">
          <TabsList aria-label={t("tabsLabel")}>
            <TabsTrigger value="capabilities">{t("capabilities")}</TabsTrigger>
            {summary && <TabsTrigger value="sessions">{t("sessions")}</TabsTrigger>}
            <TabsTrigger value="limits">{t("limits")}</TabsTrigger>
          </TabsList>
          <TabsContent value="capabilities">{capabilities}</TabsContent>
          {summary && (
            <TabsContent value="sessions">
              <Card className="py-4">
                <CardContent className="px-4"><SessionList sessions={summary.activeSessions} /></CardContent>
              </Card>
            </TabsContent>
          )}
          <TabsContent value="limits" forceMount className="data-[state=inactive]:hidden">{children}</TabsContent>
        </Tabs>
      ) : children}
    </section>
  );
}
