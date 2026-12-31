"use client";

import { useCallback, useMemo, useState, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { Badge } from "@/components/ui/badge";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import type { DashboardAgent } from "@/services/agent-dashboard.service";
import type { readCapabilities } from "@/services/agent-capabilities.service";

import { capabilityTypes } from "./navigation";

export function CapabilityChips({ items }: { items: DashboardAgent["capabilities"] }) {
  const t = useTranslations("agentCapabilities");
  if (items === "unavailable" || !items?.length) return <p className="whitespace-normal text-xs text-muted-foreground">{t("title")} · {t(items === "unavailable" ? "unavailable" : items ? "empty" : "missing")}</p>;
  return (
    <div aria-label={t("title")} role="group" className="mt-1 flex flex-wrap gap-1">
      {capabilityTypes.map(type => {
        const count = items.filter(item => item.type === type).length;
        return count ? <Badge variant="secondary" key={type}>{t(type)} {count}</Badge> : null;
      })}
    </div>
  );
}

type Snapshot = NonNullable<Awaited<ReturnType<typeof readCapabilities>>>;
type Item = NonNullable<Snapshot["items"]>[number];

type CapabilityGroup = {
  id: string;
  label: string;
  items: Item[];
  servers?: CapabilityGroup[];
};

function mcpServerName(source: string) {
  // The reporter reserves "builtin" and "unknown", and escapes MCP servers with these names.
  return source === "mcp:builtin" || source === "mcp:unknown" ? source.slice("mcp:".length) : source;
}

function toolName({ name, source }: Item) {
  const prefix = `mcp__${mcpServerName(source)}__`;
  return name.startsWith(prefix) ? name.slice(prefix.length) || name : name;
}

function groupCapabilities(
  items: Item[] | null,
  locale: string,
  labelForType: (type: Item["type"]) => string,
  labelForSource: (source: string) => string,
): CapabilityGroup[] {
  if (!items?.length) return [];
  const { compare } = new Intl.Collator(locale);
  return capabilityTypes.flatMap(type => {
    const members = items.filter(item => item.type === type);
    if (!members.length) return [];
    const group: CapabilityGroup = { id: type, label: labelForType(type), items: members };
    if (type !== "tool") {
      members.sort((a, b) => compare(a.name, b.name) || compare(a.source, b.source));
      return [group];
    }
    const bySource = new Map<string, Item[]>();
    for (const item of members) {
      const tools = bySource.get(item.source) ?? [];
      tools.push(item);
      bySource.set(item.source, tools);
    }
    group.servers = Array.from(bySource, ([source, tools]) => ({
      id: `server:${source}`,
      label: labelForSource(source),
      items: tools.sort((a, b) => compare(toolName(a), toolName(b))),
    })).sort((a, b) => compare(a.label, b.label));
    return [group];
  });
}

export function CapabilityDetail({ snapshot }: { snapshot: Snapshot }) {
  const t = useTranslations("agentCapabilities");
  const format = useFormatter();
  const locale = useLocale();
  const { items, reportedAt } = snapshot;
  const [query, setQuery] = useState("");
  const [openGroups, setOpenGroups] = useState<Set<string>>(() => new Set());
  const sourceLabel = useCallback((source: string) => (
    source === "unknown" ? t("sourceUnknown") : mcpServerName(source)
  ), [t]);
  const groups = useMemo(() => groupCapabilities(items, locale, t, sourceLabel), [items, locale, t, sourceLabel]);
  const needle = query.trim().toLowerCase();
  const matches = needle
    ? new Set(items?.filter(({ name, source }) => (
      [name, source, sourceLabel(source)].some(text => text.toLowerCase().includes(needle))
    )))
    : null;

  function renderGroup(group: CapabilityGroup): ReactNode {
    const visible = matches ? group.items.filter(item => matches.has(item)) : group.items;
    if (!visible.length) return null;
    const count = matches
      ? t("matchCount", { matches: visible.length, total: group.items.length })
      : format.number(group.items.length);
    const isServer = group.id.startsWith("server:");
    return (
      <Collapsible
        key={group.id}
        className="rounded-lg border bg-card"
        open={Boolean(matches) || openGroups.has(group.id)}
        onOpenChange={matches ? undefined : open => {
          setOpenGroups(previous => {
            const next = new Set(previous);
            if (open) next.add(group.id);
            else next.delete(group.id);
            return next;
          });
        }}
      >
        <CollapsibleTrigger
          aria-label={`${group.label} ${count}`}
          aria-disabled={matches ? true : undefined}
          className="flex w-full items-center gap-2 rounded-lg px-3 py-2.5 text-left font-medium hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring [&[data-state=open]>svg]:rotate-90"
        >
          <ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground transition-transform" />
          <span className="min-w-0 flex-1 wrap-anywhere">{group.label}</span>
          <Badge variant="secondary">{count}</Badge>
        </CollapsibleTrigger>
        <CollapsibleContent>
          {group.servers ? (
            <div className="space-y-2 px-3 pb-3">
              {group.servers.map(renderGroup)}
            </div>
          ) : (
            <ul className="grid gap-x-4 gap-y-2 px-4 pt-1 pb-3 sm:grid-cols-2 xl:grid-cols-3">
              {visible.map(item => (
                <li key={JSON.stringify([item.name, item.source])} className="min-w-0 wrap-anywhere">
                  {isServer ? (
                    <span title={item.name}>{toolName(item)}</span>
                  ) : (
                    <>
                      <span>{item.name}</span>{" "}
                      <span className="text-muted-foreground">{sourceLabel(item.source)}</span>
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
        </CollapsibleContent>
      </Collapsible>
    );
  }

  return (
    <section aria-label={t("title")} className="space-y-3 text-sm">
      {reportedAt && <time className="block text-muted-foreground" dateTime={reportedAt.toISOString()}>
        {t("asOf", { time: format.dateTime(reportedAt, { dateStyle: "medium", timeStyle: "long" }) })}
      </time>}
      {items?.length ? (
        <>
          <Input
            type="search"
            className="max-w-sm"
            aria-label={t("searchDetail")}
            placeholder={t("searchDetail")}
            value={query}
            onChange={event => setQuery(event.target.value)}
          />
          <p role="status" className={matches ? "text-muted-foreground" : "sr-only"}>
            {matches && (matches.size
              ? t("matchCount", { matches: matches.size, total: items.length })
              : t("noMatchingCapabilities"))}
          </p>
          {groups.map(renderGroup)}
        </>
      ) : (
        <p>{t(items ? "empty" : reportedAt ? "unavailable" : "missing")}</p>
      )}
    </section>
  );
}
