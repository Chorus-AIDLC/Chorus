"use client";

import { AlertTriangle, Check, Minus, OctagonX } from "lucide-react";
import { useFormatter, useTranslations } from "next-intl";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { CREDENTIAL_KINDS, PLAN_LIMIT_WINDOWS, type CredentialKind } from "@/lib/plan-limit-constants";
import type { AgentLimitState, LimitState, WindowLimitState } from "@/lib/plan-limit-state";
import { formatCompactTokens, headlineTokenTotal } from "@/lib/token-usage-format";
import { cn } from "@/lib/utils";
import type { AgentTokens, TokenTotals } from "@/services/agent-token-usage.service";
import type { PlanLimitEntry } from "@/services/plan-limit.service";

type TokenWindow = "h24" | "d7";
// Sources the dashboard can never count (PRD FR-2 / out of scope).
const ALWAYS_UNCOUNTED = ["unreportedSessions", "handStartedCodex"] as const;
type UncountedSource = (typeof ALWAYS_UNCOUNTED)[number] | "handStartedClaude";

type LimitValue = Pick<PlanLimitEntry, "usedPercent" | "observedAt" | "stale"> & Partial<Pick<PlanLimitEntry, "resetsAt" | "status">>;
/** Threshold props: without them LimitBar renders the plain bar. */
export type BarLimit = Pick<WindowLimitState, "slow" | "stop" | "state" | "source">;

const headline = (t: TokenTotals) => formatCompactTokens(headlineTokenTotal(t.in, t.out));
/** No usage reported in 7 days: unknown, not zero (an old CLI, or a backend that never reports). */
export const hasTokenData = (tokens: AgentTokens | undefined): tokens is AgentTokens => Boolean(tokens?.coverage.length);

function NotAvailable({ hint }: { hint?: string }) {
  const t = useTranslations("agentsDashboard");
  return <span className="text-muted-foreground" title={hint}>{t("notAvailable")}</span>;
}

/** An estimate that cannot be given. */
function NoEstimate({ hint }: { hint: string }) {
  return <span className="text-muted-foreground" title={hint}>—</span>;
}

function useUsd() {
  const format = useFormatter();
  return (n: number) => format.number(n, { style: "currency", currency: "USD", maximumFractionDigits: n < 1 ? 4 : 2 });
}

export function TokenSpend({ tokens, window }: { tokens: AgentTokens | undefined; window: TokenWindow }) {
  const t = useTranslations("agentsDashboard");
  if (!hasTokenData(tokens)) return <NotAvailable hint={t("noTokenData")} />;
  const w = tokens[window];
  const n = formatCompactTokens;
  return (
    <div className="tabular-nums" title={t("tokenDetail", { in: n(w.in), out: n(w.out), cacheRead: n(w.cacheRead), cacheWrite: n(w.cacheWrite) })}>
      <div>{headline(w)}</div>
      <div className="text-xs text-muted-foreground">{t("tokenCache", { cacheRead: n(w.cacheRead), cacheWrite: n(w.cacheWrite) })}</div>
    </div>
  );
}

/** Priced models' sum for a window whose total is null because one model is unpriced. */
function pricedPart(tokens: AgentTokens, window: TokenWindow): number | null {
  const priced = tokens.byModel.map((m) => m[window].estUsd);
  const known = priced.filter((v): v is number => v !== null);
  return known.length > 0 && known.length < priced.length ? known.reduce((a, b) => a + b, 0) : null;
}

export function EstCost({ tokens, window }: { tokens: AgentTokens | undefined; window: TokenWindow }) {
  const t = useTranslations("agentsDashboard");
  const usd = useUsd();
  if (!hasTokenData(tokens)) return <NoEstimate hint={t("noTokenData")} />;
  const est = tokens[window].estUsd;
  if (est !== null) return <span className="tabular-nums">{usd(est)}</span>;
  const partial = pricedPart(tokens, window);
  return (
    <div className="tabular-nums">
      <NoEstimate hint={t("estUnpricedHint")} />
      {partial !== null && <div className="text-xs text-muted-foreground">{t("estPricedPart", { amount: usd(partial) })}</div>}
    </div>
  );
}

export function ModelBreakdown({ tokens }: { tokens: AgentTokens }) {
  const t = useTranslations("agentsDashboard");
  const usd = useUsd();
  return (
    <Table className="text-xs">
      <TableHeader>
        <TableRow>
          <TableHead scope="col">{t("model")}</TableHead>
          <TableHead scope="col">{t("tokens24h")}</TableHead>
          <TableHead scope="col">{t("tokens7d")}</TableHead>
          <TableHead scope="col">{t("estCost7d")}</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {tokens.byModel.map((m) => (
          <TableRow key={m.model ?? ""}>
            <TableCell>{m.model ?? <span className="text-muted-foreground">{t("unknownModel")}</span>}</TableCell>
            <TableCell className="tabular-nums">{headline(m.h24)}</TableCell>
            <TableCell className="tabular-nums">{headline(m.d7)}</TableCell>
            <TableCell className="tabular-nums">
              {m.d7.estUsd === null ? <NoEstimate hint={t("estUnpricedHint")} /> : usd(m.d7.estUsd)}
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

const BAR_WARN = "[--progress-indicator:#D4A017] dark:[--progress-indicator:#E0B84A]";
const BAR_DANGER = "[--progress-indicator:var(--color-destructive)]";
const MARKER_WARN = "bg-[#D4A017] dark:bg-[#E0B84A]";

function barColor(percent: number, status: string | null): string {
  if (status === "rejected" || percent >= 90) return BAR_DANGER;
  if (percent >= 75) return BAR_WARN;
  return "";
}

const STATE_BAR: Record<LimitState | "neutral", string> = {
  ok: "",
  slow: BAR_WARN,
  stop: BAR_DANGER,
  neutral: "[--progress-indicator:var(--color-muted-foreground)] opacity-50",
};
const STATE_BADGE = { ok: "success", slow: "warning", stop: "destructive", neutral: "secondary" } as const;
const STATE_ICON = { ok: Check, slow: AlertTriangle, stop: OctagonX, neutral: Minus } as const;

/** State as text and icon, never colour alone. */
export function LimitStateBadge({ state }: { state: LimitState | "neutral" }) {
  const t = useTranslations("agentsDashboard");
  const Icon = STATE_ICON[state];
  return (
    <Badge variant={STATE_BADGE[state]} className="px-1.5 py-0 text-[10px]" data-testid="limit-state" data-state={state}>
      <Icon aria-hidden="true" />
      {t(`limitState.${state}`)}
    </Badge>
  );
}

function ThresholdMarker({ kind, percent, source }: { kind: "slow" | "stop"; percent: number; source: BarLimit["source"] }) {
  const t = useTranslations("agentsDashboard");
  const label = t("markerTooltip", {
    label: t(kind === "slow" ? "markerSlow" : "markerStop", { percent }),
    source: t(`limitSource.${source}`),
  });
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger asChild>
          <span
            role="img"
            aria-label={label}
            tabIndex={0}
            data-testid={`limit-marker-${kind}`}
            style={{ left: `${Math.min(100, Math.max(0, percent))}%` }}
            className={cn(
              "absolute w-0.5 -translate-x-1/2 rounded-full before:absolute before:inset-y-0 before:-inset-x-1.5 before:content-[''] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
              kind === "slow" ? `-top-0.5 -bottom-0.5 ${MARKER_WARN}` : "-top-1 -bottom-1 bg-destructive",
            )}
          />
        </TooltipTrigger>
        <TooltipContent>{label}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export function LimitBar({ label, value, now, limit }: { label: string; value: LimitValue | undefined; now: Date; limit?: BarLimit }) {
  const t = useTranslations("agentsDashboard");
  const format = useFormatter();
  const percent = value?.usedPercent ?? null;
  // A missing or stale reading is neutral and counts as ok (PRD); its thresholds still show.
  const neutral = Boolean(limit) && (percent === null || Boolean(value?.stale));
  const asOf = value?.observedAt
    ? t("asOf", { time: format.dateTime(new Date(value.observedAt), { dateStyle: "medium", timeStyle: "short" }) })
    : t("noLimitData");
  const barState: LimitState | "neutral" = neutral ? "neutral" : (limit?.state ?? "ok");
  return (
    <div className="min-w-0 space-y-0.5" title={asOf} data-testid="limit-bar">
      <div className="flex flex-wrap items-center justify-between gap-x-1 text-xs">
        <span className="text-muted-foreground">{label}</span>
        <span className="flex min-w-0 flex-wrap items-center gap-1 tabular-nums">
          {value?.stale && percent !== null && <Badge variant="warning" className="px-1 py-0 text-[10px]">{t("staleValue")}</Badge>}
          {limit && <LimitStateBadge state={barState} />}
          {!neutral && (percent === null ? <NotAvailable /> : format.number(percent / 100, { style: "percent", maximumFractionDigits: 0 }))}
        </span>
      </div>
      {limit ? (
        <div className="relative">
          <Progress
            value={neutral ? 0 : percent ?? 0}
            aria-label={label}
            className={STATE_BAR[barState]}
          />
          <ThresholdMarker kind="slow" percent={limit.slow} source={limit.source} />
          <ThresholdMarker kind="stop" percent={limit.stop} source={limit.source} />
        </div>
      ) : percent !== null && (
        <Progress
          value={percent}
          aria-label={label}
          className={cn(barColor(percent, value?.status ?? null), value?.stale && "opacity-50")}
        />
      )}
      {percent !== null && value?.resetsAt && (
        <div className="text-[11px] text-muted-foreground">
          {new Date(value.resetsAt) <= now
            ? t("resetSinceReading")
            : t("resets", { time: format.relativeTime(new Date(value.resetsAt), now) })}
        </div>
      )}
    </div>
  );
}

/** Per-window bars with threshold markers for one agent; the bar is the worst fresh credential. `compact` drops the captions. */
export function AgentLimits({ limits, now, compact = false }: { limits: AgentLimitState | undefined; now: Date; compact?: boolean }) {
  const t = useTranslations("agentsDashboard");
  if (!limits?.windows.length) return null;
  const allNeutral = limits.windows.every((w) => w.stale);
  return (
    <div className="space-y-1" data-testid="agent-limits">
      {!compact && (
        <div className="space-y-1 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{t("effectiveState")}</span>
            <LimitStateBadge state={allNeutral ? "neutral" : limits.effectiveState} />
            <span className="text-muted-foreground">{t("worstCredential")}</span>
          </div>
          <p className="text-muted-foreground">{t("limitsDisplayOnly")}</p>
        </div>
      )}
      <div className="grid grid-cols-2 gap-2">
        {limits.windows.map((w) => (
          <LimitBar
            key={w.window}
            label={windowLabel(t, w.window)}
            value={w}
            now={now}
            limit={w}
          />
        ))}
      </div>
    </div>
  );
}

function windowLabel(t: ReturnType<typeof useTranslations<"agentsDashboard">>, window: string) {
  return window === "five_hour" ? t("window5h") : t("windowWeekly");
}

const isCredentialKind = (kind: string): kind is CredentialKind => (CREDENTIAL_KINDS as readonly string[]).includes(kind);

function kindLabel(t: ReturnType<typeof useTranslations<"agentsDashboard">>, kind: string) {
  return isCredentialKind(kind) ? t(`credential.${kind}`) : kind;
}

export function PlanLimits({ planLimits, now }: { planLimits: PlanLimitEntry[] | undefined; now: Date }) {
  const t = useTranslations("agentsDashboard");
  if (!planLimits?.length) return <NotAvailable hint={t("noLimitData")} />;
  const byKey = new Map<string, PlanLimitEntry[]>();
  for (const entry of planLimits) {
    const list = byKey.get(entry.credentialKey);
    if (list) list.push(entry);
    else byKey.set(entry.credentialKey, [entry]);
  }
  return (
    <ul className="space-y-2">
      {[...byKey].map(([key, entries]) => (
        <li key={key} className="space-y-1">
          <div className="text-xs font-medium" title={key}>{kindLabel(t, entries[0].credentialKind)}</div>
          <div className="grid grid-cols-2 gap-2">
            {PLAN_LIMIT_WINDOWS.map((window) => (
              <LimitBar key={window} label={windowLabel(t, window)} value={entries.find((e) => e.window === window)} now={now} />
            ))}
          </div>
        </li>
      ))}
    </ul>
  );
}

/** Uncounted sources for one agent's coverage note, derived from its coverage field. */
export function uncountedSources(tokens: AgentTokens | undefined): UncountedSource[] {
  return [...ALWAYS_UNCOUNTED, ...(tokens?.coverage.includes("cli_session") ? [] : ["handStartedClaude" as const])];
}

/** One agent's tokens, estimated cost, limits per login and usage by model. */
export function AgentUsage({ tokens, planLimits, now }: {
  tokens: AgentTokens | undefined;
  planLimits: PlanLimitEntry[] | undefined;
  now: Date;
}) {
  const t = useTranslations("agentsDashboard");
  return (
    <Card className="py-4" role="region" aria-label={t("usageTitle")}>
      <CardContent className="space-y-4 px-4">
        <div className="grid gap-x-6 gap-y-4 xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)_minmax(0,1.5fr)]">
          <dl className="grid min-w-0 grid-cols-2 content-start gap-x-4 gap-y-3 text-sm">
            <div className="min-w-0">
              <dt className="text-muted-foreground">{t("tokens24h")}</dt>
              <dd><TokenSpend tokens={tokens} window="h24" /></dd>
            </div>
            <div className="min-w-0">
              <dt className="text-muted-foreground">{t("tokens7d")}</dt>
              <dd><TokenSpend tokens={tokens} window="d7" /></dd>
            </div>
            <div className="min-w-0">
              <dt className="text-muted-foreground" title={t("estHint")}>{t("estCost24h")}</dt>
              <dd><EstCost tokens={tokens} window="h24" /></dd>
            </div>
            <div className="min-w-0">
              <dt className="text-muted-foreground" title={t("estHint")}>{t("estCost7d")}</dt>
              <dd><EstCost tokens={tokens} window="d7" /></dd>
            </div>
          </dl>
          <div className="min-w-0 space-y-2 text-sm">
            <p className="text-muted-foreground">{t("planLimits")}</p>
            <PlanLimits planLimits={planLimits} now={now} />
          </div>
          {hasTokenData(tokens) && tokens.byModel.length > 0 && (
            <div className="min-w-0"><ModelBreakdown tokens={tokens} /></div>
          )}
        </div>
        <p className="text-xs text-muted-foreground" data-testid="coverage-note">
          {t("coverageNote", { sources: uncountedSources(tokens).map((s) => t(`uncounted.${s}`)).join(t("listSeparator")) })}
        </p>
      </CardContent>
    </Card>
  );
}
