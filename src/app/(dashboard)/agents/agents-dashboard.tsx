"use client";

import { CapabilityChips } from "./capabilities";
import {
  agentListParams,
  capabilityTypes,
  getAgentDetailHref,
  initialDirection,
  parseAgentListState,
  sortColumns,
  type CapabilityFilter,
  type Sort,
  type SortColumn,
} from "./navigation";
import { Input } from "@/components/ui/input";
import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ArrowDown, ArrowUp, ArrowUpDown, Grid2X2, List } from "lucide-react";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { useRelativeTime } from "@/components/agent-presence/hooks";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useElementWidth } from "@/hooks/use-element-width";
import { useStoredChoice } from "@/hooks/use-stored-choice";
import { cn } from "@/lib/utils";
import type { DashboardListAgent } from "@/services/agent-dashboard.service";
import { AgentLimits } from "./agent-usage";
import { useAgentDashboard } from "./use-agent-dashboard";

const BUSY_WINDOWS = ["24h", "7d"] as const;
const VIEW_MODES = ["list", "grid"] as const;

// List cells by table-container width: wrap >= 1024px, truncate 768-1023px (full text in
// `title`), scroll < 768px (truncated, table keeps a 768px minimum width).
export type ListOverflow = "wrap" | "truncate" | "scroll";
export const LIST_WRAP_MIN_WIDTH = 1024;
export const LIST_MIN_TABLE_WIDTH = 768;
// A mode is left only this far below its threshold, wider than a ~17px classic scrollbar at zoom
// above ~55%, so a mode change that toggles the page scrollbar cannot flip the mode back.
export const LIST_MODE_HYSTERESIS = 32;

export function listOverflow(width: number | null, current: ListOverflow | null = null): ListOverflow {
  // Unmeasured (SSR, first paint): desktop behavior.
  if (width === null) return "wrap";
  const wrapMin = LIST_WRAP_MIN_WIDTH - (current === "wrap" ? LIST_MODE_HYSTERESIS : 0);
  const truncateMin = LIST_MIN_TABLE_WIDTH - (current === "wrap" || current === "truncate" ? LIST_MODE_HYSTERESIS : 0);
  if (width >= wrapMin) return "wrap";
  return width >= truncateMin ? "truncate" : "scroll";
}

// The first measurement starts from the mode already painted, not from scratch.
const measureOverflow = (width: number, previous: ListOverflow | null) => listOverflow(width, previous ?? listOverflow(null));

type SizedColumn = SortColumn | "owner";

/** `status` fits the longest badge (Japanese, Korean) at any table width; `planLimits` takes the rest. */
const COLUMN_WIDTH: Record<SizedColumn, string> = {
  name: "w-[17%]",
  owner: "w-[11%]",
  status: "w-[5.75rem]",
  heartbeat: "w-[12%]",
  "24h": "w-[10%]",
  "7d": "w-[10%]",
};

/** Long text in a list cell: wraps in "wrap" mode, otherwise one line with the full text on hover. */
function CellText({ text, overflow }: { text: string; overflow: ListOverflow }) {
  const truncate = overflow !== "wrap";
  return (
    <span
      className={cn("block min-w-0", truncate ? "truncate" : "whitespace-normal [overflow-wrap:anywhere]")}
      title={truncate ? text : undefined}
    >
      {text}
    </span>
  );
}

const SORT_LABEL_KEYS = {
  name: "name",
  status: "status",
  heartbeat: "heartbeat",
  "24h": "busy24h",
  "7d": "busy7d",
} as const satisfies Record<SortColumn, string>;
const VIEW_MODE_KEY = "chorus_agents_view_mode";

function compareHeartbeat(a: DashboardListAgent, b: DashboardListAgent) {
  return (a.lastHeartbeatAt ?? "").localeCompare(b.lastHeartbeatAt ?? "");
}

function compareAgents(a: DashboardListAgent, b: DashboardListAgent, sort: Sort, locale: string) {
  const byName = () => a.name.localeCompare(b.name, locale);
  const direction = sort.direction === "ascending" ? 1 : -1;

  switch (sort.column) {
    case "name":
      return direction * byName();
    case "status":
      return direction * (Number(a.online) - Number(b.online)) || compareHeartbeat(b, a) || byName();
    case "heartbeat":
      if (!a.lastHeartbeatAt || !b.lastHeartbeatAt) {
        return Number(Boolean(b.lastHeartbeatAt)) - Number(Boolean(a.lastHeartbeatAt)) || byName();
      }
      return direction * compareHeartbeat(a, b) || byName();
    default:
      return direction * (a.busyPct[sort.column] - b.busyPct[sort.column]) || byName();
  }
}

function Heartbeat({ agent, generatedAt }: { agent: DashboardListAgent; generatedAt: Date }) {
  const common = useTranslations("common");
  const relativeTime = useRelativeTime();
  if (!agent.lastHeartbeatAt) return common("unknown");
  return <time dateTime={agent.lastHeartbeatAt}>{relativeTime(agent.lastHeartbeatAt, generatedAt.getTime())}</time>;
}

function BusyPercent({ agent, window }: { agent: DashboardListAgent; window: (typeof BUSY_WINDOWS)[number] }) {
  const t = useTranslations("agentsDashboard");
  const format = useFormatter();
  return (
    <>
      <div>{format.number(agent.busyPct[window], { style: "unit", unit: "percent" })}</div>
      {!agent.historyComplete[window] && <div className="text-xs text-muted-foreground">{t("partialHistory")}</div>}
    </>
  );
}

function AgentCard({ agent, generatedAt, href }: { agent: DashboardListAgent; generatedAt: Date; href: string }) {
  const t = useTranslations("agentsDashboard");
  const common = useTranslations("common");

  return (
    <Card className="h-full gap-4 py-4" data-testid="agent-card">
      <CardHeader className="px-4">
        <div className="flex items-start justify-between gap-2">
          <CardTitle className="min-w-0 break-words"><Link className="hover:underline" href={href} prefetch={false}>{agent.name}</Link></CardTitle>
          <Badge variant={agent.online ? "success" : "secondary"}>{t(agent.online ? "online" : "offline")}</Badge>
        </div>
        <p className="text-sm text-muted-foreground">{agent.owner?.name ?? common("unknown")}</p>
        <CapabilityChips items={agent.capabilities} />
      </CardHeader>
      <CardContent className="space-y-4 px-4 text-sm">
        <dl className="grid grid-cols-3 gap-x-4 gap-y-2">
          <div>
            <dt className="text-muted-foreground" title={t("heartbeatHint")}>{t("heartbeat")}</dt>
            <dd><Heartbeat agent={agent} generatedAt={generatedAt} /></dd>
          </div>
          {BUSY_WINDOWS.map((window) => (
            <div key={window}>
              <dt className="text-muted-foreground">{t(SORT_LABEL_KEYS[window])}</dt>
              <dd className="tabular-nums"><BusyPercent agent={agent} window={window} /></dd>
            </div>
          ))}
        </dl>
        <div className="space-y-1">
          <p className="text-muted-foreground">{t("planLimits")}</p>
          <AgentLimits limits={agent.limits} now={generatedAt} compact />
        </div>
      </CardContent>
    </Card>
  );
}

export function AgentsDashboard({
  canViewAgents,
  checkingAccess = false,
  refreshSession,
}: {
  canViewAgents: boolean;
  checkingAccess?: boolean;
  refreshSession?: () => Promise<boolean>;
}) {
  const t = useTranslations("agentsDashboard");
  const common = useTranslations("common");
  const locale = useLocale();
  const format = useFormatter();
  const { dashboard, status } = useAgentDashboard(canViewAgents, refreshSession);
  const searchParams = useSearchParams();
  const urlSearch = searchParams?.toString() ?? "";
  const syncedSearch = useRef(urlSearch);
  const [listState, setListState] = useState(() => parseAgentListState(searchParams));
  const { query, type, sort } = listState;
  const forbidden = !checkingAccess && (!canViewAgents || status === "forbidden");
  const generatedAt = dashboard && !forbidden ? new Date(dashboard.generatedAt) : null;
  const caps = useTranslations("agentCapabilities");
  const needle = query.trim().toLowerCase();
  const allAgents = dashboard?.agents ?? [];
  const agents = allAgents.filter(agent => (!needle && type === "all") ||
    Array.isArray(agent.capabilities) && agent.capabilities.some(item => (type === "all" || item.type === type) && item.name.toLowerCase().includes(needle))
  ).sort((a, b) => compareAgents(a, b, sort, locale));
  const [viewMode, setViewMode] = useStoredChoice(VIEW_MODE_KEY, VIEW_MODES, "list");
  const [tableRef, measuredOverflow] = useElementWidth<HTMLDivElement, ListOverflow>(measureOverflow);
  const overflow = measuredOverflow ?? listOverflow(null);

  useEffect(() => {
    let canWriteUrl = true;

    function restoreNavigatedFilters(params: URLSearchParams) {
      const search = params.toString();
      if (search === syncedSearch.current) return false;
      syncedSearch.current = search;
      // A bare sidebar link keeps the current filters. Explicit filters in a
      // soft navigation take precedence over any pending edits from the old URL.
      if (!["q", "type", "sort", "dir"].some(key => params.has(key))) return false;
      canWriteUrl = false;
      setListState(parseAgentListState(params));
      return true;
    }

    const currentUrl = new URL(window.location.href);
    if (currentUrl.pathname === "/agents" && restoreNavigatedFilters(currentUrl.searchParams)) return;

    function commitListUrl() {
      if (!canWriteUrl) return;
      const url = new URL(window.location.href);
      if (url.pathname !== "/agents" || restoreNavigatedFilters(url.searchParams)) return;
      const params = agentListParams(listState, url.searchParams).toString();
      if (params !== url.searchParams.toString()) {
        url.search = params;
        syncedSearch.current = params;
        window.history.replaceState(null, "", url);
      }
    }

    // Batch rapid input. A direct link click flushes the history entry before
    // Next navigates, and a bare /agents sidebar navigation re-runs this effect.
    const timer = window.setTimeout(commitListUrl, 350);
    function beforeLinkNavigation(event: MouseEvent) {
      const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
      if (!link || event.defaultPrevented || event.button !== 0 ||
        event.ctrlKey || event.metaKey || event.shiftKey || event.altKey ||
        link.hasAttribute("download") || (link.getAttribute("target") ?? "_self") !== "_self") return;
      window.clearTimeout(timer);
      commitListUrl();
    }
    function readHistoryEntry() {
      window.clearTimeout(timer);
      if (window.location.pathname === "/agents") {
        const params = new URLSearchParams(window.location.search);
        syncedSearch.current = params.toString();
        canWriteUrl = false;
        setListState(parseAgentListState(params));
      }
    }

    document.addEventListener("click", beforeLinkNavigation, true);
    window.addEventListener("pagehide", commitListUrl);
    window.addEventListener("popstate", readHistoryEntry);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("click", beforeLinkNavigation, true);
      window.removeEventListener("pagehide", commitListUrl);
      window.removeEventListener("popstate", readHistoryEntry);
    };
  }, [listState, urlSearch]);

  function setSort(update: (current: Sort) => Sort) {
    setListState((current) => ({ ...current, sort: update(current.sort) }));
  }

  function detailHref(uuid: string) {
    return getAgentDetailHref(uuid, { from: "agents", state: listState });
  }

  const sortLabel = (column: SortColumn) => t(SORT_LABEL_KEYS[column]);

  function sortHeader(column: SortColumn, label: string) {
    const active = sort.column === column;
    const Icon = !active ? ArrowUpDown : sort.direction === "ascending" ? ArrowUp : ArrowDown;
    return (
      <TableHead key={column} scope="col" aria-sort={active ? sort.direction : undefined} className={COLUMN_WIDTH[column]}>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="-mx-2 h-auto min-h-8 max-w-[calc(100%+1rem)] gap-1 whitespace-normal px-2 py-1 text-left has-[>svg]:px-2"
          title={column === "heartbeat" ? t("heartbeatHint") : undefined}
          onClick={() => setSort((current) => ({
            column,
            direction: current.column === column
              ? current.direction === "ascending" ? "descending" : "ascending"
              : initialDirection(column),
          }))}
        >
          {label}
          <Icon aria-hidden="true" className="size-4 text-muted-foreground" />
        </Button>
      </TableHead>
    );
  }

  return (
    <section className="min-w-0 space-y-4 p-4 md:p-6" aria-labelledby="agents-heading">
      <header className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h1 id="agents-heading" className="text-2xl font-semibold tracking-tight">{t("title")}</h1>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {generatedAt && (
            <time dateTime={generatedAt.toISOString()} className="text-sm text-muted-foreground">
              {t("lastRefreshed", { time: format.dateTime(generatedAt, { dateStyle: "medium", timeStyle: "medium" }) })}
            </time>
          )}
          {!checkingAccess && !forbidden && (
            <div role="group" aria-label={t("viewMode")} className="hidden self-center overflow-hidden rounded-lg border border-[#E5E2DC] dark:border-[#2a2a2e] md:flex">
              {VIEW_MODES.map((mode) => {
                const Icon = mode === "list" ? List : Grid2X2;
                return (
                  <Button
                    key={mode}
                    type="button"
                    variant="ghost"
                    size="sm"
                    aria-pressed={viewMode === mode}
                    onClick={() => setViewMode(mode)}
                    className={`flex items-center gap-1.5 rounded-none px-2.5 py-1.5 text-xs font-medium transition-colors ${
                      viewMode === mode ? "bg-secondary text-primary" : "text-muted-foreground hover:text-foreground"
                    }`}
                  >
                    <Icon aria-hidden="true" className="h-3.5 w-3.5" />
                    {t(mode === "list" ? "listView" : "gridView")}
                  </Button>
                );
              })}
            </div>
          )}
        </div>
      </header>

      {forbidden ? (
        <p role="alert" className="rounded-md border p-4 text-sm">{t("forbidden")}</p>
      ) : (
        <>
          {status === "loading" && <p role="status" className="text-sm text-muted-foreground">{t("loading")}</p>}
          {status === "error" && <p role="alert" className="rounded-md border p-4 text-sm">{t("error")}</p>}
          {status === "ready" && !allAgents.length && <p className="text-sm text-muted-foreground">{t("empty")}</p>}
          {generatedAt && allAgents.length > 0 && (
            <>
              <div className="flex flex-wrap gap-2">
                <Input type="search" className="max-w-sm" aria-label={caps("search")} placeholder={caps("search")}
                  value={query} onChange={(event) => {
                    const query = event.target.value;
                    setListState((current) => ({ ...current, query }));
                  }} />
                <Select value={type} onValueChange={(type) => {
                  setListState((current) => ({ ...current, type: type as CapabilityFilter }));
                }}>
                  <SelectTrigger aria-label={caps("all")}><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{caps("all")}</SelectItem>
                    {capabilityTypes.map(key => <SelectItem key={key} value={key}>{caps(key)}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>
              {!agents.length && <p role="status">{caps("none")}</p>}
              {viewMode === "grid" && (
                <div className="hidden space-y-4 md:block">
                  <div className="flex items-center gap-2 text-sm">
                    <Label htmlFor="agents-sort" className="font-normal text-muted-foreground">{t("sortBy")}</Label>
                    <Select
                      value={sort.column}
                      onValueChange={(value) => {
                        const column = value as SortColumn;
                        setSort(() => ({ column, direction: initialDirection(column) }));
                      }}
                    >
                      <SelectTrigger id="agents-sort" size="sm">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {sortColumns.map((column) => <SelectItem key={column} value={column}>{sortLabel(column)}</SelectItem>)}
                      </SelectContent>
                    </Select>
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      aria-label={t(sort.direction === "ascending" ? "sortDescending" : "sortAscending")}
                      title={t(sort.direction === "ascending" ? "sortDescending" : "sortAscending")}
                      onClick={() => setSort((current) => ({
                        ...current,
                        direction: current.direction === "ascending" ? "descending" : "ascending",
                      }))}
                    >
                      {sort.direction === "ascending" ? <ArrowUp aria-hidden="true" className="size-4" /> : <ArrowDown aria-hidden="true" className="size-4" />}
                    </Button>
                  </div>
                  <ul aria-labelledby="agents-heading" className="grid grid-cols-1 gap-4 md:grid-cols-2 lg:grid-cols-3">
                    {agents.map((agent) => (
                      <li key={agent.uuid} className="min-w-0">
                        <AgentCard agent={agent} generatedAt={generatedAt} href={detailHref(agent.uuid)} />
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {/* Grid mode is desktop-only, like Projects; below md the table stays. */}
              <div
                ref={tableRef}
                data-overflow={overflow}
                className={cn("overflow-hidden rounded-md border", viewMode === "grid" && "md:hidden")}
              >
                <Table aria-labelledby="agents-heading" className={cn("table-fixed", overflow === "scroll" && "min-w-[768px]")}>
                  <TableHeader>
                    <TableRow className="[&>th]:whitespace-normal">
                      {sortHeader("name", sortLabel("name"))}
                      <TableHead scope="col" className={COLUMN_WIDTH.owner}>{t("owner")}</TableHead>
                      {sortHeader("status", sortLabel("status"))}
                      {sortHeader("heartbeat", sortLabel("heartbeat"))}
                      {BUSY_WINDOWS.map((window) => sortHeader(window, sortLabel(window)))}
                      <TableHead scope="col">{t("planLimits")}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {agents.map((agent) => (
                      <TableRow key={agent.uuid} className="[&>td]:align-top [&>td]:whitespace-normal">
                        <TableCell className="font-medium">
                          <Link className="hover:underline" href={detailHref(agent.uuid)} prefetch={false}><CellText text={agent.name} overflow={overflow} /></Link>
                          <CapabilityChips items={agent.capabilities} />
                        </TableCell>
                        <TableCell>
                          <CellText text={agent.owner?.name ?? common("unknown")} overflow={overflow} />
                        </TableCell>
                        <TableCell><Badge variant={agent.online ? "success" : "secondary"}>{t(agent.online ? "online" : "offline")}</Badge></TableCell>
                        <TableCell><Heartbeat agent={agent} generatedAt={generatedAt} /></TableCell>
                        {BUSY_WINDOWS.map((window) => (
                          <TableCell key={window} className="tabular-nums">
                            <BusyPercent agent={agent} window={window} />
                          </TableCell>
                        ))}
                        <TableCell><AgentLimits limits={agent.limits} now={generatedAt} compact /></TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </>
          )}
        </>
      )}
    </section>
  );
}
